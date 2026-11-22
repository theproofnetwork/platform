//! Running commands on a machine over SSH (the system's OpenSSH client).

use std::future::Future;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

use crate::machines::InfrastructureError;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SshTarget {
    pub host: String,
    pub user: String,
    pub key_path: PathBuf,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ShellResult {
    pub exit_code: Option<i32>,
    pub output: String,
    pub timed_out: bool,
}

/// Runs shell commands on a remote machine. Errors mean the connection failed
/// (our side), not that the command did.
pub trait RemoteShell: Send + Sync {
    fn run(
        &self,
        target: &SshTarget,
        command: &str,
        stdin: Option<&[u8]>,
        timeout: Option<Duration>,
    ) -> impl Future<Output = Result<ShellResult, InfrastructureError>> + Send;

    /// Creates a fresh key pair in `dir`; returns the private key path and the public key line.
    fn new_key(
        &self,
        dir: &Path,
    ) -> impl Future<Output = Result<(PathBuf, String), InfrastructureError>> + Send;
}

/// Quotes one argument for a POSIX shell.
pub fn shell_quote(arg: &str) -> String {
    if !arg.is_empty()
        && arg
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_./:=@".contains(c))
    {
        return arg.to_owned();
    }
    format!("'{}'", arg.replace('\'', r"'\''"))
}

/// Joins arguments into one shell command line, each quoted.
pub fn shell_join<S: AsRef<str>>(args: &[S]) -> String {
    args.iter()
        .map(|a| shell_quote(a.as_ref()))
        .collect::<Vec<_>>()
        .join(" ")
}

const MAX_OUTPUT: usize = 2_000_000;

/// The system `ssh` client. Machines are fresh and short-lived, so host keys
/// aren't pinned; the key pair is created per machine.
#[derive(Clone, Default)]
pub struct OpenSsh;

impl RemoteShell for OpenSsh {
    async fn run(
        &self,
        target: &SshTarget,
        command: &str,
        stdin: Option<&[u8]>,
        timeout: Option<Duration>,
    ) -> Result<ShellResult, InfrastructureError> {
        let mut child = Command::new("ssh")
            .arg("-i")
            .arg(&target.key_path)
            .args([
                "-o",
                "BatchMode=yes",
                "-o",
                "StrictHostKeyChecking=no",
                "-o",
                "UserKnownHostsFile=/dev/null",
                "-o",
                "LogLevel=ERROR",
                "-o",
                "ConnectTimeout=15",
                "-o",
                "ServerAliveInterval=30",
            ])
            .arg(format!("{}@{}", target.user, target.host))
            .arg(command)
            .stdin(if stdin.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| InfrastructureError(format!("could not start ssh: {e}")))?;
        if let (Some(input), Some(mut pipe)) = (stdin, child.stdin.take()) {
            pipe.write_all(input)
                .await
                .map_err(|e| InfrastructureError(format!("ssh stdin: {e}")))?;
        }
        let mut stdout = child.stdout.take().expect("piped");
        let mut stderr = child.stderr.take().expect("piped");
        let work = async {
            let (mut out, mut err) = (Vec::new(), Vec::new());
            // Keep at most MAX_OUTPUT of each stream, discard the rest, never stop draining.
            let _ = tokio::join!(
                async {
                    let _ = (&mut stdout)
                        .take(MAX_OUTPUT as u64)
                        .read_to_end(&mut out)
                        .await;
                    tokio::io::copy(&mut stdout, &mut tokio::io::sink()).await
                },
                async {
                    let _ = (&mut stderr)
                        .take(MAX_OUTPUT as u64)
                        .read_to_end(&mut err)
                        .await;
                    tokio::io::copy(&mut stderr, &mut tokio::io::sink()).await
                },
            );
            let status = child.wait().await;
            (out, err, status)
        };
        let (out, err, status) = match timeout {
            Some(limit) => match tokio::time::timeout(limit, work).await {
                Ok(done) => done,
                Err(_) => {
                    return Ok(ShellResult {
                        exit_code: None,
                        output: String::new(),
                        timed_out: true,
                    });
                }
            },
            None => work.await,
        };
        let status = status.map_err(|e| InfrastructureError(format!("ssh: {e}")))?;
        let mut output = String::from_utf8_lossy(&out).into_owned();
        output.push_str(&String::from_utf8_lossy(&err));
        output.truncate(output.floor_char_boundary(MAX_OUTPUT));
        // 255 is ssh's own failure (connection, authentication): our side, not the command's.
        if status.code() == Some(255) {
            return Err(InfrastructureError(format!(
                "ssh to {} failed: {}",
                target.host,
                output.trim()
            )));
        }
        Ok(ShellResult {
            exit_code: status.code(),
            output,
            timed_out: false,
        })
    }

    async fn new_key(&self, dir: &Path) -> Result<(PathBuf, String), InfrastructureError> {
        tokio::fs::create_dir_all(dir)
            .await
            .map_err(|e| InfrastructureError(e.to_string()))?;
        let key = dir.join("id_ed25519");
        let status = Command::new("ssh-keygen")
            .args([
                "-q",
                "-t",
                "ed25519",
                "-N",
                "",
                "-C",
                "proofexchange-runner",
                "-f",
            ])
            .arg(&key)
            .status()
            .await
            .map_err(|e| InfrastructureError(format!("could not run ssh-keygen: {e}")))?;
        if !status.success() {
            return Err(InfrastructureError("ssh-keygen failed".into()));
        }
        let public = tokio::fs::read_to_string(key.with_extension("pub"))
            .await
            .map_err(|e| InfrastructureError(e.to_string()))?;
        Ok((key, public.trim().to_owned()))
    }
}
