//! An in-process machine provider for tests. Each run follows a scripted
//! behavior, so every case in F-003 can be produced without Docker or a cloud.

use std::collections::{BTreeMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::contract::{
    CHALLENGE_BUNDLE, JOB_FILE, JobFile, PinnedImage, SUBMISSION_BUNDLE, VerdictFile,
};
use crate::machines::{
    InfrastructureError, Input, Isolation, Machine, MachineProvider, OutFile, Step, StepResult,
    cents_for,
};

#[derive(Clone, Debug)]
pub enum FakeBehavior {
    /// `check` exits 0 and writes this verdict.
    Verdict(VerdictFile),
    /// `check` exits with `exit_code` and leaves this raw verdict file (or none).
    Raw {
        verdict_json: Option<String>,
        exit_code: Option<i32>,
    },
    Timeout(Step),
    OutOfMemory(Step),
    /// `prepare` reports a submission hash that differs from the locator's.
    Tampered,
    /// `prepare` writes no sources.json.
    NoSources,
    /// A failure on our side: when creating the machine (None) or during a step.
    Infrastructure(Option<Step>),
    /// Reading the logs at the end fails (and `check` writes no verdict).
    LogsUnreadable,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StepCall {
    pub machine_id: String,
    pub step: Step,
    pub job_json: String,
}

type Script = dyn Fn(usize) -> FakeBehavior + Send + Sync;

#[derive(Default)]
struct State {
    next: usize,
    created: Vec<String>,
    live: HashSet<String>,
    calls: Vec<StepCall>,
    /// (machine id, file name, content) of every `put_input`.
    inputs: Vec<(String, String, Vec<u8>)>,
    fail_destroy: HashSet<String>,
    /// The next `list_machines` fails.
    fail_list: bool,
    /// The most machines that were alive at the same time (F-003-AC12).
    peak_live: usize,
}

#[derive(Clone)]
pub struct FakeProvider {
    script: Arc<Script>,
    state: Arc<Mutex<State>>,
    isolation: Isolation,
    cents_per_hour: u64,
    step_delay: Duration,
}

impl FakeProvider {
    pub fn new(script: impl Fn(usize) -> FakeBehavior + Send + Sync + 'static) -> Self {
        Self {
            script: Arc::new(script),
            state: Arc::default(),
            isolation: Isolation::Vm,
            cents_per_hour: 20,
            step_delay: Duration::ZERO,
        }
    }

    /// Every step takes this long (real time), so runs overlap in concurrency tests.
    pub fn with_step_delay(mut self, delay: Duration) -> Self {
        self.step_delay = delay;
        self
    }

    pub fn peak_live(&self) -> usize {
        self.state.lock().unwrap().peak_live
    }

    /// Always the same behavior.
    pub fn always(behavior: FakeBehavior) -> Self {
        Self::new(move |_| behavior.clone())
    }

    pub fn with_isolation(mut self, isolation: Isolation) -> Self {
        self.isolation = isolation;
        self
    }

    /// Make destroying this machine fail once (to test the sweeper).
    pub fn fail_destroy(&self, machine_id: &str) {
        self.state
            .lock()
            .unwrap()
            .fail_destroy
            .insert(machine_id.to_owned());
    }

    /// Make the next listing of machines fail (expired credentials, say).
    pub fn fail_list(&self) {
        self.state.lock().unwrap().fail_list = true;
    }

    pub fn created(&self) -> Vec<String> {
        self.state.lock().unwrap().created.clone()
    }

    pub fn calls(&self) -> Vec<StepCall> {
        self.state.lock().unwrap().calls.clone()
    }

    /// Every file put into a machine's `/in`: (machine id, name, content).
    pub fn inputs(&self) -> Vec<(String, String, Vec<u8>)> {
        self.state.lock().unwrap().inputs.clone()
    }
}

impl MachineProvider for FakeProvider {
    type Machine = FakeMachine;

    fn name(&self) -> &'static str {
        "fake"
    }

    fn isolation(&self) -> Isolation {
        self.isolation
    }

    async fn create(&self) -> Result<FakeMachine, InfrastructureError> {
        let mut state = self.state.lock().unwrap();
        let index = state.next;
        state.next += 1;
        let behavior = (self.script)(index);
        if let FakeBehavior::Infrastructure(None) = behavior {
            return Err(InfrastructureError(format!(
                "simulated: machine {index} failed to start"
            )));
        }
        let id = format!("fake-{index}");
        state.created.push(id.clone());
        state.live.insert(id.clone());
        state.peak_live = state.peak_live.max(state.live.len());
        Ok(FakeMachine {
            id,
            behavior,
            state: self.state.clone(),
            output: Output::default(),
            step_delay: self.step_delay,
        })
    }

    async fn destroy(&self, machine_id: &str) -> Result<(), InfrastructureError> {
        let mut state = self.state.lock().unwrap();
        if state.fail_destroy.remove(machine_id) {
            return Err(InfrastructureError(format!(
                "simulated: could not destroy {machine_id}"
            )));
        }
        state.live.remove(machine_id);
        Ok(())
    }

    async fn list_machines(&self) -> Result<Vec<String>, InfrastructureError> {
        if std::mem::take(&mut self.state.lock().unwrap().fail_list) {
            return Err(InfrastructureError(
                "simulated: listing machines failed".into(),
            ));
        }
        let mut live: Vec<String> = self.state.lock().unwrap().live.iter().cloned().collect();
        live.sort();
        Ok(live)
    }

    fn max_cost_cents(&self, time_limit: Duration) -> u64 {
        cents_for(self.cents_per_hour, time_limit)
    }

    fn cost_cents(&self, duration: Duration) -> u64 {
        cents_for(self.cents_per_hour, duration)
    }
}

/// What the steps left in `/out`.
#[derive(Default)]
struct Output {
    sources_json: Option<String>,
    verdict_json: Option<String>,
    logs: BTreeMap<String, String>,
}

pub struct FakeMachine {
    id: String,
    behavior: FakeBehavior,
    state: Arc<Mutex<State>>,
    output: Output,
    step_delay: Duration,
}

impl FakeMachine {
    /// The last content put into this machine's `/in/<name>`.
    fn input(&self, name: &str) -> Option<String> {
        self.state
            .lock()
            .unwrap()
            .inputs
            .iter()
            .rev()
            .find(|(m, n, _)| *m == self.id && n == name)
            .map(|(_, _, content)| String::from_utf8_lossy(content).into_owned())
    }
}

impl Machine for FakeMachine {
    fn id(&self) -> &str {
        &self.id
    }

    async fn put_input(&mut self, input: Input, content: &[u8]) -> Result<(), InfrastructureError> {
        self.state.lock().unwrap().inputs.push((
            self.id.clone(),
            input.file_name().to_owned(),
            content.to_vec(),
        ));
        Ok(())
    }

    async fn ready(&mut self, _image: &PinnedImage) -> Result<(), InfrastructureError> {
        Ok(())
    }

    async fn run_step(
        &mut self,
        step: Step,
        _image: &PinnedImage,
        _timeout: Duration,
    ) -> Result<StepResult, InfrastructureError> {
        let job_json = self.input(JOB_FILE).unwrap_or_default();
        self.state.lock().unwrap().calls.push(StepCall {
            machine_id: self.id.clone(),
            step,
            job_json: job_json.clone(),
        });
        if !self.step_delay.is_zero() {
            tokio::time::sleep(self.step_delay).await;
        }
        let ok = StepResult {
            exit_code: Some(0),
            ..Default::default()
        };
        match &self.behavior {
            FakeBehavior::Infrastructure(Some(s)) if *s == step => {
                return Err(InfrastructureError(format!(
                    "simulated: connection to {} dropped",
                    self.id
                )));
            }
            FakeBehavior::Timeout(s) if *s == step => {
                return Ok(StepResult {
                    exit_code: Some(137),
                    timed_out: true,
                    ..Default::default()
                });
            }
            FakeBehavior::OutOfMemory(s) if *s == step => {
                return Ok(StepResult {
                    exit_code: Some(137),
                    out_of_memory: true,
                    ..Default::default()
                });
            }
            _ => {}
        }
        // Named like the real adapters' runner logs.
        self.output.logs.insert(
            format!("runner/{}.log", step.as_str()),
            format!("{} ran on {}", step.as_str(), self.id),
        );
        match step {
            Step::Prepare => {
                // Like a real verifier: no sources without both snapshots in /in.
                let snapshots_delivered = self.input(CHALLENGE_BUNDLE).is_some()
                    && self.input(SUBMISSION_BUNDLE).is_some();
                if snapshots_delivered && !matches!(self.behavior, FakeBehavior::NoSources) {
                    let job: JobFile =
                        serde_json::from_str(&job_json).expect("the runner writes valid job files");
                    let submission = if matches!(self.behavior, FakeBehavior::Tampered) {
                        "f".repeat(64)
                    } else {
                        job.submission.snapshot.sha256.to_string()
                    };
                    self.output.sources_json = Some(format!(
                        r#"{{"challenge":"{}","submission":"{}"}}"#,
                        job.challenge.snapshot.sha256, submission
                    ));
                }
                Ok(ok)
            }
            Step::Check => match &self.behavior {
                FakeBehavior::Verdict(v) => {
                    self.output.verdict_json = Some(serde_json::to_string(v).expect("serializes"));
                    Ok(ok)
                }
                FakeBehavior::Raw {
                    verdict_json,
                    exit_code,
                } => {
                    self.output.verdict_json = verdict_json.clone();
                    Ok(StepResult {
                        exit_code: *exit_code,
                        ..Default::default()
                    })
                }
                _ => Ok(ok),
            },
        }
    }

    async fn read_file(&mut self, file: OutFile) -> Result<Option<String>, InfrastructureError> {
        Ok(match file {
            OutFile::Sources => self.output.sources_json.clone(),
            OutFile::Verdict => self.output.verdict_json.clone(),
        })
    }

    async fn read_logs(&mut self) -> Result<BTreeMap<String, String>, InfrastructureError> {
        if matches!(self.behavior, FakeBehavior::LogsUnreadable) {
            return Err(InfrastructureError(format!(
                "simulated: the logs of {} can't be read",
                self.id
            )));
        }
        Ok(self.output.logs.clone())
    }
}
