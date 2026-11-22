//! Machine providers. `fake` for tests (feature `test-support`), `docker` for local development with
//! trusted verifiers, `aws` (one EC2 instance per run) for real submissions.

pub mod aws;
pub mod aws_sdk;
pub mod docker;
#[cfg(feature = "test-support")]
pub mod fake;
pub mod ssh;
