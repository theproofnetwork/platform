//! The provider interface: one adapter per place machines come from (local
//! Docker, AWS, …). The rest of the runner never talks to a cloud directly.

use std::collections::BTreeMap;
use std::future::Future;
use std::time::Duration;

use crate::contract::{PinnedImage, machine};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Step {
    /// Unpacks the inputs and builds what `check` needs; no network.
    Prepare,
    /// Judges the submission; no network, `/work` read-only.
    Check,
}

impl Step {
    pub fn as_str(self) -> &'static str {
        match self {
            Step::Prepare => "prepare",
            Step::Check => "check",
        }
    }
}

/// The machine every run gets: what a provider starts, and what `/v1/limits` reports.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MachineSize {
    pub vcpus: u32,
    pub memory_gb: u32,
    pub disk_gb: u32,
}

impl MachineSize {
    /// F-003's fixed machine.
    pub const SPEC: Self = Self {
        vcpus: machine::VCPUS,
        memory_gb: machine::MEMORY_GB,
        disk_gb: machine::DISK_GB,
    };
}

/// How well an adapter isolates a run. Only `Vm` (its own kernel, provider
/// firewall) may run untrusted submissions; `None` is for development with
/// trusted test verifiers.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Isolation {
    Vm,
    None,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct StepResult {
    /// None when the process was killed by a signal.
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    pub out_of_memory: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct StepOutput {
    /// `/out/sources.json`, once `prepare` wrote it.
    pub sources_json: Option<String>,
    /// `/out/verdict.json`, once `check` wrote it.
    pub verdict_json: Option<String>,
    /// Files under `/out/logs/` plus the runner's own step logs, by name.
    pub logs: BTreeMap<String, String>,
}

/// Input file names are fixed by the runner (`challenge.bundle`, `submission.bundle`); this guards the
/// adapters anyway.
pub fn check_input_name(name: &str) -> Result<(), InfrastructureError> {
    let plain = !name.is_empty()
        && !name.starts_with('.')
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-');
    if plain {
        Ok(())
    } else {
        Err(InfrastructureError(format!(
            "not a plain input file name: {name:?}"
        )))
    }
}

/// Every machine's id starts with this, in every adapter, so leftovers are
/// recognisable (pen-test Opus H3).
pub const MACHINE_PREFIX: &str = "pxr-";

/// What `d` of a machine at `cents_per_hour` costs, rounded up to whole cents.
pub fn cents_for(cents_per_hour: u64, d: Duration) -> u64 {
    let cents = (u128::from(cents_per_hour) * d.as_millis()).div_ceil(3_600_000);
    u64::try_from(cents).unwrap_or(u64::MAX)
}

/// `d` in whole milliseconds, for the API.
pub fn millis(d: Duration) -> u64 {
    u64::try_from(d.as_millis()).unwrap_or(u64::MAX)
}

/// A failure on our side: a machine didn't start, a connection dropped.
/// Never reported as the prover's verdict (F-003).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("infrastructure failure: {0}")]
pub struct InfrastructureError(pub String);

/// One fresh machine, used for exactly one run and then destroyed.
pub trait Machine: Send {
    fn id(&self) -> &str;

    /// Puts a file into the machine's `/in` (`job.json`, the challenge's and the
    /// submission's snapshots), before `prepare`. `name` is a plain file name chosen by
    /// the runner, never by a user.
    fn put_input(
        &mut self,
        name: &str,
        content: &[u8],
    ) -> impl Future<Output = Result<(), InfrastructureError>> + Send;

    /// Gets the machine ready for the steps once the inputs are in: makes the verifier
    /// image available and cuts the network. Not counted against the time limit.
    fn ready(
        &mut self,
        image: &PinnedImage,
    ) -> impl Future<Output = Result<(), InfrastructureError>> + Send;

    /// Runs one verifier step. `timeout` is what's left of the run's time limit.
    fn run_step(
        &mut self,
        step: Step,
        image: &PinnedImage,
        timeout: Duration,
    ) -> impl Future<Output = Result<StepResult, InfrastructureError>> + Send;

    fn read_output(
        &mut self,
    ) -> impl Future<Output = Result<StepOutput, InfrastructureError>> + Send;
}

pub trait MachineProvider: Send + Sync {
    type Machine: Machine;

    fn name(&self) -> &'static str;
    fn isolation(&self) -> Isolation;
    /// The machine each run gets.
    fn machine_size(&self) -> MachineSize {
        MachineSize::SPEC
    }
    fn create(&self) -> impl Future<Output = Result<Self::Machine, InfrastructureError>> + Send;
    /// Destroys a machine. Safe to call twice.
    fn destroy(
        &self,
        machine_id: &str,
    ) -> impl Future<Output = Result<(), InfrastructureError>> + Send;
    /// Machines this provider still has, for the sweeper.
    fn list_machines(
        &self,
    ) -> impl Future<Output = Result<Vec<String>, InfrastructureError>> + Send;
    /// The most a run with this time limit can cost, in cents.
    fn max_cost_cents(&self, time_limit: Duration) -> u64;
    /// What a run that took `duration` cost, in cents.
    fn cost_cents(&self, duration: Duration) -> u64;
}
