//! Machines on AWS EC2 (isolation `Vm`): one fresh instance per run, with its
//! own security group as the firewall, destroyed afterwards.
//!
//! The firewall goes through three phases:
//! 1. Boot: outgoing traffic allowed, so cloud-init can install Docker and the
//!    verifier image can be pulled. No submission code runs yet.
//! 2. `prepare`: HTTPS to the configured git-host ranges only.
//! 3. `check`: no outgoing traffic at all (and the container has no network).
//!
//! AWS and SSH sit behind the `Ec2Api` and `RemoteShell` traits, so all of this
//! is tested without an account (tests/aws.rs).

use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;

use crate::contract::{PinnedImage, machine};
use crate::docker_commands::{DockerRunOptions, StepDirs, docker_run_args};
use crate::machines::{
    InfrastructureError, Isolation, Machine, MachineProvider, Step, StepOutput, StepResult,
};

use super::ssh::{RemoteShell, SshTarget, shell_join, shell_quote};

/// The tag every runner instance and security group carries; its value is the machine id.
pub const TAG: &str = "proofexchange-runner";

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Egress {
    All,
    /// HTTPS (port 443) to these CIDR ranges only.
    HttpsTo(Vec<String>),
    Nothing,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InstanceSpec {
    pub machine_id: String,
    pub image_id: String,
    pub instance_type: String,
    pub subnet_id: String,
    pub security_group_id: String,
    pub root_device: String,
    pub disk_gb: u32,
    /// Base64-encoded cloud-init user data.
    pub user_data: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TaggedInstance {
    pub instance_id: String,
    pub machine_id: String,
    pub security_group_id: Option<String>,
}

/// The EC2 operations the adapter needs. Errors are messages; they become infrastructure errors.
pub trait Ec2Api: Send + Sync {
    fn create_security_group(
        &self,
        machine_id: &str,
        vpc_id: &str,
    ) -> impl Future<Output = Result<String, String>> + Send;
    fn allow_ssh_from(
        &self,
        group_id: &str,
        cidr: &str,
    ) -> impl Future<Output = Result<(), String>> + Send;
    /// Replaces all outgoing rules of the group.
    fn set_egress(
        &self,
        group_id: &str,
        egress: &Egress,
    ) -> impl Future<Output = Result<(), String>> + Send;
    fn delete_security_group(
        &self,
        group_id: &str,
    ) -> impl Future<Output = Result<(), String>> + Send;
    fn run_instance(
        &self,
        spec: &InstanceSpec,
    ) -> impl Future<Output = Result<String, String>> + Send;
    /// Waits until the instance runs; returns its public IP address.
    fn wait_running(
        &self,
        instance_id: &str,
    ) -> impl Future<Output = Result<String, String>> + Send;
    fn terminate(&self, instance_id: &str) -> impl Future<Output = Result<(), String>> + Send;
    fn wait_terminated(&self, instance_id: &str)
    -> impl Future<Output = Result<(), String>> + Send;
    /// Instances carrying the runner tag that aren't terminated yet.
    fn list_tagged(&self) -> impl Future<Output = Result<Vec<TaggedInstance>, String>> + Send;
}

#[derive(Clone, Debug)]
pub struct AwsConfig {
    /// An Ubuntu 24.04 AMI (Docker is installed at boot by cloud-init).
    pub image_id: String,
    pub vpc_id: String,
    pub subnet_id: String,
    pub instance_type: String,
    pub root_device: String,
    pub ssh_user: String,
    /// Where the runner connects from; the only allowed incoming traffic.
    pub ssh_ingress_cidr: String,
    /// The git hosts' (and nothing else's) ranges, for `prepare`.
    pub prepare_egress_cidrs: Vec<String>,
    /// Instance plus disk, per hour.
    pub cents_per_hour: u64,
    pub boot_timeout: Duration,
}

impl AwsConfig {
    pub fn new(
        image_id: String,
        vpc_id: String,
        subnet_id: String,
        ssh_ingress_cidr: String,
        prepare_egress_cidrs: Vec<String>,
    ) -> Self {
        Self {
            image_id,
            vpc_id,
            subnet_id,
            instance_type: "m7i.xlarge".into(),
            root_device: "/dev/sda1".into(),
            ssh_user: "ubuntu".into(),
            ssh_ingress_cidr,
            prepare_egress_cidrs,
            // m7i.xlarge (~$0.20/h) plus 150 GB gp3 (~$0.02/h), rounded up.
            cents_per_hour: 23,
            boot_timeout: Duration::from_secs(600),
        }
    }
}

struct Live {
    instance_id: String,
    group_id: String,
}

pub struct AwsProvider<E: Ec2Api, S: RemoteShell> {
    ec2: Arc<E>,
    shell: Arc<S>,
    config: AwsConfig,
    keys: Arc<tempfile::TempDir>,
    live: Arc<Mutex<HashMap<String, Live>>>,
}

impl<E: Ec2Api, S: RemoteShell> Clone for AwsProvider<E, S> {
    fn clone(&self) -> Self {
        Self {
            ec2: Arc::clone(&self.ec2),
            shell: Arc::clone(&self.shell),
            config: self.config.clone(),
            keys: Arc::clone(&self.keys),
            live: Arc::clone(&self.live),
        }
    }
}

impl<E: Ec2Api, S: RemoteShell> AwsProvider<E, S> {
    pub fn new(ec2: E, shell: S, config: AwsConfig) -> std::io::Result<Self> {
        Ok(Self {
            ec2: Arc::new(ec2),
            shell: Arc::new(shell),
            config,
            keys: Arc::new(tempfile::tempdir()?),
            live: Arc::default(),
        })
    }

    fn user_data(&self, public_key: &str) -> String {
        let user = &self.config.ssh_user;
        let cloud_config = format!(
            "#cloud-config\nssh_authorized_keys:\n  - {public_key}\npackages:\n  - docker.io\nruncmd:\n  - systemctl enable --now docker\n  - usermod -aG docker {user}\n"
        );
        base64::engine::general_purpose::STANDARD.encode(cloud_config)
    }

    /// Cleans up everything `create` made so far, then reports the failure.
    async fn abandon(
        &self,
        machine_id: &str,
        instance_id: Option<&str>,
        group_id: Option<&str>,
        error: String,
    ) -> InfrastructureError {
        if let Some(id) = instance_id {
            let _ = self.ec2.terminate(id).await;
            let _ = self.ec2.wait_terminated(id).await;
        }
        if let Some(g) = group_id {
            let _ = self.ec2.delete_security_group(g).await;
        }
        self.live.lock().unwrap().remove(machine_id);
        InfrastructureError(error)
    }
}

impl<E: Ec2Api + 'static, S: RemoteShell + 'static> MachineProvider for AwsProvider<E, S> {
    type Machine = AwsMachine<E, S>;

    fn name(&self) -> &str {
        "aws-ec2"
    }

    fn isolation(&self) -> Isolation {
        Isolation::Vm
    }

    async fn create(&self) -> Result<Self::Machine, InfrastructureError> {
        let machine_id = format!("pxr-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
        let (key_path, public_key) = self
            .shell
            .new_key(&self.keys.path().join(&machine_id))
            .await
            .map_err(InfrastructureError)?;

        let group_id = self
            .ec2
            .create_security_group(&machine_id, &self.config.vpc_id)
            .await
            .map_err(InfrastructureError)?;
        let firewall = async {
            self.ec2
                .allow_ssh_from(&group_id, &self.config.ssh_ingress_cidr)
                .await?;
            self.ec2.set_egress(&group_id, &Egress::All).await
        };
        if let Err(e) = firewall.await {
            return Err(self.abandon(&machine_id, None, Some(&group_id), e).await);
        }

        let spec = InstanceSpec {
            machine_id: machine_id.clone(),
            image_id: self.config.image_id.clone(),
            instance_type: self.config.instance_type.clone(),
            subnet_id: self.config.subnet_id.clone(),
            security_group_id: group_id.clone(),
            root_device: self.config.root_device.clone(),
            disk_gb: machine::DISK_GB,
            user_data: self.user_data(&public_key),
        };
        let instance_id = match self.ec2.run_instance(&spec).await {
            Ok(id) => id,
            Err(e) => return Err(self.abandon(&machine_id, None, Some(&group_id), e).await),
        };
        self.live.lock().unwrap().insert(
            machine_id.clone(),
            Live {
                instance_id: instance_id.clone(),
                group_id: group_id.clone(),
            },
        );

        let host = match self.ec2.wait_running(&instance_id).await {
            Ok(ip) => ip,
            Err(e) => {
                return Err(self
                    .abandon(&machine_id, Some(&instance_id), Some(&group_id), e)
                    .await);
            }
        };
        let target = SshTarget {
            host,
            user: self.config.ssh_user.clone(),
            key_path,
        };

        // Wait until SSH answers and cloud-init has installed Docker.
        let deadline = tokio::time::Instant::now() + self.config.boot_timeout;
        loop {
            let ready = self
                .shell
                .run(
                    &target,
                    "cloud-init status --wait >/dev/null 2>&1; docker info >/dev/null",
                    None,
                    Some(Duration::from_secs(120)),
                )
                .await;
            if matches!(
                ready,
                Ok(ShellOk {
                    exit_code: Some(0),
                    ..
                })
            ) {
                break;
            }
            if tokio::time::Instant::now() >= deadline {
                let why = format!(
                    "machine {machine_id} wasn't ready within {:?}",
                    self.config.boot_timeout
                );
                return Err(self
                    .abandon(&machine_id, Some(&instance_id), Some(&group_id), why)
                    .await);
            }
            tokio::time::sleep(Duration::from_secs(5)).await;
        }

        // Security groups don't filter link-local traffic, so the metadata service
        // (169.254.169.254) is reachable regardless of the firewall phases. Block the
        // whole link-local range for containers (pen-test M3). Combined with IMDSv2 and
        // a hop limit of 1, nothing a verifier runs can reach the metadata service.
        let block = self
            .shell
            .run(
                &target,
                BLOCK_LINK_LOCAL,
                None,
                Some(Duration::from_secs(60)),
            )
            .await;
        if !matches!(
            block,
            Ok(ShellOk {
                exit_code: Some(0),
                ..
            })
        ) {
            let why = format!("could not block link-local addresses on {machine_id}: {block:?}");
            return Err(self
                .abandon(&machine_id, Some(&instance_id), Some(&group_id), why)
                .await);
        }

        Ok(AwsMachine {
            id: machine_id,
            target,
            group_id,
            ec2: Arc::clone(&self.ec2),
            shell: Arc::clone(&self.shell),
            prepare_egress: self.config.prepare_egress_cidrs.clone(),
            runner_logs: BTreeMap::new(),
        })
    }

    async fn destroy(&self, machine_id: &str) -> Result<(), InfrastructureError> {
        let known = self
            .live
            .lock()
            .unwrap()
            .get(machine_id)
            .map(|l| (l.instance_id.clone(), Some(l.group_id.clone())));
        let (instance_id, group_id) = match known {
            Some(k) => k,
            None => {
                // Not ours from this process (e.g. left over from a crash): find it by tag.
                let tagged = self.ec2.list_tagged().await.map_err(InfrastructureError)?;
                match tagged.into_iter().find(|t| t.machine_id == machine_id) {
                    Some(t) => (t.instance_id, t.security_group_id),
                    None => return Ok(()),
                }
            }
        };
        self.ec2
            .terminate(&instance_id)
            .await
            .map_err(InfrastructureError)?;
        self.ec2
            .wait_terminated(&instance_id)
            .await
            .map_err(InfrastructureError)?;
        if let Some(group) = group_id {
            self.ec2
                .delete_security_group(&group)
                .await
                .map_err(InfrastructureError)?;
        }
        self.live.lock().unwrap().remove(machine_id);
        let _ = tokio::fs::remove_dir_all(self.keys.path().join(machine_id)).await;
        Ok(())
    }

    async fn list_machines(&self) -> Result<Vec<String>, InfrastructureError> {
        let mut ids: Vec<String> = self
            .ec2
            .list_tagged()
            .await
            .map_err(InfrastructureError)?
            .into_iter()
            .map(|t| t.machine_id)
            .collect();
        ids.sort();
        Ok(ids)
    }

    /// The whole machine life: boot (up to `boot_timeout`), the steps (`time_limit`)
    /// and teardown, so a run's real cost can never exceed it (pen-test L1).
    fn max_cost_cents(&self, time_limit: Duration) -> u64 {
        self.cost_cents(time_limit + self.config.boot_timeout + TEARDOWN_ALLOWANCE)
    }

    /// Billed per second, with a one-minute minimum.
    fn cost_cents(&self, duration: Duration) -> u64 {
        let billed = duration.max(Duration::from_secs(60));
        (u128::from(self.config.cents_per_hour) * billed.as_millis()).div_ceil(3_600_000) as u64
    }
}

type ShellOk = super::ssh::ShellResult;

pub struct AwsMachine<E: Ec2Api, S: RemoteShell> {
    id: String,
    target: SshTarget,
    group_id: String,
    ec2: Arc<E>,
    shell: Arc<S>,
    prepare_egress: Vec<String>,
    runner_logs: BTreeMap<String, String>,
}

/// Drops container traffic to link-local addresses (metadata service). Docker's
/// DOCKER-USER chain is evaluated before its own rules for container traffic.
pub const BLOCK_LINK_LOCAL: &str = "sudo iptables -I DOCKER-USER -d 169.254.0.0/16 -j DROP";

/// Upper bound for reading results, terminating the instance and deleting its group.
const TEARDOWN_ALLOWANCE: Duration = Duration::from_secs(20 * 60);

/// Where a run's files live on the machine.
const BASE: &str = "pxr";

impl<E: Ec2Api, S: RemoteShell> AwsMachine<E, S> {
    fn dir(&self, sub: &str) -> String {
        format!("/home/{}/{BASE}/{sub}", self.target.user)
    }

    async fn sh(
        &self,
        command: &str,
        stdin: Option<&str>,
        timeout: Option<Duration>,
    ) -> Result<ShellOk, InfrastructureError> {
        self.shell
            .run(&self.target, command, stdin, timeout)
            .await
            .map_err(InfrastructureError)
    }

    async fn read(&self, path: &str) -> Result<Option<String>, InfrastructureError> {
        let r = self
            .sh(
                &format!("head -c 1000000 {}", shell_quote(path)),
                None,
                None,
            )
            .await?;
        Ok((r.exit_code == Some(0)).then_some(r.output))
    }
}

impl<E: Ec2Api, S: RemoteShell> Machine for AwsMachine<E, S> {
    fn id(&self) -> &str {
        &self.id
    }

    async fn run_step(
        &mut self,
        step: Step,
        image: &PinnedImage,
        job_json: &str,
        timeout: Duration,
    ) -> Result<StepResult, InfrastructureError> {
        let image = image.as_str();
        if step == Step::Prepare {
            let mkdir = format!(
                "mkdir -p {0}/in {0}/work {0}/out/logs && cat > {0}/in/job.json",
                shell_quote(&self.dir(""))
            );
            self.sh(&mkdir, Some(job_json), None).await?;
            // Still in the boot phase: the verifier image may come from a registry.
            let pull = self
                .sh(
                    &format!("docker pull {}", shell_quote(image)),
                    None,
                    Some(Duration::from_secs(1800)),
                )
                .await?;
            if pull.exit_code != Some(0) {
                return Err(InfrastructureError(format!(
                    "could not pull the verifier image: {}",
                    pull.output.trim()
                )));
            }
            self.ec2
                .set_egress(
                    &self.group_id,
                    &Egress::HttpsTo(self.prepare_egress.clone()),
                )
                .await
                .map_err(InfrastructureError)?;
        } else {
            self.ec2
                .set_egress(&self.group_id, &Egress::Nothing)
                .await
                .map_err(InfrastructureError)?;
        }

        let name = format!("{}-{}", self.id, step.as_str());
        let (in_dir, work_dir, out_dir) = (self.dir("in"), self.dir("work"), self.dir("out"));
        let dirs = StepDirs {
            in_dir: &in_dir,
            work_dir: &work_dir,
            out_dir: &out_dir,
        };
        let args = docker_run_args(
            step,
            image,
            &dirs,
            &DockerRunOptions {
                container_name: Some(&name),
                // The VM is this run's own and destroyed afterwards (see JAIL_PERMISSIONS).
                jail_permissions: true,
                ..Default::default()
            },
        );
        let command = format!("docker {}", shell_join(&args));

        let result = self.sh(&command, None, Some(timeout)).await?;
        if result.timed_out {
            self.sh(
                &format!("docker kill {}", shell_quote(&name)),
                None,
                Some(Duration::from_secs(60)),
            )
            .await?;
        }
        self.runner_logs.insert(
            format!("runner/{}.log", step.as_str()),
            result.output.clone(),
        );
        let oom = self
            .sh(
                &format!(
                    "docker inspect --format '{{{{.State.OOMKilled}}}}' {}",
                    shell_quote(&name)
                ),
                None,
                Some(Duration::from_secs(60)),
            )
            .await?;
        self.sh(
            &format!("docker rm -f {}", shell_quote(&name)),
            None,
            Some(Duration::from_secs(60)),
        )
        .await?;
        Ok(StepResult {
            exit_code: result.exit_code,
            timed_out: result.timed_out,
            out_of_memory: oom.output.trim() == "true",
        })
    }

    async fn read_output(&mut self) -> Result<StepOutput, InfrastructureError> {
        let out = self.dir("out");
        let sources_json = self.read(&format!("{out}/sources.json")).await?;
        let verdict_json = self.read(&format!("{out}/verdict.json")).await?;
        let mut logs = self.runner_logs.clone();
        // Each log file as "name NUL content NUL", at most 1 MB each.
        let list = format!(
            "cd {} 2>/dev/null && find . -type f | head -n 100 | while read -r f; do printf '%s\\0' \"$f\"; head -c 1000000 \"$f\"; printf '\\0'; done",
            shell_quote(&format!("{out}/logs"))
        );
        let listed = self.sh(&list, None, Some(Duration::from_secs(120))).await?;
        let mut parts = listed.output.split('\0');
        while let (Some(name), Some(content)) = (parts.next(), parts.next()) {
            if !name.is_empty() {
                logs.insert(name.trim_start_matches("./").to_owned(), content.to_owned());
            }
        }
        Ok(StepOutput {
            sources_json,
            verdict_json,
            logs,
        })
    }
}
