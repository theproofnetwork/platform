//! One run of a verifier on one fresh machine (F-003, "Running", and the
//! runner's own rules in "Verifier contract").

use std::collections::BTreeMap;
use std::time::Duration;

use tokio::time::Instant;

use crate::contract::{
    CHALLENGE_FILE, Job, SUBMISSION_BUNDLE, SourcesFile, Verdict, VerdictFile, machine,
    runner_reasons,
};
use crate::machines::{InfrastructureError, Machine, MachineProvider, Step, StepResult};
use crate::snapshots::SnapshotStore;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunResult {
    pub machine_id: String,
    pub verdict: Verdict,
    pub reason: String,
    pub message: String,
    pub hashes: BTreeMap<String, String>,
    pub versions: BTreeMap<String, String>,
    pub logs: BTreeMap<String, String>,
    pub duration: Duration,
    pub cost_cents: u64,
    /// Set when the machine couldn't be destroyed; the sweeper removes it later.
    pub destroy_error: Option<String>,
}

#[derive(Clone, Debug)]
pub struct RunOptions {
    pub time_limit: Duration,
}

impl Default for RunOptions {
    fn default() -> Self {
        Self {
            time_limit: machine::TIME_LIMIT,
        }
    }
}

/// What a run ended with, before machine id, logs and cost are attached.
struct Outcome {
    verdict: Verdict,
    reason: String,
    message: String,
    hashes: BTreeMap<String, String>,
    versions: BTreeMap<String, String>,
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

/// Runs `prepare`, the tamper check, then `check`, and turns what happened into a result.
///
/// The machine is destroyed afterwards, whatever happened (F-003-AC11). Failures on
/// our side come back as `InfrastructureError`; everything the verifier itself does,
/// including crashing, ends in a result.
pub async fn run_once<P: MachineProvider>(
    job: &Job,
    provider: &P,
    snapshots: &SnapshotStore,
    options: &RunOptions,
) -> Result<RunResult, InfrastructureError> {
    // The submission's snapshot first: a missing one fails the run before a machine
    // costs anything. The challenge file comes with the job.
    let inputs = [
        (
            CHALLENGE_FILE,
            job.challenge.file.content.clone().into_bytes(),
        ),
        (
            SUBMISSION_BUNDLE,
            snapshots.get(&job.submission.snapshot.sha256).await?,
        ),
    ];
    let started = Instant::now();
    let mut machine = provider.create().await?;
    let machine_id = machine.id().to_owned();

    // One deadline for both steps, from when `prepare` starts. Booting and destroying
    // the machine are bounded by the provider and counted in its `max_cost_cents`
    // (pen-test Opus M2).
    let steps = async {
        for (name, content) in &inputs {
            machine.put_input(name, content).await?;
        }
        run_steps(job, &mut machine, options, Instant::now()).await
    }
    .await;
    let logs = match &steps {
        Ok(_) => machine
            .read_output()
            .await
            .map(|o| o.logs)
            .unwrap_or_default(),
        Err(_) => BTreeMap::new(),
    };
    let destroy_error = provider.destroy(&machine_id).await.err().map(|e| e.0);

    let outcome = steps?;
    let duration = started.elapsed();
    Ok(RunResult {
        machine_id,
        verdict: outcome.verdict,
        reason: outcome.reason,
        message: outcome.message,
        hashes: outcome.hashes,
        versions: outcome.versions,
        logs,
        duration,
        // Never above the announced maximum: that already covers boot, pull and
        // teardown, and a slow teardown *wait* bills nothing past termination.
        cost_cents: provider
            .cost_cents(duration)
            .min(provider.max_cost_cents(options.time_limit)),
        destroy_error,
    })
}

async fn run_steps<M: Machine>(
    job: &Job,
    machine: &mut M,
    options: &RunOptions,
    prepare_started: Instant,
) -> Result<Outcome, InfrastructureError> {
    let image = &job.verifier.image;
    let job_json = job.job_file_json();

    let prepared = machine
        .run_step(Step::Prepare, image, &job_json, options.time_limit)
        .await?;
    if let Some(problem) = limit_or_crash(&prepared, Step::Prepare) {
        return Ok(problem);
    }

    // Tamper check: what prepare fetched must match the locators' hashes, or check doesn't run.
    let sources = machine.read_output().await?.sources_json;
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
    for (name, fetched, expected) in [
        ("challenge", &sources.challenge, &job.challenge.file.sha256),
        (
            "submission",
            &sources.submission,
            &job.submission.snapshot.sha256,
        ),
    ] {
        if fetched != expected {
            return Ok(Outcome::couldnt_finish(
                runner_reasons::TAMPERED,
                format!(
                    "The fetched {name} has sha256 {fetched}, but its locator says {expected}."
                ),
            ));
        }
    }

    let Some(remaining) = options
        .time_limit
        .checked_sub(prepare_started.elapsed())
        .filter(|d| !d.is_zero())
    else {
        return Ok(Outcome::couldnt_finish(
            runner_reasons::TIMEOUT,
            "prepare used up the time limit.",
        ));
    };
    let checked = machine
        .run_step(Step::Check, image, &job_json, remaining)
        .await?;
    if let Some(problem) = limit_or_crash(&checked, Step::Check) {
        return Ok(problem);
    }
    let outcome = parse_verdict(machine.read_output().await?.verdict_json);
    Ok(check_hashes(outcome, &sources))
}

/// The verdict's own hashes of the challenge and submission, where it reports them,
/// must be what `prepare` fetched; otherwise check judged something else.
fn check_hashes(outcome: Outcome, sources: &SourcesFile) -> Outcome {
    for (name, fetched) in [
        ("challenge", &sources.challenge),
        ("submission", &sources.submission),
    ] {
        if let Some(reported) = outcome.hashes.get(name)
            && reported != fetched.as_str()
        {
            return Outcome::couldnt_finish(
                runner_reasons::TAMPERED,
                format!("check reports the {name} as {reported}, but prepare fetched {fetched}."),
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
        Ok(v) => Outcome {
            verdict: v.verdict,
            reason: v.reason.into(),
            message: v.message,
            hashes: v.hashes,
            versions: v.versions,
        },
        Err(e) => Outcome::couldnt_finish(
            runner_reasons::VERIFIER_ERROR,
            format!("/out/verdict.json breaks the contract: {e}."),
        ),
    }
}
