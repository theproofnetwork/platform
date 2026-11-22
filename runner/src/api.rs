//! The HTTP API (F-003, "API"). Only the platform calls it, with its key.

use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::rejection::BytesRejection;
use axum::extract::{DefaultBodyLimit, Path, Request, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};

use crate::contract::Job;
use crate::machines::MachineProvider;
use crate::output;
use crate::schemas;
use crate::service::{RunnerService, ServiceError};
use crate::views::{ErrorCode, ErrorDetail, ErrorView};

pub const IDEMPOTENCY_HEADER: &str = "idempotency-key";
/// The largest request body. A job is a few kilobytes (locators only; the challenge
/// and the submission are snapshots in the store), so this is far above any real job.
pub const MAX_BODY_BYTES: usize = 64 * 1024;
const MAX_KEY_LEN: usize = 200;

pub fn router<P: MachineProvider + 'static>(
    service: Arc<RunnerService<P>>,
    api_key: impl Into<String>,
) -> Router {
    let key: Arc<str> = api_key.into().into();
    let protected = Router::new()
        .route(
            "/v1/runs",
            post(submit::<P>).layer(DefaultBodyLimit::max(MAX_BODY_BYTES)),
        )
        .route("/v1/runs/{id}", get(get_run::<P>))
        .route("/v1/limits", get(limits::<P>))
        .with_state(service)
        .layer(middleware::from_fn(move |req: Request, next: Next| {
            let key = Arc::clone(&key);
            async move { authorize(&key, req, next).await }
        }));
    // Every answer, including unknown routes and wrong methods, is a JSON error with
    // a stable code (F-003-AC11, pen-test Opus L4).
    Router::new()
        .route(
            "/v1/openapi.json",
            get(|| async { Json(schemas::openapi()) }),
        )
        .merge(protected)
        .method_not_allowed_fallback(|| async {
            error(
                StatusCode::METHOD_NOT_ALLOWED,
                ErrorCode::MethodNotAllowed,
                "this route doesn't take that method",
            )
        })
        .fallback(|| async { error(StatusCode::NOT_FOUND, ErrorCode::NotFound, "no such route") })
}

async fn authorize(key: &str, req: Request, next: Next) -> Response {
    let given = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "));
    match given {
        Some(given) if constant_time_eq(given.as_bytes(), key.as_bytes()) => next.run(req).await,
        _ => error(
            StatusCode::UNAUTHORIZED,
            ErrorCode::Unauthorized,
            "a valid platform key is required",
        ),
    }
}

async fn submit<P: MachineProvider + 'static>(
    State(service): State<Arc<RunnerService<P>>>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    let body = match body {
        Ok(body) => body,
        Err(e) if e.status() == StatusCode::PAYLOAD_TOO_LARGE => {
            return error(
                StatusCode::PAYLOAD_TOO_LARGE,
                ErrorCode::PayloadTooLarge,
                "the job is too large",
            );
        }
        Err(e) => {
            return error(
                StatusCode::BAD_REQUEST,
                ErrorCode::InvalidJob,
                &e.body_text(),
            );
        }
    };
    let key = headers
        .get(IDEMPOTENCY_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::trim);
    let Some(key) = key.filter(|k| {
        !k.is_empty() && k.len() <= MAX_KEY_LEN && k.chars().all(|c| c.is_ascii_graphic())
    }) else {
        return error(
            StatusCode::BAD_REQUEST,
            ErrorCode::MissingIdempotencyKey,
            "an Idempotency-Key header (1-200 visible ASCII characters) is required",
        );
    };
    let job: Job = match serde_json::from_slice(&body) {
        Ok(job) => job,
        Err(e) => {
            let message = format!("the job doesn't match the published schema: {e}");
            return error(
                StatusCode::BAD_REQUEST,
                ErrorCode::InvalidJob,
                output::truncate(&message, 500),
            );
        }
    };
    match service.submit(key, &job).await {
        Ok((view, true)) => (StatusCode::CREATED, Json(view)).into_response(),
        Ok((view, false)) => (StatusCode::OK, Json(view)).into_response(),
        Err(ServiceError::IdempotencyKeyMismatch) => error(
            StatusCode::CONFLICT,
            ErrorCode::IdempotencyKeyMismatch,
            "this Idempotency-Key was already used for a different job",
        ),
        Err(e) => internal(e),
    }
}

async fn get_run<P: MachineProvider + 'static>(
    State(service): State<Arc<RunnerService<P>>>,
    Path(id): Path<String>,
) -> Response {
    match service.get(&id).await {
        Ok(Some(view)) => Json(view).into_response(),
        Ok(None) => error(
            StatusCode::NOT_FOUND,
            ErrorCode::NotFound,
            "no run with this id",
        ),
        Err(e) => internal(e),
    }
}

async fn limits<P: MachineProvider + 'static>(
    State(service): State<Arc<RunnerService<P>>>,
) -> Response {
    Json(service.limits()).into_response()
}

fn error(status: StatusCode, code: ErrorCode, message: &str) -> Response {
    (
        status,
        Json(ErrorView {
            error: ErrorDetail {
                code,
                message: message.to_owned(),
            },
        }),
    )
        .into_response()
}

fn internal(e: impl std::fmt::Display) -> Response {
    eprintln!("runner: internal error: {e}");
    error(
        StatusCode::INTERNAL_SERVER_ERROR,
        ErrorCode::Internal,
        "internal error",
    )
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}
