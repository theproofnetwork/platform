//! The proofexchange runner (F-003): runs a verifier on a submission in an
//! isolated machine that is thrown away afterwards, and reports what happened.

pub mod adapters;
pub mod api;
pub mod contract;
pub mod docker_commands;
pub mod machines;
pub mod output;
pub mod process;
pub mod run;
pub mod schemas;
pub mod service;
pub mod snapshots;
pub mod store;
pub mod views;
