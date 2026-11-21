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
use crate::docker_commands::{
    ContainerState, DockerRunOptions, INSPECT_FORMAT, StepDirs, docker_run_args,
};
use crate::machines::{
    InfrastructureError, Isolation, Machine, MachineProvider, MachineSize, Step, StepOutput,
    StepResult,
};
use crate::output::{self, MAX_FILE_BYTES, READ_TIMEOUT};

use super::ssh::{RemoteShell, SshTarget, shell_join, shell_quote};

/// The tag every runner instance and security group carries; its value is the machine id.
pub const TAG: &str = "proofexchange-runner";

/// AWS's default quotas: outgoing rules per security group, and groups per instance.
/// Each git range is one rule, and GitHub alone has about 100, so the `prepare` ranges
/// are spread over extra groups that only have rules while `prepare` runs.
pub const RULES_PER_GROUP: usize = 60;
pub const GROUPS_PER_INSTANCE: usize = 5;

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
    /// The machine's own groups: the first for SSH and boot, the others for `prepare`.
    pub security_group_ids: Vec<String>,
    pub root_device: String,
    pub disk_gb: u32,
    /// Base64-encoded cloud-init user data.
    pub user_data: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TaggedInstance {
    pub instance_id: String,
    pub machine_id: String,
    pub security_group_ids: Vec<String>,
}

/// A security group carrying the runner tag.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TaggedGroup {
    pub group_id: String,
    pub machine_id: String,
}

/// The EC2 operations the adapter needs. Errors are messages; they become infrastructure errors.
pub trait Ec2Api: Send + Sync {
    /// `name` must be unique in the VPC; the group is tagged with `machine_id`.
    fn create_security_group(
        &self,
        machine_id: &str,
        name: &str,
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
    /// Security groups carrying the runner tag. They outlive an instance that
    /// terminated itself (its own deadline) while the runner was gone.
    fn list_tagged_groups(&self) -> impl Future<Output = Result<Vec<TaggedGroup>, String>> + Send;
}

#[derive(Clone, Debug)]
pub struct AwsConfig {
    /// An Ubuntu 24.04 AMI (Docker is installed at boot by cloud-init).
    pub image_id: String,
    pub vpc_id: String,
    pub subnet_id: String,
    pub root_device: String,
    pub ssh_user: String,
    /// Where the runner connects from; the only allowed incoming traffic.
    pub ssh_ingress_cidr: String,
    /// The git hosts' (and nothing else's) ranges, for `prepare`.
    pub prepare_egress_cidrs: Vec<String>,
    pub boot_timeout: Duration,
    /// The EC2 type and the machine it gives each run.
    pub instance: AwsInstance,
}

/// An EC2 instance type, the machine a run gets on it, and what it costs. Adding a
/// size is adding a constant here.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AwsInstance {
    pub instance_type: &'static str,
    /// What the verifier's containers get (memory a little below the instance's,
    /// for the OS and Docker), and the run's own disk.
    pub size: MachineSize,
    /// Instance plus disk, per hour, rounded up.
    pub cents_per_hour: u64,
}

impl AwsInstance {
    /// F-003's fixed machine: 4 vCPUs, 16 GB, 150 GB disk. m7i.xlarge (~$0.20/h)
    /// plus 150 GB gp3 (~$0.02/h).
    pub const STANDARD: Self = Self {
        instance_type: "m7i.xlarge",
        size: MachineSize::SPEC,
        cents_per_hour: 23,
    };
    /// The largest type AWS's free plan allows: 2 vCPUs, 8 GB (7 for the verifier),
    /// 30 GB disk. m7i-flex.large (~$0.10/h) plus 30 GB gp3. Enough for proofs that
    /// don't need much memory; used until the account has a paid plan.
    pub const FREE_PLAN: Self = Self {
        instance_type: "m7i-flex.large",
        size: MachineSize {
            vcpus: 2,
            memory_gb: 7,
            disk_gb: 30,
        },
        cents_per_hour: 11,
    };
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
            root_device: "/dev/sda1".into(),
            ssh_user: "ubuntu".into(),
            ssh_ingress_cidr,
            prepare_egress_cidrs,
            boot_timeout: Duration::from_secs(600),
            instance: AwsInstance::STANDARD,
        }
    }
}

struct Live {
    instance_id: String,
    groups: Vec<String>,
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
        let groups = 1 + prepare_chunks(&config.prepare_egress_cidrs).len();
        if groups > GROUPS_PER_INSTANCE {
            return Err(std::io::Error::other(format!(
                "{} prepare ranges need {groups} security groups; AWS allows {GROUPS_PER_INSTANCE} per instance",
                config.prepare_egress_cidrs.len()
            )));
        }
        Ok(Self {
            ec2: Arc::new(ec2),
            shell: Arc::new(shell),
            config,
            keys: Arc::new(tempfile::tempdir()?),
            live: Arc::default(),
        })
    }

    /// The longest a machine may live: boot, the longest run, teardown.
    pub fn max_machine_life(&self) -> Duration {
        self.config.boot_timeout + PULL_TIMEOUT + machine::TIME_LIMIT + TEARDOWN_ALLOWANCE
    }

    fn user_data(&self, public_key: &str) -> String {
        let user = &self.config.ssh_user;
        // The machine's own deadline: it powers off, and so terminates, by itself even
        // if the runner died and nobody destroys it (pen-test Opus H3).
        let minutes = self.max_machine_life().as_secs().div_ceil(60);
        let cloud_config = format!(
            "#cloud-config\nbootcmd:\n  - [shutdown, -P, \"+{minutes}\"]\nssh_authorized_keys:\n  - {public_key}\npackages:\n  - docker.io\nruncmd:\n  - systemctl enable --now docker\n  - usermod -aG docker {user}\n"
        );
        base64::engine::general_purpose::STANDARD.encode(cloud_config)
    }

    /// Cleans up everything `create` made so far, then reports the failure.
    async fn abandon(
        &self,
        machine_id: &str,
        instance_id: Option<&str>,
        groups: &[String],
        error: String,
    ) -> InfrastructureError {
        if let Some(id) = instance_id {
            let _ = self.ec2.terminate(id).await;
            let _ = self.ec2.wait_terminated(id).await;
        }
        for g in groups {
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

    fn machine_size(&self) -> MachineSize {
        self.config.instance.size
    }

    async fn create(&self) -> Result<Self::Machine, InfrastructureError> {
        let machine_id = format!("pxr-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
        let (key_path, public_key) = self
            .shell
            .new_key(&self.keys.path().join(&machine_id))
            .await
            .map_err(InfrastructureError)?;

        // The main group: SSH in, everything out while booting. The prepare groups
        // start without rules and only get them while `prepare` runs.
        let mut groups = Vec::new();
        let chunks = prepare_chunks(&self.config.prepare_egress_cidrs).len();
        let firewall = async {
            for i in 0..=chunks {
                let name = match i {
                    0 => format!("{machine_id}-main"),
                    i => format!("{machine_id}-git-{i}"),
                };
                let group = self
                    .ec2
                    .create_security_group(&machine_id, &name, &self.config.vpc_id)
                    .await?;
                groups.push(group.clone());
                if i == 0 {
                    self.ec2
                        .allow_ssh_from(&group, &self.config.ssh_ingress_cidr)
                        .await?;
                    self.ec2.set_egress(&group, &Egress::All).await?;
                } else {
                    self.ec2.set_egress(&group, &Egress::Nothing).await?;
                }
            }
            Ok::<_, String>(())
        };
        if let Err(e) = firewall.await {
            return Err(self.abandon(&machine_id, None, &groups, e).await);
        }

        let spec = InstanceSpec {
            machine_id: machine_id.clone(),
            image_id: self.config.image_id.clone(),
            instance_type: self.config.instance.instance_type.to_owned(),
            subnet_id: self.config.subnet_id.clone(),
            security_group_ids: groups.clone(),
            root_device: self.config.root_device.clone(),
            disk_gb: self.config.instance.size.disk_gb,
            user_data: self.user_data(&public_key),
        };
        let instance_id = match self.ec2.run_instance(&spec).await {
            Ok(id) => id,
            Err(e) => return Err(self.abandon(&machine_id, None, &groups, e).await),
        };
        self.live.lock().unwrap().insert(
            machine_id.clone(),
            Live {
                instance_id: instance_id.clone(),
                groups: groups.clone(),
            },
        );

        let host = match self.ec2.wait_running(&instance_id).await {
            Ok(ip) => ip,
            Err(e) => {
                return Err(self
                    .abandon(&machine_id, Some(&instance_id), &groups, e)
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
                    .abandon(&machine_id, Some(&instance_id), &groups, why)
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
                .abandon(&machine_id, Some(&instance_id), &groups, why)
                .await);
        }

        Ok(AwsMachine {
            id: machine_id,
            target,
            groups,
            ec2: Arc::clone(&self.ec2),
            shell: Arc::clone(&self.shell),
            prepare_egress: prepare_chunks(&self.config.prepare_egress_cidrs),
            size: self.config.instance.size,
            runner_logs: BTreeMap::new(),
        })
    }

    async fn destroy(&self, machine_id: &str) -> Result<(), InfrastructureError> {
        let known = self
            .live
            .lock()
            .unwrap()
            .get(machine_id)
            .map(|l| (Some(l.instance_id.clone()), l.groups.clone()));
        let (instance_id, groups) = match known {
            Some(k) => k,
            None => {
                // Not ours from this process (e.g. left over from a crash): find its
                // instance, if it hasn't terminated itself, and its groups by tag.
                let tagged = self.ec2.list_tagged().await.map_err(InfrastructureError)?;
                let instance = tagged.into_iter().find(|t| t.machine_id == machine_id);
                let mut groups: Vec<String> = instance
                    .as_ref()
                    .map(|t| t.security_group_ids.clone())
                    .unwrap_or_default();
                for g in self
                    .ec2
                    .list_tagged_groups()
                    .await
                    .map_err(InfrastructureError)?
                {
                    if g.machine_id == machine_id && !groups.contains(&g.group_id) {
                        groups.push(g.group_id);
                    }
                }
                (instance.map(|t| t.instance_id), groups)
            }
        };
        if let Some(instance_id) = &instance_id {
            self.ec2
                .terminate(instance_id)
                .await
                .map_err(InfrastructureError)?;
            self.ec2
                .wait_terminated(instance_id)
                .await
                .map_err(InfrastructureError)?;
        }
        for group in groups {
            self.ec2
                .delete_security_group(&group)
                .await
                .map_err(InfrastructureError)?;
        }
        self.live.lock().unwrap().remove(machine_id);
        let _ = tokio::fs::remove_dir_all(self.keys.path().join(machine_id)).await;
        Ok(())
    }

    /// Machines with a live instance or a leftover security group, by tag.
    async fn list_machines(&self) -> Result<Vec<String>, InfrastructureError> {
        let instances = self.ec2.list_tagged().await.map_err(InfrastructureError)?;
        let groups = self
            .ec2
            .list_tagged_groups()
            .await
            .map_err(InfrastructureError)?;
        let ids: std::collections::BTreeSet<String> = instances
            .into_iter()
            .map(|t| t.machine_id)
            .chain(groups.into_iter().map(|g| g.machine_id))
            .collect();
        Ok(ids.into_iter().collect())
    }

    /// The whole machine life: boot, the image pull, the steps (`time_limit`) and
    /// teardown, so a run's real cost can never exceed it (pen-test L1, Opus M2).
    fn max_cost_cents(&self, time_limit: Duration) -> u64 {
        self.cost_cents(self.config.boot_timeout + PULL_TIMEOUT + time_limit + TEARDOWN_ALLOWANCE)
    }

    /// Billed per second, with a one-minute minimum.
    fn cost_cents(&self, duration: Duration) -> u64 {
        let billed = duration.max(Duration::from_secs(60));
        (u128::from(self.config.instance.cents_per_hour) * billed.as_millis()).div_ceil(3_600_000)
            as u64
    }
}

type ShellOk = super::ssh::ShellResult;

pub struct AwsMachine<E: Ec2Api, S: RemoteShell> {
    id: String,
    target: SshTarget,
    /// The main group first, then one group per chunk of `prepare_egress`.
    groups: Vec<String>,
    ec2: Arc<E>,
    shell: Arc<S>,
    prepare_egress: Vec<Vec<String>>,
    size: MachineSize,
    runner_logs: BTreeMap<String, String>,
}

/// Drops container traffic to link-local addresses (metadata service). Docker's
/// DOCKER-USER chain is evaluated before its own rules for container traffic.
pub const BLOCK_LINK_LOCAL: &str = "sudo iptables -I DOCKER-USER -d 169.254.0.0/16 -j DROP";

/// The `prepare` ranges, without duplicates, in chunks that fit one security group each.
fn prepare_chunks(cidrs: &[String]) -> Vec<Vec<String>> {
    let mut unique = cidrs.to_vec();
    unique.sort();
    unique.dedup();
    unique
        .chunks(RULES_PER_GROUP)
        .map(<[String]>::to_vec)
        .collect()
}

/// Pulling the verifier image, before `prepare`'s time limit starts.
const PULL_TIMEOUT: Duration = Duration::from_secs(30 * 60);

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

    /// One regular file (no symlink, pipe or device), at most `MAX_FILE_BYTES`.
    async fn read(&self, path: &str) -> Result<Option<String>, InfrastructureError> {
        let script = output::remote_file_script(&shell_quote(path), MAX_FILE_BYTES);
        let r = self.sh(&script, None, Some(READ_TIMEOUT)).await?;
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
                "mkdir -p {0}/in {0}/work {0}/out/prepare/logs {0}/out/check/logs && cat > {0}/in/job.json",
                shell_quote(&self.dir(""))
            );
            self.sh(&mkdir, Some(job_json), None).await?;
            // Still in the boot phase: the verifier image may come from a registry.
            let pull = self
                .sh(
                    &format!("docker pull {}", shell_quote(image)),
                    None,
                    Some(PULL_TIMEOUT),
                )
                .await?;
            if pull.exit_code != Some(0) {
                return Err(InfrastructureError(format!(
                    "could not pull the verifier image: {}",
                    pull.output.trim()
                )));
            }
            // Close the main group, then open each prepare group for its git ranges.
            self.ec2
                .set_egress(&self.groups[0], &Egress::Nothing)
                .await
                .map_err(InfrastructureError)?;
            for (group, ranges) in self.groups[1..].iter().zip(&self.prepare_egress) {
                self.ec2
                    .set_egress(group, &Egress::HttpsTo(ranges.clone()))
                    .await
                    .map_err(InfrastructureError)?;
            }
        } else {
            for group in &self.groups {
                self.ec2
                    .set_egress(group, &Egress::Nothing)
                    .await
                    .map_err(InfrastructureError)?;
            }
        }

        let name = format!("{}-{}", self.id, step.as_str());
        let (in_dir, work_dir, out_dir) = (
            self.dir("in"),
            self.dir("work"),
            self.dir(&output::out_dir(step)),
        );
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
                vcpus: Some(self.size.vcpus),
                memory_gb: Some(self.size.memory_gb),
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
        let inspect = self
            .sh(
                &format!(
                    "docker inspect --format {} {}",
                    shell_quote(INSPECT_FORMAT),
                    shell_quote(&name)
                ),
                None,
                Some(Duration::from_secs(60)),
            )
            .await?;
        let state = ContainerState::parse(&inspect.output);
        self.sh(
            &format!("docker rm -f {}", shell_quote(&name)),
            None,
            Some(Duration::from_secs(60)),
        )
        .await?;
        if state.docker_failed(result.exit_code, result.timed_out) {
            return Err(InfrastructureError(format!(
                "docker could not run the {} container: {}",
                step.as_str(),
                result.output.chars().take(500).collect::<String>()
            )));
        }
        Ok(StepResult {
            exit_code: result.exit_code,
            timed_out: result.timed_out,
            out_of_memory: state.oom_killed,
        })
    }

    async fn read_output(&mut self) -> Result<StepOutput, InfrastructureError> {
        let out = |step| self.dir(&output::out_dir(step));
        let sources_json = self
            .read(&format!("{}/sources.json", out(Step::Prepare)))
            .await?;
        let verdict_json = self
            .read(&format!("{}/verdict.json", out(Step::Check)))
            .await?;
        let mut verifier_logs = BTreeMap::new();
        for step in [Step::Prepare, Step::Check] {
            let dir = shell_quote(&format!("{}/logs", out(step)));
            let listed = self
                .sh(&output::remote_logs_script(&dir), None, Some(READ_TIMEOUT))
                .await?;
            let mut parts = listed.output.split('\0');
            while let (Some(name), Some(encoded)) = (parts.next(), parts.next()) {
                // Contents are base64, so a NUL inside a log can't fake an entry. An
                // entry cut by the total limit doesn't decode and is dropped.
                let Ok(content) = base64::engine::general_purpose::STANDARD.decode(encoded) else {
                    continue;
                };
                if !name.is_empty() {
                    verifier_logs.insert(
                        format!("{}/{name}", step.as_str()),
                        String::from_utf8_lossy(&content).into_owned(),
                    );
                }
            }
        }
        let mut logs = output::cap_logs(verifier_logs);
        logs.extend(self.runner_logs.clone());
        Ok(StepOutput {
            sources_json,
            verdict_json,
            logs,
        })
    }
}
