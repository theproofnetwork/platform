//! The runner's own state: one row per run, in SQLite. The runner never shares
//! a database with the platform.

use std::str::FromStr;

use serde::{Deserialize, Serialize};
use sqlx::sqlite::{SqliteConnectOptions, SqlitePool, SqlitePoolOptions};
use sqlx::types::Json;

use crate::contract::Job;
use crate::views::RunOutcome;

#[derive(
    Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema, sqlx::Type,
)]
#[serde(rename_all = "snake_case")]
#[sqlx(type_name = "TEXT", rename_all = "snake_case")]
pub enum RunStatus {
    /// Accepted, waiting for a free machine.
    Waiting,
    Running,
    /// The result is there.
    Finished,
    /// A failure on our side. Never a verdict; the platform decides whether to try again.
    InfrastructureError,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunRecord {
    pub id: String,
    pub job: Job,
    pub status: RunStatus,
    pub outcome: Option<RunOutcome>,
}

/// A `runs` row as stored; `job` and `outcome` are JSON.
#[derive(sqlx::FromRow)]
struct Row {
    id: String,
    job: Json<Job>,
    status: RunStatus,
    outcome: Option<Json<RunOutcome>>,
}

impl From<Row> for RunRecord {
    fn from(row: Row) -> Self {
        RunRecord {
            id: row.id,
            job: row.job.0,
            status: row.status,
            outcome: row.outcome.map(|o| o.0),
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("database: {0}")]
    Database(#[from] sqlx::Error),
    #[error("the run with idempotency key {0:?} vanished after its insert")]
    Vanished(String),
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
        let id = uuid::Uuid::new_v4().to_string();
        let now = now_ms();
        let inserted = sqlx::query(
            "INSERT INTO runs (id, idempotency_key, job, status, created_at, updated_at)
             VALUES (?, ?, ?, 'waiting', ?, ?) ON CONFLICT (idempotency_key) DO NOTHING",
        )
        .bind(&id)
        .bind(idempotency_key)
        .bind(Json(job))
        .bind(now)
        .bind(now)
        .execute(&self.pool)
        .await?;
        let record = self
            .get_by_key(idempotency_key)
            .await?
            .ok_or_else(|| StoreError::Vanished(idempotency_key.to_owned()))?;
        Ok(if inserted.rows_affected() == 1 {
            Inserted::New(record)
        } else {
            Inserted::Existing(record)
        })
    }

    pub async fn get(&self, id: &str) -> Result<Option<RunRecord>, StoreError> {
        let row = sqlx::query_as::<_, Row>("SELECT * FROM runs WHERE id = ?")
            .bind(id)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.map(RunRecord::from))
    }

    async fn get_by_key(&self, key: &str) -> Result<Option<RunRecord>, StoreError> {
        let row = sqlx::query_as::<_, Row>("SELECT * FROM runs WHERE idempotency_key = ?")
            .bind(key)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.map(RunRecord::from))
    }

    /// Takes the oldest waiting run and marks it running, atomically.
    pub async fn start_next(&self) -> Result<Option<RunRecord>, StoreError> {
        let row = sqlx::query_as::<_, Row>(
            "UPDATE runs SET status = 'running', updated_at = ?
             WHERE seq = (SELECT seq FROM runs WHERE status = 'waiting' ORDER BY seq LIMIT 1)
             RETURNING *",
        )
        .bind(now_ms())
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(RunRecord::from))
    }

    /// Records how a run ended; the status follows from the outcome.
    pub async fn finish(&self, id: &str, outcome: &RunOutcome) -> Result<(), StoreError> {
        // Only a running run can finish, so an ended run never changes again (pen-test Opus L1).
        sqlx::query("UPDATE runs SET status = ?, outcome = ?, updated_at = ? WHERE id = ? AND status = 'running'")
            .bind(outcome.status())
            .bind(Json(outcome))
            .bind(now_ms())
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// After a restart, runs that were running have lost their machine: they end as
    /// infrastructure errors, and the platform decides whether to try again.
    pub async fn fail_interrupted(&self, cost_cents: u64) -> Result<u64, StoreError> {
        let done = sqlx::query("UPDATE runs SET status = 'infrastructure_error', outcome = ?, updated_at = ? WHERE status = 'running'")
            .bind(Json(RunOutcome::interrupted(cost_cents)))
            .bind(now_ms())
            .execute(&self.pool)
            .await?;
        Ok(done.rows_affected())
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}
