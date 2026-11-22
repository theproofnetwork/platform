//! The one capped process runner both Docker and SSH use (code review R2).

use std::time::Duration;

use proofexchange_runner::process::run_capped;
use tokio::process::Command;

fn sh(script: &str) -> Command {
    let mut cmd = Command::new("sh");
    cmd.args(["-c", script]);
    cmd
}

/// Pen-test Opus L2: a chatty command can't fill the runner's memory, and it isn't
/// blocked by a full pipe either (the rest is drained).
#[tokio::test]
async fn f003_command_output_is_capped_per_stream_and_drained() {
    let result = run_capped(
        &mut sh("head -c 100000 /dev/zero | tr '\\0' o; head -c 100000 /dev/zero | tr '\\0' e >&2; exit 3"),
        None,
        Some(Duration::from_secs(30)),
        1000,
    )
    .await
    .unwrap();
    assert_eq!(result.exit_code, Some(3));
    assert_eq!(result.output, "o".repeat(1000) + &"e".repeat(1000));
    assert!(!result.timed_out);
}

#[tokio::test]
async fn f003_a_command_past_its_time_is_killed_and_reported() {
    let started = std::time::Instant::now();
    let result = run_capped(
        &mut sh("sleep 30"),
        None,
        Some(Duration::from_millis(200)),
        1000,
    )
    .await
    .unwrap();
    assert!(result.timed_out && result.exit_code.is_none());
    assert!(started.elapsed() < Duration::from_secs(10));
}

#[tokio::test]
async fn f003_stdin_reaches_the_command_and_is_closed() {
    let result = run_capped(&mut sh("cat"), Some(b"the job"), None, 1000)
        .await
        .unwrap();
    assert_eq!(
        (result.exit_code, result.output.as_str()),
        (Some(0), "the job")
    );
}

#[tokio::test]
async fn f003_a_program_that_doesnt_exist_is_an_error() {
    let mut missing = Command::new("/nonexistent/proofexchange-runner-test");
    assert!(run_capped(&mut missing, None, None, 10).await.is_err());
}
