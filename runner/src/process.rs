//! Running a local program (docker, ssh) without a shell: its output capped, so a
//! chatty container or machine can't fill the runner's memory, and a time limit.

use std::process::Stdio;
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

/// What a command did. Also what a remote shell command did (`RemoteShell`).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CmdResult {
    /// None when it was killed by a signal or timed out.
    pub exit_code: Option<i32>,
    /// stdout, then stderr (lossy UTF-8), each cut at the cap.
    pub output: String,
    pub timed_out: bool,
}

/// Runs `cmd`, feeding it `stdin` (or nothing), and collects its output: at most `cap`
/// bytes of each stream, the rest is read and discarded, so the pipes never stop
/// draining. After `timeout` the process is killed and the result says so. An error
/// means the program couldn't be started or waited for.
pub async fn run_capped(
    cmd: &mut Command,
    stdin: Option<&[u8]>,
    timeout: Option<Duration>,
    cap: usize,
) -> std::io::Result<CmdResult> {
    let mut child = cmd
        .stdin(if stdin.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    let pipe = child.stdin.take();
    let mut stdout = child.stdout.take().expect("piped");
    let mut stderr = child.stderr.take().expect("piped");
    let work = async {
        let feed = async {
            if let (Some(input), Some(mut pipe)) = (stdin, pipe) {
                pipe.write_all(input).await?;
                // Dropping the pipe closes it: the command sees the end of its input.
            }
            Ok::<_, std::io::Error>(())
        };
        let (fed, out, err) = tokio::join!(feed, drain(&mut stdout, cap), drain(&mut stderr, cap));
        fed?;
        let status = child.wait().await?;
        let mut output = out;
        output.extend(err);
        Ok(CmdResult {
            exit_code: status.code(),
            output: String::from_utf8_lossy(&output).into_owned(),
            timed_out: false,
        })
    };
    match timeout {
        None => work.await,
        // The child is killed when `work` is dropped (kill_on_drop).
        Some(limit) => Ok(tokio::time::timeout(limit, work)
            .await
            .unwrap_or_else(|_| {
                Ok(CmdResult {
                    timed_out: true,
                    ..CmdResult::default()
                })
            })?),
    }
}

/// At most `cap` bytes of `stream`; the rest is read and thrown away.
async fn drain(stream: &mut (impl AsyncRead + Unpin), cap: usize) -> Vec<u8> {
    let mut kept = Vec::new();
    let _ = (&mut *stream).take(cap as u64).read_to_end(&mut kept).await;
    let _ = tokio::io::copy(stream, &mut tokio::io::sink()).await;
    kept
}
