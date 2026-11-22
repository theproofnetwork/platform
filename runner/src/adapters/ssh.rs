//! Running commands on a machine over SSH (the system's OpenSSH client).

use std::future::Future;
use std::path::{Path, PathBuf};
use std::time::Duration;

use tokio::process::Command;

use crate::machines::InfrastructureError;
use crate::process::{CmdResult, run_capped};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SshTarget {
    pub host: String,
    pub user: String,
    pub key_path: PathBuf,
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
    ) -> impl Future<Output = Result<CmdResult, InfrastructureError>> + Send;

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

/// The most output kept from one command: enough for the logs of a step, which arrive
/// as base64 in one command's output (`output::remote_logs_script`).
const MAX_OUTPUT: usize = crate::output::REMOTE_LOGS_MAX_BYTES as usize;
const _: () = assert!(MAX_OUTPUT as u64 >= crate::output::REMOTE_LOGS_MAX_BYTES);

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
    ) -> Result<CmdResult, InfrastructureError> {
        let mut ssh = Command::new("ssh");
        ssh.arg("-i")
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
            .arg(command);
        let mut result = run_capped(&mut ssh, stdin, timeout, MAX_OUTPUT)
            .await
            .map_err(|e| InfrastructureError(format!("ssh: {e}")))?;
        result
            .output
            .truncate(result.output.floor_char_boundary(MAX_OUTPUT));
        // 255 is ssh's own failure (connection, authentication): our side, not the command's.
        if result.exit_code == Some(255) {
            return Err(InfrastructureError(format!(
                "ssh to {} failed: {}",
                target.host,
                result.output.trim()
            )));
        }
        Ok(result)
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
