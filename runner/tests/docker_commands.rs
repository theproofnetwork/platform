//! The docker run arguments every Docker-based adapter uses.

mod common;

use proofexchange_runner::contract::machine;
use proofexchange_runner::docker_commands::{
    DockerRunOptions, JAIL_PERMISSIONS, StepDirs, docker_run_args, rerun_script,
};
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
fn f003_both_steps_run_without_network_and_check_reads_work_read_only() {
    for step in [Step::Prepare, Step::Check] {
        assert_eq!(
            value_after(&args(step), "--network"),
            Some("none".into()),
            "{step:?}"
        );
    }
    assert!(args(Step::Check).contains(&"/work:/work:ro".to_owned()));
    assert!(args(Step::Prepare).contains(&"/work:/work".to_owned()));
}

/// The jail permissions are only added when asked for (AWS, re-run script), never by default.
#[test]
fn f003_jail_permissions_only_when_asked_for() {
    for step in [Step::Prepare, Step::Check] {
        assert!(!args(step).contains(&"SYS_ADMIN".to_owned()), "{step:?}");
        let dirs = StepDirs {
            in_dir: "/in",
            work_dir: "/work",
            out_dir: "/out",
        };
        let options = DockerRunOptions {
            jail_permissions: true,
            ..Default::default()
        };
        let granted = docker_run_args(step, "img@sha256:0", &dirs, &options);
        let joined = granted.join(" ");
        assert!(joined.contains(&JAIL_PERMISSIONS.join(" ")), "{joined}");
        // Never more than that: no --privileged, and check keeps having no network.
        assert!(!granted.contains(&"--privileged".to_owned()));
        if step == Step::Check {
            assert_eq!(value_after(&granted, "--network"), Some("none".into()));
        }
    }
}

#[test]
fn f003_the_rerun_script_grants_the_jail_permissions() {
    let script = rerun_script(&common::job("Pass", &common::pinned()));
    assert_eq!(script.matches("--cap-add SYS_ADMIN").count(), 2, "{script}");
}

/// Smaller limits exist only for smoke tests on smaller machines; the default is the fixed machine.
#[test]
fn f003_smaller_limits_only_when_set() {
    assert_eq!(
        value_after(&args(Step::Check), "--cpus"),
        Some(machine::VCPUS.to_string())
    );
    let dirs = StepDirs {
        in_dir: "/in",
        work_dir: "/work",
        out_dir: "/out",
    };
    let options = DockerRunOptions {
        vcpus: Some(2),
        memory_gb: Some(7),
        ..Default::default()
    };
    let small = docker_run_args(Step::Check, "img@sha256:0", &dirs, &options);
    assert_eq!(value_after(&small, "--cpus"), Some("2".into()));
    assert_eq!(value_after(&small, "--memory"), Some("7g".into()));
}
