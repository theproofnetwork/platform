//! The runner's own state: one row per run, in SQLite. The runner never shares
//! a database with the platform.

use std::str::FromStr;

use serde::{Deserialize, Serialize};
use sqlx::Row;
use sqlx::sqlite::{SqliteConnectOptions, SqlitePool, SqlitePoolOptions};

use crate::contract::Job;
use crate::views::RunOutcome;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum RunStatus {
    /// Accepted, waiting for a free machine.
    Waiting,
    Running,
    /// The result is there.
    Finished,
    /// A failure on our side. Never a verdict; the platform decides whether to try again.
    InfrastructureError,
}

impl RunStatus {
    fn as_str(self) -> &'static str {
        match self {
            RunStatus::Waiting => "waiting",
            RunStatus::Running => "running",
            RunStatus::Finished => "finished",
            RunStatus::InfrastructureError => "infrastructure_error",
        }
    }

    fn parse(s: &str) -> Result<Self, StoreError> {
        match s {
            "waiting" => Ok(RunStatus::Waiting),
            "running" => Ok(RunStatus::Running),
            "finished" => Ok(RunStatus::Finished),
            "infrastructure_error" => Ok(RunStatus::InfrastructureError),
            other => Err(StoreError::Corrupt(format!("unknown status {other:?}"))),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunRecord {
    pub id: String,
    pub idempotency_key: String,
    pub job: Job,
    pub status: RunStatus,
    pub outcome: Option<RunOutcome>,
    /// Arrival order: waiting runs start in this order (F-003-AC12).
    pub seq: i64,
}

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("database: {0}")]
    Database(#[from] sqlx::Error),
    #[error("stored data is corrupt: {0}")]
    Corrupt(String),
}

#[derive(Clone)]
pub struct Store {
    pool: SqlitePool,
}

/// What inserting a run with an idempotency key did.
pub enum Inserted {
    New(RunRecord),
    /// The key was used before: the existing run.
    Existing(RunRecord),
}

impl Store {
    /// Opens (and creates) the database. `url` is e.g. `sqlite:///var/lib/runner/runs.db` or `sqlite::memory:`.
    pub async fn open(url: &str) -> Result<Self, StoreError> {
        let options = SqliteConnectOptions::from_str(url)?.create_if_missing(true);
        // One connection: SQLite serializes writes anyway, and an in-memory database lives per connection.
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await?;
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS runs (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                id TEXT NOT NULL UNIQUE,
                idempotency_key TEXT NOT NULL UNIQUE,
                job TEXT NOT NULL,
                status TEXT NOT NULL,
                outcome TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            )",
        )
        .execute(&pool)
        .await?;
        Ok(Self { pool })
    }

    /// Inserts a waiting run, unless the idempotency key was used before.
    pub async fn insert(&self, idempotency_key: &str, job: &Job) -> Result<Inserted, StoreError> {
        if let Some(existing) = self.get_by_key(idempotency_key).await? {
            return Ok(Inserted::Existing(existing));
        }
        let id = uuid::Uuid::new_v4().to_string();
        let job_json = serde_json::to_string(job).expect("a job serializes");
        let now = now_ms();
        let inserted = sqlx::query(
            "INSERT INTO runs (id, idempotency_key, job, status, created_at, updated_at)
             VALUES (?, ?, ?, 'waiting', ?, ?) ON CONFLICT (idempotency_key) DO NOTHING",
        )
        .bind(&id)
        .bind(idempotency_key)
        .bind(&job_json)
        .bind(now)
        .bind(now)
        .execute(&self.pool)
        .await?;
        let record = self
            .get_by_key(idempotency_key)
            .await?
            .ok_or_else(|| StoreError::Corrupt("inserted run vanished".into()))?;
        Ok(if inserted.rows_affected() == 1 {
            Inserted::New(record)
        } else {
            Inserted::Existing(record)
        })
    }

    pub async fn get(&self, id: &str) -> Result<Option<RunRecord>, StoreError> {
        let row = sqlx::query("SELECT * FROM runs WHERE id = ?")
            .bind(id)
            .fetch_optional(&self.pool)
            .await?;
        row.map(record).transpose()
    }

    async fn get_by_key(&self, key: &str) -> Result<Option<RunRecord>, StoreError> {
        let row = sqlx::query("SELECT * FROM runs WHERE idempotency_key = ?")
            .bind(key)
            .fetch_optional(&self.pool)
            .await?;
        row.map(record).transpose()
    }

    /// Takes the oldest waiting run and marks it running, atomically.
    pub async fn start_next(&self) -> Result<Option<RunRecord>, StoreError> {
        let row = sqlx::query(
            "UPDATE runs SET status = 'running', updated_at = ?
             WHERE seq = (SELECT seq FROM runs WHERE status = 'waiting' ORDER BY seq LIMIT 1)
             RETURNING *",
        )
        .bind(now_ms())
        .fetch_optional(&self.pool)
        .await?;
        row.map(record).transpose()
    }

    /// Records how a run ended: `Finished` with a result, or `InfrastructureError`.
    pub async fn finish(
        &self,
        id: &str,
        status: RunStatus,
        outcome: &RunOutcome,
    ) -> Result<(), StoreError> {
        let outcome_json = serde_json::to_string(outcome).expect("an outcome serializes");
        // Only a running run can finish, so an ended run never changes again (pen-test Opus L1).
        sqlx::query("UPDATE runs SET status = ?, outcome = ?, updated_at = ? WHERE id = ? AND status = 'running'")
            .bind(status.as_str())
            .bind(outcome_json)
            .bind(now_ms())
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// After a restart, runs that were running have lost their machine: they end as
    /// infrastructure errors, and the platform decides whether to try again.
    pub async fn fail_interrupted(&self, cost_cents: u64) -> Result<u64, StoreError> {
        let outcome =
            serde_json::to_string(&RunOutcome::interrupted(cost_cents)).expect("serializes");
        let done = sqlx::query("UPDATE runs SET status = 'infrastructure_error', outcome = ?, updated_at = ? WHERE status = 'running'")
            .bind(outcome)
            .bind(now_ms())
            .execute(&self.pool)
            .await?;
        Ok(done.rows_affected())
    }
}

fn record(row: sqlx::sqlite::SqliteRow) -> Result<RunRecord, StoreError> {
    let job: String = row.try_get("job")?;
    let status: String = row.try_get("status")?;
    let outcome: Option<String> = row.try_get("outcome")?;
    Ok(RunRecord {
        id: row.try_get("id")?,
        idempotency_key: row.try_get("idempotency_key")?,
        job: serde_json::from_str(&job).map_err(|e| StoreError::Corrupt(e.to_string()))?,
        status: RunStatus::parse(&status)?,
        outcome: outcome
            .map(|o| serde_json::from_str(&o))
            .transpose()
            .map_err(|e| StoreError::Corrupt(e.to_string()))?,
        seq: row.try_get("seq")?,
    })
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}
