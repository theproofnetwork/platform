//! Machine providers. `fake` for tests, `docker` for local development; a VM
//! adapter (AWS) is needed for untrusted submissions.

pub mod docker;
pub mod fake;
