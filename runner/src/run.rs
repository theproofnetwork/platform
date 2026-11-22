//! One run of a verifier on one fresh machine (F-003, "Running", and the
//! runner's own rules in "Verifier contract").

use std::collections::BTreeMap;
use std::time::Duration;

use tokio::time::Instant;

use crate::contract::{Job, SourcesFile, Verdict, VerdictFile, runner_reasons};
use crate::machines::{
    InfrastructureError, Input, Machine, MachineProvider, OutFile, Step, StepResult,
};
use crate::snapshots::SnapshotStore;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunResult {
    pub machine_id: String,
    pub outcome: Outcome,
    pub logs: BTreeMap<String, String>,
    pub duration: Duration,
    pub cost_cents: u64,
    /// Set when the machine couldn't be destroyed; the sweeper removes it later.
    pub destroy_error: Option<String>,
}

/// What a run ended with: the verifier's verdict, or the runner's own reason.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Outcome {
    pub verdict: Verdict,
    pub reason: String,
    pub message: String,
    pub hashes: BTreeMap<String, String>,
    pub versions: BTreeMap<String, String>,
}

impl From<VerdictFile> for Outcome {
    fn from(v: VerdictFile) -> Self {
        Self {
            verdict: v.verdict,
            reason: v.reason.into(),
            message: v.message,
            hashes: v.hashes,
            versions: v.versions,
        }
    }
}

impl Outcome {
    fn couldnt_finish(reason: &str, message: impl Into<String>) -> Self {
        Self {
            verdict: Verdict::CouldntFinish,
            reason: reason.to_owned(),
            message: message.into(),
            hashes: BTreeMap::new(),
            versions: BTreeMap::new(),
        }
    }
}

/// A run that failed on our side, with what it cost: 0 when no machine was started,
/// otherwise the machine's time, capped at the announced maximum.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
#[error("{error}")]
pub struct RunError {
    pub error: InfrastructureError,
    pub cost_cents: u64,
}

/// Runs a job on one fresh machine: the inputs into `/in`, `ready`, `prepare`, the
/// tamper check, `check`, and turns what happened into a result.
///
/// The machine is destroyed afterwards, whatever happened (F-003-AC11). Failures on
/// our side come back as `RunError`; everything the verifier itself does, including
/// crashing, ends in a result.
pub async fn run_once<P: MachineProvider>(
    job: &Job,
    provider: &P,
    snapshots: &SnapshotStore,
    time_limit: Duration,
) -> Result<RunResult, RunError> {
    let no_machine = |error| RunError {
        error,
        cost_cents: 0,
    };
    // Both snapshots first: a missing or different one fails the run before a machine
    // costs anything.
    let challenge = snapshots
        .get(&job.challenge.snapshot.bundle_sha256)
        .await
        .map_err(no_machine)?;
    let submission = snapshots
        .get(&job.submission.snapshot.bundle_sha256)
        .await
        .map_err(no_machine)?;
    let inputs = [
        (Input::Job, job.job_file_json().into_bytes()),
        (Input::Challenge, challenge),
        (Input::Submission, submission),
    ];
    let started = Instant::now();
    let mut machine = provider.create().await.map_err(no_machine)?;
    let machine_id = machine.id().to_owned();

    let steps = async {
        for (input, content) in &inputs {
            machine.put_input(*input, content).await?;
        }
        machine.ready(&job.verifier.image).await?;
        // One time limit for both steps, from when `prepare` starts. Everything
        // around them is bounded by the provider and counted in its
        // `max_cost_cents` (pen-test Opus M2).
        run_steps(job, &mut machine, time_limit, Instant::now()).await
    }
    .await;
    // The logs, once (a failure to read them is noted, not hidden; code review R5).
    let logs = match &steps {
        Ok(_) => machine.read_logs().await.unwrap_or_else(|e| {
            BTreeMap::from([(
                "runner/output.log".to_owned(),
                format!("the logs couldn't be read: {}", e.0),
            )])
        }),
        Err(_) => BTreeMap::new(),
    };
    let destroy_error = provider.destroy(&machine_id).await.err().map(|e| e.0);

    let duration = started.elapsed();
    // Never above the announced maximum: that already covers everything around the
    // steps, and a slow teardown *wait* bills nothing past termination.
    let cost_cents = provider
        .cost_cents(duration)
        .min(provider.max_cost_cents(time_limit));
    let outcome = steps.map_err(|error| RunError { error, cost_cents })?;
    Ok(RunResult {
        machine_id,
        outcome,
        logs,
        duration,
        cost_cents,
        destroy_error,
    })
}

async fn run_steps<M: Machine>(
    job: &Job,
    machine: &mut M,
    time_limit: Duration,
    prepare_started: Instant,
) -> Result<Outcome, InfrastructureError> {
    let image = &job.verifier.image;

    let prepared = machine.run_step(Step::Prepare, image, time_limit).await?;
    if let Some(problem) = limit_or_crash(&prepared, Step::Prepare) {
        return Ok(problem);
    }

    // Tamper check: what prepare reports having unpacked must match the locators'
    // hashes, or check doesn't run.
    let sources = machine.read_file(OutFile::Sources).await?;
    let Some(sources) = sources else {
        return Ok(Outcome::couldnt_finish(
            runner_reasons::VERIFIER_ERROR,
            "prepare wrote no /out/sources.json.",
        ));
    };
    let sources = match SourcesFile::parse(&sources) {
        Ok(s) => s,
        Err(e) => {
            return Ok(Outcome::couldnt_finish(
                runner_reasons::VERIFIER_ERROR,
                format!("/out/sources.json breaks the contract: {e}."),
            ));
        }
    };
    for (name, reported, expected) in [
        (
            "challenge",
            &sources.challenge,
            &job.challenge.snapshot.sha256,
        ),
        (
            "submission",
            &sources.submission,
            &job.submission.snapshot.sha256,
        ),
    ] {
        if reported != expected {
            return Ok(Outcome::couldnt_finish(
                runner_reasons::TAMPERED,
                format!(
                    "prepare reports the {name} as sha256 {reported}, but its locator says {expected}."
                ),
            ));
        }
    }

    let Some(remaining) = time_limit
        .checked_sub(prepare_started.elapsed())
        .filter(|d| !d.is_zero())
    else {
        return Ok(Outcome::couldnt_finish(
            runner_reasons::TIMEOUT,
            "prepare used up the time limit.",
        ));
    };
    let checked = machine.run_step(Step::Check, image, remaining).await?;
    if let Some(problem) = limit_or_crash(&checked, Step::Check) {
        return Ok(problem);
    }
    let outcome = parse_verdict(machine.read_file(OutFile::Verdict).await?);
    Ok(check_hashes(outcome, &sources))
}

/// The verdict's own hashes of the challenge and submission, where it reports them,
/// must be what `prepare` reported; otherwise check judged something else.
fn check_hashes(outcome: Outcome, sources: &SourcesFile) -> Outcome {
    for (name, prepared) in [
        ("challenge", &sources.challenge),
        ("submission", &sources.submission),
    ] {
        if let Some(reported) = outcome.hashes.get(name)
            && reported != prepared.as_str()
        {
            return Outcome::couldnt_finish(
                runner_reasons::TAMPERED,
                format!("check reports the {name} as {reported}, but prepare reported {prepared}."),
            );
        }
    }
    outcome
}

/// Limits first, then crashes. None when the step ended normally.
fn limit_or_crash(step: &StepResult, name: Step) -> Option<Outcome> {
    let name = name.as_str();
    if step.timed_out {
        return Some(Outcome::couldnt_finish(
            runner_reasons::TIMEOUT,
            format!("{name} exceeded the time limit."),
        ));
    }
    if step.out_of_memory {
        return Some(Outcome::couldnt_finish(
            runner_reasons::OUT_OF_MEMORY,
            format!("{name} exceeded the memory limit."),
        ));
    }
    match step.exit_code {
        Some(0) => None,
        Some(code) => Some(Outcome::couldnt_finish(
            runner_reasons::VERIFIER_ERROR,
            format!("{name} exited with code {code}."),
        )),
        None => Some(Outcome::couldnt_finish(
            runner_reasons::VERIFIER_ERROR,
            format!("{name} was killed by a signal."),
        )),
    }
}

/// A missing or invalid verdict file is the verifier's error, never a rejection (F-003-AC12).
fn parse_verdict(raw: Option<String>) -> Outcome {
    let Some(raw) = raw else {
        return Outcome::couldnt_finish(
            runner_reasons::VERIFIER_ERROR,
            "check wrote no /out/verdict.json.",
        );
    };
    match VerdictFile::parse(&raw) {
        Ok(v) => v.into(),
        Err(e) => Outcome::couldnt_finish(
            runner_reasons::VERIFIER_ERROR,
            format!("/out/verdict.json breaks the contract: {e}."),
        ),
    }
}
