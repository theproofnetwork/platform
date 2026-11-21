//! The published machine-readable descriptions (F-003-AC13): JSON Schemas for
//! the contract files and the API, and the OpenAPI description. All generated
//! from the Rust types, so they can't drift from what the code does.

use std::collections::BTreeMap;

use schemars::generate::SchemaSettings;
use serde_json::{Value, json};

use crate::contract::{Job, SourcesFile, VerdictFile};
use crate::views::{ErrorView, LimitsView, RunView};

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

    let errors = |codes: &[(&str, &str)]| -> Value {
        codes
            .iter()
            .map(|(status, description)| ((*status).to_owned(), json!({ "description": description, "content": { "application/json": { "schema": error } } })))
            .collect::<serde_json::Map<_, _>>()
            .into()
    };
    let with = |mut base: Value, extra: Value| {
        base.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        base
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
                        "schema": { "type": "string", "minLength": 1, "maxLength": 200 }
                    }],
                    "requestBody": { "required": true, "content": { "application/json": { "schema": job } } },
                    "responses": with(
                        json!({
                            "201": { "description": "A new run was accepted", "content": { "application/json": { "schema": run } } },
                            "200": { "description": "The run started earlier with this Idempotency-Key", "content": { "application/json": { "schema": run } } }
                        }),
                        errors(&[("400", "invalid_job or missing_idempotency_key"), ("401", "unauthorized"), ("409", "idempotency_key_mismatch"), ("413", "payload_too_large")]),
                    )
                }
            },
            "/v1/runs/{id}": {
                "get": {
                    "summary": "A run's status and, once finished, its result",
                    "parameters": [{ "name": "id", "in": "path", "required": true, "schema": { "type": "string" } }],
                    "responses": with(
                        json!({ "200": { "description": "The run", "content": { "application/json": { "schema": run } } } }),
                        errors(&[("401", "unauthorized"), ("404", "not_found")]),
                    )
                }
            },
            "/v1/limits": {
                "get": {
                    "summary": "The fixed machine, the time limit and the most one run can cost",
                    "responses": with(
                        json!({ "200": { "description": "The limits", "content": { "application/json": { "schema": limits } } } }),
                        errors(&[("401", "unauthorized")]),
                    )
                }
            },
            "/v1/openapi.json": {
                "get": { "summary": "This description", "security": [], "responses": { "200": { "description": "OpenAPI 3.1" } } }
            }
        }
    })
}
