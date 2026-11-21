//! The docker run arguments every Docker-based adapter uses.

use proofexchange_runner::contract::machine;
use proofexchange_runner::docker_commands::{DockerRunOptions, StepDirs, docker_run_args};
use proofexchange_runner::machines::Step;

fn args(step: Step) -> Vec<String> {
    let dirs = StepDirs {
        in_dir: "/in",
        work_dir: "/work",
        out_dir: "/out",
    };
    docker_run_args(step, "img@sha256:0", &dirs, &DockerRunOptions::default())
}

fn value_after(args: &[String], flag: &str) -> Option<String> {
    args.iter()
        .position(|a| a == flag)
        .and_then(|i| args.get(i + 1))
        .cloned()
}

/// Pen-test M1: a process limit on both steps, so a fork bomb can't exhaust the machine.
#[test]
fn f003_both_steps_have_a_process_limit() {
    for step in [Step::Prepare, Step::Check] {
        assert_eq!(
            value_after(&args(step), "--pids-limit"),
            Some(machine::PIDS_LIMIT.to_string()),
            "{step:?}"
        );
    }
}

#[test]
fn f003_both_steps_have_the_memory_limit_without_swap() {
    for step in [Step::Prepare, Step::Check] {
        let a = args(step);
        assert_eq!(
            value_after(&a, "--memory"),
            Some(format!("{}g", machine::MEMORY_GB))
        );
        assert_eq!(
            value_after(&a, "--memory-swap"),
            value_after(&a, "--memory")
        );
    }
}

#[test]
fn f003_only_check_runs_without_network_and_reads_work_read_only() {
    let check = args(Step::Check);
    assert_eq!(value_after(&check, "--network"), Some("none".into()));
    assert!(check.contains(&"/work:/work:ro".to_owned()));
    assert!(!args(Step::Prepare).contains(&"--network".to_owned()));
}
