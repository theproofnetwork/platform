//! What the API returns (F-003, "API" and "Result"). JSON Schemas for these are
//! published in `runner/schemas/` and referenced by the OpenAPI description.

use std::collections::BTreeMap;

use axum::http::StatusCode;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::contract::Job;
use crate::contract::Verdict;
use crate::docker_commands::rerun_script;
use crate::run::RunResult;
use crate::store::{RunRecord, RunStatus};

/// `GET /v1/runs/{id}` and the answer to `POST /v1/runs`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunView {
    pub id: String,
    pub status: RunStatus,
    /// Present once the status is `finished`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<RunResultView>,
    /// Present once the status is `infrastructure_error`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<InfrastructureErrorView>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunResultView {
    pub verdict: Verdict,
    pub reason: String,
    pub message: String,
    pub hashes: BTreeMap<String, String>,
    pub versions: BTreeMap<String, String>,
    pub logs: BTreeMap<String, String>,
    pub machine_id: String,
    pub duration_ms: u64,
    pub cost_cents: u64,
    /// The shell script that repeats the check on any machine with Docker.
    pub rerun: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InfrastructureErrorView {
    pub message: String,
    /// What the failed attempt cost, as far as a machine ran.
    pub cost_cents: u64,
}

/// How a run ended, as stored.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunOutcome {
    Finished(RunResultView),
    InfrastructureError(InfrastructureErrorView),
}

impl RunOutcome {
    pub fn finished(job: &Job, run: RunResult) -> Self {
        let outcome = run.outcome;
        RunOutcome::Finished(RunResultView {
            verdict: outcome.verdict,
            reason: outcome.reason,
            message: outcome.message,
            hashes: outcome.hashes,
            versions: outcome.versions,
            logs: run.logs,
            machine_id: run.machine_id,
            duration_ms: crate::machines::millis(run.duration),
            cost_cents: run.cost_cents,
            rerun: rerun_script(job),
        })
    }

    /// The run's status once it ended this way.
    pub fn status(&self) -> RunStatus {
        match self {
            RunOutcome::Finished(_) => RunStatus::Finished,
            RunOutcome::InfrastructureError(_) => RunStatus::InfrastructureError,
        }
    }

    /// `cost_cents` is the most the run can have cost: how long its machine ran is unknown.
    pub fn interrupted(cost_cents: u64) -> Self {
        RunOutcome::InfrastructureError(InfrastructureErrorView {
            message: "The runner restarted while this run was in progress; its cost is the announced maximum.".into(),
            cost_cents,
        })
    }
}

impl From<&RunRecord> for RunView {
    fn from(r: &RunRecord) -> Self {
        let (result, error) = match &r.outcome {
            Some(RunOutcome::Finished(v)) => (Some(v.clone()), None),
            Some(RunOutcome::InfrastructureError(e)) => (None, Some(e.clone())),
            None => (None, None),
        };
        RunView {
            id: r.id.clone(),
            status: r.status,
            result,
            error,
        }
    }
}

/// `GET /v1/limits`: the fixed machine and the most one run can cost.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LimitsView {
    pub vcpus: u32,
    pub memory_gb: u32,
    pub disk_gb: u32,
    pub time_limit_ms: u64,
    pub max_cost_cents: u64,
    pub max_concurrent_runs: usize,
}

/// Every error answer: a stable code and a readable message.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ErrorView {
    pub error: ErrorDetail,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ErrorDetail {
    pub code: ErrorCode,
    pub message: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    Unauthorized,
    InvalidJob,
    MissingIdempotencyKey,
    IdempotencyKeyMismatch,
    NotFound,
    MethodNotAllowed,
    PayloadTooLarge,
    Internal,
}

impl ErrorCode {
    /// The HTTP status that always goes with this code.
    pub fn status(self) -> StatusCode {
        match self {
            ErrorCode::Unauthorized => StatusCode::UNAUTHORIZED,
            ErrorCode::InvalidJob | ErrorCode::MissingIdempotencyKey => StatusCode::BAD_REQUEST,
            ErrorCode::IdempotencyKeyMismatch => StatusCode::CONFLICT,
            ErrorCode::NotFound => StatusCode::NOT_FOUND,
            ErrorCode::MethodNotAllowed => StatusCode::METHOD_NOT_ALLOWED,
            ErrorCode::PayloadTooLarge => StatusCode::PAYLOAD_TOO_LARGE,
            ErrorCode::Internal => StatusCode::INTERNAL_SERVER_ERROR,
        }
    }

    /// The code as it appears in the JSON.
    pub fn name(self) -> String {
        serde_json::to_value(self)
            .ok()
            .and_then(|v| v.as_str().map(str::to_owned))
            .expect("an ErrorCode serializes to a string")
    }
}
