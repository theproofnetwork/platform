//! F-003 "API" through HTTP, with the fake provider and an in-memory SQLite.

mod common;

use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode};
use common::{job, pinned, snapshots, verdict};
use http_body_util::BodyExt;
use proofexchange_runner::adapters::fake::{FakeBehavior, FakeProvider};
use proofexchange_runner::api::router;
use proofexchange_runner::contract::Verdict;
use proofexchange_runner::machines::{Isolation, MachineProvider, Step};
use proofexchange_runner::schemas::published;
use proofexchange_runner::service::{INFRASTRUCTURE_ERROR_MESSAGE, RunnerService, ServiceConfig};
use proofexchange_runner::store::{Inserted, Store};
use proofexchange_runner::views::ErrorCode;
use serde_json::{Value, json};
use tower::ServiceExt;

const KEY: &str = "test-platform-key-0123456789abcdef";

async fn app(provider: FakeProvider, max_concurrent_runs: usize) -> (Router, FakeProvider) {
    let store = Store::open("sqlite::memory:").await.unwrap();
    let config = ServiceConfig {
        max_concurrent_runs,
        snapshots: snapshots(),
        ..Default::default()
    };
    let service = RunnerService::new(provider.clone(), store, config).unwrap();
    service.start().await.unwrap();
    (router(Arc::clone(&service), KEY), provider)
}

async fn call(
    app: &Router,
    method: &str,
    uri: &str,
    key: Option<&str>,
    idempotency: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut req = Request::builder().method(method).uri(uri);
    if let Some(key) = key {
        req = req.header("authorization", format!("Bearer {key}"));
    }
    if let Some(i) = idempotency {
        req = req.header("idempotency-key", i);
    }
    let body = body
        .map(|b| Body::from(b.to_string()))
        .unwrap_or_else(Body::empty);
    let res = app
        .clone()
        .oneshot(
            req.header("content-type", "application/json")
                .body(body)
                .unwrap(),
        )
        .await
        .unwrap();
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn submit(app: &Router, module: &str, key: &str) -> (StatusCode, Value) {
    call(
        app,
        "POST",
        "/v1/runs",
        Some(KEY),
        Some(key),
        Some(serde_json::to_value(job(module, &pinned())).unwrap()),
    )
    .await
}

/// Polls until the run leaves waiting/running.
async fn wait_done(app: &Router, id: &str) -> Value {
    for _ in 0..500 {
        let (_, run) = call(app, "GET", &format!("/v1/runs/{id}"), Some(KEY), None, None).await;
        if run["status"] != "waiting" && run["status"] != "running" {
            return run;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("run {id} didn't finish");
}

fn validate(schema_file: &str, value: &Value) {
    let schema = &published()[schema_file];
    let validator = jsonschema::validator_for(schema).unwrap();
    let errors: Vec<String> = validator
        .iter_errors(value)
        .map(|e| e.to_string())
        .collect();
    assert!(errors.is_empty(), "{schema_file}: {errors:?}\n{value:#}");
}

#[tokio::test]
async fn f003_api_a_run_goes_from_waiting_to_finished_with_its_result() {
    let (app, _) = app(
        FakeProvider::always(FakeBehavior::Verdict(verdict(
            Verdict::Rejected,
            "statement_mismatch",
        ))),
        4,
    )
    .await;
    let (status, run) = submit(&app, "Solution", "k1").await;
    assert_eq!(status, StatusCode::CREATED);
    validate("run.schema.json", &run);
    let done = wait_done(&app, run["id"].as_str().unwrap()).await;
    assert_eq!(done["status"], "finished");
    assert_eq!(done["result"]["verdict"], "rejected");
    assert_eq!(done["result"]["reason"], "statement_mismatch");
    assert!(done["result"]["rerun"].as_str().unwrap().contains(" check"));
    validate("run.schema.json", &done);
}

#[tokio::test]
async fn f003_ac5_a_machine_failure_gives_infrastructure_error_and_no_verdict() {
    let (app, _) = app(
        FakeProvider::always(FakeBehavior::Infrastructure(Some(Step::Prepare))),
        4,
    )
    .await;
    let (_, run) = submit(&app, "Solution", "k1").await;
    let done = wait_done(&app, run["id"].as_str().unwrap()).await;
    assert_eq!(done["status"], "infrastructure_error");
    assert!(done.get("result").is_none(), "no verdict: {done}");
    // A short message; the details (here "simulated: connection … dropped", in real
    // runs local paths or AWS error text) stay in the runner's log (pen-test round 5).
    assert_eq!(done["error"]["message"], INFRASTRUCTURE_ERROR_MESSAGE);
    validate("run.schema.json", &done);
}

#[tokio::test]
async fn f003_ac10_the_same_idempotency_key_starts_one_run() {
    let (app, provider) = app(
        FakeProvider::always(FakeBehavior::Verdict(verdict(Verdict::Passed, "ok"))),
        4,
    )
    .await;
    let (first, a) = submit(&app, "Solution", "same-key").await;
    let (second, b) = submit(&app, "Solution", "same-key").await;
    assert_eq!((first, second), (StatusCode::CREATED, StatusCode::OK));
    assert_eq!(a["id"], b["id"]);
    wait_done(&app, a["id"].as_str().unwrap()).await;
    assert_eq!(provider.created().len(), 1);
}

#[tokio::test]
async fn f003_ac10_reusing_a_key_for_a_different_job_is_refused() {
    let (app, _) = app(
        FakeProvider::always(FakeBehavior::Verdict(verdict(Verdict::Passed, "ok"))),
        4,
    )
    .await;
    submit(&app, "Solution", "k").await;
    let (status, body) = submit(&app, "Other", "k").await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["error"]["code"], "idempotency_key_mismatch");
}

#[tokio::test]
async fn f003_ac11_requests_without_the_platform_key_are_refused_and_nothing_runs() {
    let (app, provider) = app(
        FakeProvider::always(FakeBehavior::Verdict(verdict(Verdict::Passed, "ok"))),
        4,
    )
    .await;
    let body = Some(serde_json::to_value(job("Solution", &pinned())).unwrap());
    for key in [None, Some("wrong-key"), Some("")] {
        let (status, err) = call(&app, "POST", "/v1/runs", key, Some("k"), body.clone()).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert_eq!(err["error"]["code"], "unauthorized");
        validate("error.schema.json", &err);
    }
    let (status, _) = call(&app, "GET", "/v1/limits", None, None, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(provider.created().is_empty());
}

#[tokio::test]
async fn f003_ac11_requests_that_dont_match_the_schema_are_refused_and_nothing_runs() {
    let (app, provider) = app(
        FakeProvider::always(FakeBehavior::Verdict(verdict(Verdict::Passed, "ok"))),
        4,
    )
    .await;
    let mut bad = serde_json::to_value(job("Solution", &pinned())).unwrap();
    bad["submission"]["module"] = json!("Solution; rm -rf /");
    let (status, err) = call(&app, "POST", "/v1/runs", Some(KEY), Some("k"), Some(bad)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(err["error"]["code"], "invalid_job");
    let (status, err) = call(
        &app,
        "POST",
        "/v1/runs",
        Some(KEY),
        None,
        Some(serde_json::to_value(job("Solution", &pinned())).unwrap()),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(err["error"]["code"], "missing_idempotency_key");
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(provider.created().is_empty());
}

#[tokio::test]
async fn f003_ac12_at_most_n_runs_at_once_and_waiting_runs_start_in_arrival_order() {
    let provider = FakeProvider::always(FakeBehavior::Verdict(verdict(Verdict::Passed, "ok")))
        .with_step_delay(Duration::from_millis(40));
    let (app, provider) = app(provider, 2).await;
    let mut ids = Vec::new();
    for i in 0..5 {
        let (_, run) = submit(&app, &format!("M{i}"), &format!("k{i}")).await;
        ids.push(run["id"].as_str().unwrap().to_owned());
    }
    for id in &ids {
        assert_eq!(wait_done(&app, id).await["status"], "finished");
    }
    assert_eq!(provider.peak_live(), 2);
    let started: Vec<String> = provider
        .calls()
        .iter()
        .filter(|c| c.step == Step::Prepare)
        .map(|c| {
            serde_json::from_str::<Value>(&c.job_json).unwrap()["submission"]["module"]
                .as_str()
                .unwrap()
                .to_owned()
        })
        .collect();
    assert_eq!(started, ["M0", "M1", "M2", "M3", "M4"]);
}

#[tokio::test]
async fn f003_ac14_a_runs_cost_never_exceeds_the_announced_maximum() {
    let (app, _) = app(
        FakeProvider::always(FakeBehavior::Verdict(verdict(Verdict::Passed, "ok"))),
        4,
    )
    .await;
    let (status, limits) = call(&app, "GET", "/v1/limits", Some(KEY), None, None).await;
    assert_eq!(status, StatusCode::OK);
    validate("limits.schema.json", &limits);
    assert_eq!(limits["timeLimitMs"], 6 * 3600 * 1000);
    let (_, run) = submit(&app, "Solution", "k").await;
    let done = wait_done(&app, run["id"].as_str().unwrap()).await;
    assert!(
        done["result"]["costCents"].as_u64().unwrap() <= limits["maxCostCents"].as_u64().unwrap()
    );
}

#[tokio::test]
async fn f003_ac8_machines_left_over_from_a_crash_are_destroyed_at_start() {
    let provider = FakeProvider::always(FakeBehavior::Verdict(verdict(Verdict::Passed, "ok")));
    // Simulate a crash: a machine exists before the service starts.
    let leftover = provider.create().await.unwrap();
    drop(leftover);
    assert_eq!(provider.list_machines().await.unwrap().len(), 1);
    let (_app, provider) = app(provider, 4).await;
    assert!(provider.list_machines().await.unwrap().is_empty());
}

/// Code review R5: when the first sweep can't list machines (expired credentials,
/// say), the service doesn't start, rather than silently leaving leftovers.
#[tokio::test]
async fn f003_ac8_a_sweep_that_cannot_list_machines_fails_the_start() {
    let provider = FakeProvider::always(FakeBehavior::Verdict(verdict(Verdict::Passed, "ok")));
    provider.fail_list();
    let store = Store::open("sqlite::memory:").await.unwrap();
    let config = ServiceConfig {
        snapshots: snapshots(),
        ..Default::default()
    };
    let service = RunnerService::new(provider, store, config).unwrap();
    let error = service.start().await.unwrap_err();
    assert!(
        error.to_string().contains("listing machines failed"),
        "{error}"
    );
}

#[tokio::test]
async fn f003_an_unknown_run_is_not_found() {
    let (app, _) = app(FakeProvider::always(FakeBehavior::Tampered), 4).await;
    let (status, err) = call(&app, "GET", "/v1/runs/nope", Some(KEY), None, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(err["error"]["code"], "not_found");
}

#[test]
fn f003_a_provider_without_vm_isolation_is_refused_unless_allowed() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let store = Store::open("sqlite::memory:").await.unwrap();
        let unisolated =
            FakeProvider::always(FakeBehavior::Tampered).with_isolation(Isolation::None);
        assert!(
            RunnerService::new(unisolated.clone(), store.clone(), ServiceConfig::default())
                .is_err()
        );
        let allowed = ServiceConfig {
            allow_unisolated: true,
            ..Default::default()
        };
        assert!(RunnerService::new(unisolated, store, allowed).is_ok());
    });
}

#[test]
fn f003_ac13_the_openapi_description_references_the_published_shapes() {
    let api = &published()["openapi.json"];
    assert_eq!(api["openapi"], "3.1.0");
    for path in ["/v1/runs", "/v1/runs/{id}", "/v1/limits"] {
        assert!(api["paths"].get(path).is_some(), "{path} missing");
    }
    for schema in ["Job", "RunView", "LimitsView", "ErrorView"] {
        assert!(
            api["components"]["schemas"].get(schema).is_some(),
            "{schema} missing"
        );
    }
    // Code review R11: the error responses come from ErrorCode, under the status that
    // always goes with each code, and the key's limit is the code's.
    let post = &api["paths"]["/v1/runs"]["post"];
    for (status, codes) in [
        ("400", "invalid_job or missing_idempotency_key"),
        ("401", "unauthorized"),
        ("409", "idempotency_key_mismatch"),
        ("413", "payload_too_large"),
    ] {
        assert_eq!(post["responses"][status]["description"], codes, "{status}");
    }
    assert_eq!(
        post["parameters"][0]["schema"]["maxLength"],
        json!(proofexchange_runner::api::MAX_KEY_LEN)
    );
    assert_eq!(
        ErrorCode::PayloadTooLarge.status(),
        StatusCode::PAYLOAD_TOO_LARGE
    );
}

/// Pen-test Opus H3: a machine whose destroy failed is swept while no run is active.
#[tokio::test]
async fn f003_ac8_leftover_machines_are_swept_periodically_while_idle() {
    let provider = FakeProvider::always(FakeBehavior::Verdict(verdict(Verdict::Passed, "ok")));
    let config = ServiceConfig {
        sweep_interval: Duration::from_millis(50),
        ..Default::default()
    };
    let store = Store::open("sqlite::memory:").await.unwrap();
    let service = RunnerService::new(provider.clone(), store, config).unwrap();
    service.start().await.unwrap();
    let leftover = provider.create().await.unwrap();
    drop(leftover);
    for _ in 0..100 {
        if provider.list_machines().await.unwrap().is_empty() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("the leftover machine was never swept");
}

/// Pen-test Opus H3: a run interrupted by a restart reports the most it can have
/// cost, not 0, since its machine ran for an unknown time.
#[tokio::test]
async fn f003_ac8_an_interrupted_run_reports_the_maximum_cost() {
    let provider = FakeProvider::always(FakeBehavior::Verdict(verdict(Verdict::Passed, "ok")));
    let store = Store::open("sqlite::memory:").await.unwrap();
    let Inserted::New(record) = store
        .insert("k", &job("Solution", &pinned()))
        .await
        .unwrap()
    else {
        panic!("new run expected");
    };
    store.start_next().await.unwrap().unwrap();
    let config = ServiceConfig::default();
    let max = provider.max_cost_cents(config.time_limit);
    let service = RunnerService::new(provider, store, config).unwrap();
    service.start().await.unwrap();
    let view = serde_json::to_value(service.get(&record.id).await.unwrap().unwrap()).unwrap();
    assert_eq!(view["status"], "infrastructure_error");
    assert_eq!(view["error"]["costCents"].as_u64().unwrap(), max);
}

/// Pen-test Opus L4: oversized requests, unknown routes and wrong methods get JSON
/// errors with stable codes too (F-003-AC11).
#[tokio::test]
async fn f003_ac11_every_error_has_a_stable_code() {
    let (app, _) = app(FakeProvider::always(FakeBehavior::Tampered), 4).await;
    let huge = json!({ "padding": "x".repeat(9_000_000) });
    let (status, err) = call(&app, "POST", "/v1/runs", Some(KEY), Some("k"), Some(huge)).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(err["error"]["code"], "payload_too_large");
    validate("error.schema.json", &err);

    let (status, err) = call(&app, "GET", "/v1/nothing", Some(KEY), None, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(err["error"]["code"], "not_found");

    let (status, err) = call(&app, "DELETE", "/v1/limits", Some(KEY), None, None).await;
    assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED);
    assert_eq!(err["error"]["code"], "method_not_allowed");
}
