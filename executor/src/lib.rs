//! Runs on a node: leases jobs from the verification Worker over HTTPS, runs
//! each step in its own sandbox and reports what happened. It decides nothing.
pub mod api;
pub mod cache;
pub mod contract;
pub mod fetch;
pub mod files;
pub mod images;
pub mod job;
pub mod net;
pub mod oci;
pub mod outdir;
pub mod runsc;
pub mod sandbox;
pub mod selftest;
pub mod trees;
