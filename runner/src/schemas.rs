//! The published machine-readable descriptions (F-003-AC13): JSON Schemas for
//! the contract files and the API, and the OpenAPI description. All generated
//! from the Rust types, so they can't drift from what the code does.

use std::collections::BTreeMap;

use schemars::generate::SchemaSettings;
use serde_json::{Value, json};

use crate::api::MAX_KEY_LEN;
use crate::contract::{Job, SourcesFile, VerdictFile};
use crate::views::{ErrorCode, ErrorView, LimitsView, RunView};

/// What every protected route can answer besides its own codes.
const ALWAYS: [ErrorCode; 3] = [
    ErrorCode::Unauthorized,
    ErrorCode::MethodNotAllowed,
    ErrorCode::Internal,
];

/// Every file in `runner/schemas/`, by name.
pub fn published() -> BTreeMap<&'static str, Value> {
    let schema = |s: schemars::Schema| s.to_value();
    BTreeMap::from([
        ("job.schema.json", schema(schemars::schema_for!(Job))),
        (
            "verdict.schema.json",
            schema(schemars::schema_for!(VerdictFile)),
        ),
        (
            "sources.schema.json",
            schema(schemars::schema_for!(SourcesFile)),
        ),
        ("run.schema.json", schema(schemars::schema_for!(RunView))),
        (
            "limits.schema.json",
            schema(schemars::schema_for!(LimitsView)),
        ),
        (
            "error.schema.json",
            schema(schemars::schema_for!(ErrorView)),
        ),
        ("openapi.json", openapi()),
    ])
}

/// The OpenAPI 3.1 description of the runner API.
pub fn openapi() -> Value {
    let mut settings = SchemaSettings::draft2020_12();
    settings.definitions_path = "/components/schemas".into();
    let mut generator = settings.into_generator();
    let job = generator.subschema_for::<Job>().to_value();
    let run = generator.subschema_for::<RunView>().to_value();
    let limits = generator.subschema_for::<LimitsView>().to_value();
    let error = generator.subschema_for::<ErrorView>().to_value();
    let components = Value::Object(generator.take_definitions(true));

    // The responses of a route: its successes plus the error codes it can answer,
    // each under the status that always goes with it (`ErrorCode::status`).
    let responses = |ok: Value, codes: &[ErrorCode]| -> Value {
        let mut all: serde_json::Map<String, Value> =
            serde_json::from_value(ok).expect("responses are an object");
        let mut by_status: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for code in codes.iter().chain(&ALWAYS) {
            by_status
                .entry(code.status().as_u16().to_string())
                .or_default()
                .push(code.name());
        }
        for (status, names) in by_status {
            all.insert(status, json!({ "description": names.join(" or "), "content": { "application/json": { "schema": error } } }));
        }
        all.into()
    };

    json!({
        "openapi": "3.1.0",
        "info": {
            "title": "proofexchange runner",
            "version": env!("CARGO_PKG_VERSION"),
            "description": "Runs a verifier on a submission in an isolated, throwaway machine and reports what happened (F-003). Only the platform calls it."
        },
        "components": {
            "schemas": components,
            "securitySchemes": { "platformKey": { "type": "http", "scheme": "bearer" } }
        },
        "security": [{ "platformKey": [] }],
        "paths": {
            "/v1/runs": {
                "post": {
                    "summary": "Start a run, or return the run started earlier with the same Idempotency-Key",
                    "parameters": [{
                        "name": "Idempotency-Key", "in": "header", "required": true,
                        "schema": { "type": "string", "minLength": 1, "maxLength": MAX_KEY_LEN }
                    }],
                    "requestBody": { "required": true, "content": { "application/json": { "schema": job } } },
                    "responses": responses(
                        json!({
                            "201": { "description": "A new run was accepted", "content": { "application/json": { "schema": run } } },
                            "200": { "description": "The run started earlier with this Idempotency-Key", "content": { "application/json": { "schema": run } } }
                        }),
                        &[ErrorCode::InvalidJob, ErrorCode::MissingIdempotencyKey, ErrorCode::IdempotencyKeyMismatch, ErrorCode::PayloadTooLarge],
                    )
                }
            },
            "/v1/runs/{id}": {
                "get": {
                    "summary": "A run's status and, once finished, its result",
                    "parameters": [{ "name": "id", "in": "path", "required": true, "schema": { "type": "string" } }],
                    "responses": responses(
                        json!({ "200": { "description": "The run", "content": { "application/json": { "schema": run } } } }),
                        &[ErrorCode::NotFound],
                    )
                }
            },
            "/v1/limits": {
                "get": {
                    "summary": "The fixed machine, the time limit and the most one run can cost",
                    "responses": responses(
                        json!({ "200": { "description": "The limits", "content": { "application/json": { "schema": limits } } } }),
                        &[],
                    )
                }
            },
            "/v1/openapi.json": {
                "get": { "summary": "This description", "security": [], "responses": { "200": { "description": "OpenAPI 3.1" } } }
            }
        }
    })
}
