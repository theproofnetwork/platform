//! What a job needs from an isolation technology. gVisor is `runsc.rs`;
//! another one, such as microVMs, implements this trait.
use crate::contract::{End, Limits, Resources};
use crate::net::Allow;
use std::path::PathBuf;

/// One step: run `command` in `rootfs`, seeing only these files and reaching only what is allowed.
pub struct Run {
    pub name: String,
    pub rootfs: PathBuf,
    pub command: Vec<String>,
    /// Read-only, at `/in/<name>`.
    pub inputs: Vec<(String, PathBuf)>,
    /// Writable, empty, at `/out`.
    pub out: PathBuf,
    /// Where the output of the step goes, cut at `max_log_bytes`.
    pub log: PathBuf,
    pub max_log_bytes: u64,
    pub limits: Limits,
    pub resources: Resources,
    pub network: Allow,
    /// `/etc/hosts`, for a step that may reach something.
    pub hosts: Option<PathBuf>,
}

pub trait Sandbox: Send + Sync {
    /// Runs to the end, or until `stop` says so, and leaves nothing running.
    /// `None`: stopped.
    fn run(&self, run: &Run, stop: &dyn Fn() -> bool) -> Option<End>;

    /// The same, but the step gets SIGTERM once `save` says so, and goes on.
    fn run_saving(&self, run: &Run, stop: &dyn Fn() -> bool, _save: &dyn Fn() -> bool) -> Option<End> {
        self.run(run, stop)
    }
}
