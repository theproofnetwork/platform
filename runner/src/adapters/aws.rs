//! Machines on AWS EC2 (isolation `Vm`): one fresh instance per run, with its own
//! security group as the firewall, destroyed afterwards.
//!
//! The firewall has two phases:
//! 1. Boot: outgoing traffic allowed (a new security group's default), so cloud-init
//!    can install Docker and the verifier image can be pulled. Nothing from the job
//!    runs yet.
//! 2. From `ready` on: no outgoing traffic at all. Both steps also run with
//!    `--network none`, and containers can't reach the metadata service.
//!
//! The machine has its own deadline (it powers off and terminates itself), so it can't
//! outlive a dead runner. AWS and SSH sit behind the `Ec2Api` and `RemoteShell`
//! traits, so all of this is tested without an account (tests/aws.rs).

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;

use crate::contract::{PinnedImage, machine};
use crate::docker_commands::{
    ContainerState, DOCKER_TIMEOUT, DockerRunOptions, INSPECT_FORMAT, StepDirs, docker_run_args,
};
use crate::machines::{
    InfrastructureError, Isolation, MACHINE_PREFIX, Machine, MachineProvider, MachineSize, Step,
    StepOutput, StepResult, cents_for, check_input_name,
};
use crate::output::{self, MAX_FILE_BYTES, READ_TIMEOUT};

use super::ssh::{RemoteShell, ShellResult, SshTarget, shell_join, shell_quote};

/// The tag every runner instance and security group carries; its value is the machine id.
pub const TAG: &str = "proofexchange-runner";
/// The second tag on every instance, volume and security group: the runner that owns
/// it. Listing and destroying only ever look at this runner's own machines, so two
/// runners in one account and region (production and a smoke test, say) never sweep
/// each other's (pen-test N1).
pub const OWNER_TAG: &str = "proofexchange-runner-owner";

/// A runner's name in the owner tag (`RUNNER_ID`): 1 to 32 of `a-z`, `0-9` and `-`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunnerId(String);

impl RunnerId {
    pub fn new(id: &str) -> Result<Self, String> {
        let valid = (1..=32).contains(&id.len())
            && id
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
        if valid {
            Ok(Self(id.to_owned()))
        } else {
            Err(format!(
                "runner id {id:?}: use 1 to 32 characters of a-z, 0-9 and -"
            ))
        }
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// Waiting for a new instance to run (see `Ec2Api::wait_running`).
pub const WAIT_RUNNING_TIMEOUT: Duration = Duration::from_secs(10 * 60);
/// Putting the inputs (job, challenge, submission snapshot) on the machine.
const INPUT_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const INPUTS: u32 = 3;
/// Pulling the verifier image, in `ready`, before the time limit starts.
const PULL_TIMEOUT: Duration = Duration::from_secs(30 * 60);
/// Reading results, terminating the instance and deleting its group.
const TEARDOWN_ALLOWANCE: Duration = Duration::from_secs(20 * 60);
/// One readiness probe (SSH up, cloud-init done, Docker running).
const READY_PROBE_TIMEOUT: Duration = Duration::from_secs(120);

/// Drops container traffic to link-local addresses (metadata service). Security
/// groups don't filter link-local traffic, and Docker's DOCKER-USER chain is
/// evaluated before its own rules for container traffic.
pub const BLOCK_LINK_LOCAL: &str = "sudo iptables -I DOCKER-USER -d 169.254.0.0/16 -j DROP";

/// Where a run's files live on the machine.
const BASE: &str = "pxr";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InstanceSpec {
    pub machine_id: String,
    /// The runner's id, for the owner tag.
    pub owner: String,
    pub image_id: String,
    pub instance_type: String,
    pub subnet_id: String,
    /// The machine's own security group.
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
    /// The owner tag's value.
    pub owner: String,
    pub security_group_ids: Vec<String>,
}

/// A security group carrying the runner tag.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TaggedGroup {
    pub group_id: String,
    pub machine_id: String,
    /// The owner tag's value.
    pub owner: String,
}

/// The EC2 operations the adapter needs. Errors are messages; they become infrastructure errors.
pub trait Ec2Api: Send + Sync {
    /// A new group, named and tagged with `machine_id` and tagged with its `owner`.
    /// Like every new security group it allows all outgoing traffic and no incoming
    /// traffic.
    fn create_security_group(
        &self,
        machine_id: &str,
        owner: &str,
        vpc_id: &str,
    ) -> impl Future<Output = Result<String, String>> + Send;
    fn allow_ssh_from(
        &self,
        group_id: &str,
        cidr: &str,
    ) -> impl Future<Output = Result<(), String>> + Send;
    /// Removes every outgoing rule: nothing leaves the machine anymore.
    fn close_egress(&self, group_id: &str) -> impl Future<Output = Result<(), String>> + Send;
    fn delete_security_group(
        &self,
        group_id: &str,
    ) -> impl Future<Output = Result<(), String>> + Send;
    fn run_instance(
        &self,
        spec: &InstanceSpec,
    ) -> impl Future<Output = Result<String, String>> + Send;
    /// Waits (at most `WAIT_RUNNING_TIMEOUT`) until the instance runs; returns its
    /// public IP address.
    fn wait_running(
        &self,
        instance_id: &str,
    ) -> impl Future<Output = Result<String, String>> + Send;
    fn terminate(&self, instance_id: &str) -> impl Future<Output = Result<(), String>> + Send;
    fn wait_terminated(&self, instance_id: &str)
    -> impl Future<Output = Result<(), String>> + Send;
    /// Instances carrying the runner tag and `owner` as the owner tag that aren't
    /// terminated yet.
    fn list_tagged(
        &self,
        owner: &str,
    ) -> impl Future<Output = Result<Vec<TaggedInstance>, String>> + Send;
    /// Security groups carrying the runner tag and `owner` as the owner tag. They
    /// outlive an instance that terminated itself (its own deadline) while the runner
    /// was gone.
    fn list_tagged_groups(
        &self,
        owner: &str,
    ) -> impl Future<Output = Result<Vec<TaggedGroup>, String>> + Send;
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
    /// From the instance running until SSH, cloud-init and Docker are ready.
    pub boot_timeout: Duration,
    /// The EC2 type and the machine it gives each run.
    pub instance: AwsInstance,
    /// This runner's owner tag value (`RUNNER_ID`).
    pub runner_id: RunnerId,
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
        runner_id: RunnerId,
    ) -> Self {
        Self {
            image_id,
            vpc_id,
            subnet_id,
            root_device: "/dev/sda1".into(),
            ssh_user: "ubuntu".into(),
            ssh_ingress_cidr,
            boot_timeout: Duration::from_secs(600),
            instance: AwsInstance::STANDARD,
            runner_id,
        }
    }
}

/// A machine this process created: what `destroy` removes.
struct Live {
    instance_id: Option<String>,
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

    /// Everything around the steps: starting, booting, inputs, the image pull and
    /// teardown. Each is bounded by its own timeout.
    fn overhead(&self) -> Duration {
        WAIT_RUNNING_TIMEOUT
            + self.config.boot_timeout
            + INPUT_TIMEOUT * INPUTS
            + PULL_TIMEOUT
            + TEARDOWN_ALLOWANCE
    }

    /// The longest a machine may live: the overhead plus the longest time limit.
    pub fn max_machine_life(&self) -> Duration {
        self.overhead() + machine::TIME_LIMIT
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

    /// Starts the instance and waits until it's ready for a run. Everything it made
    /// is in `live`, so `create` can clean up on any failure.
    async fn start(
        &self,
        machine_id: &str,
        public_key: &str,
        key_path: std::path::PathBuf,
    ) -> Result<SshTarget, String> {
        let group_id = self
            .ec2
            .create_security_group(machine_id, self.owner(), &self.config.vpc_id)
            .await?;
        self.live.lock().unwrap().insert(
            machine_id.to_owned(),
            Live {
                instance_id: None,
                group_id: group_id.clone(),
            },
        );
        self.ec2
            .allow_ssh_from(&group_id, &self.config.ssh_ingress_cidr)
            .await?;

        let spec = InstanceSpec {
            machine_id: machine_id.to_owned(),
            owner: self.owner().to_owned(),
            image_id: self.config.image_id.clone(),
            instance_type: self.config.instance.instance_type.to_owned(),
            subnet_id: self.config.subnet_id.clone(),
            security_group_id: group_id,
            root_device: self.config.root_device.clone(),
            disk_gb: self.config.instance.size.disk_gb,
            user_data: self.user_data(public_key),
        };
        let instance_id = self.ec2.run_instance(&spec).await?;
        if let Some(live) = self.live.lock().unwrap().get_mut(machine_id) {
            live.instance_id = Some(instance_id.clone());
        }
        let target = SshTarget {
            host: self.ec2.wait_running(&instance_id).await?,
            user: self.config.ssh_user.clone(),
            key_path,
        };
        self.wait_ready(&target).await?;
        // With IMDSv2 and a hop limit of 1 (aws_sdk.rs), nothing a verifier runs can
        // reach the metadata service (pen-test M3).
        run_ok(
            &*self.shell,
            &target,
            BLOCK_LINK_LOCAL,
            None,
            DOCKER_TIMEOUT,
        )
        .await
        .map_err(|e| format!("could not block link-local addresses: {e}"))?;
        Ok(target)
    }

    /// Probes until SSH answers, cloud-init is done and Docker runs, within
    /// `boot_timeout` overall.
    async fn wait_ready(&self, target: &SshTarget) -> Result<(), String> {
        let deadline = tokio::time::Instant::now() + self.config.boot_timeout;
        let probe = "cloud-init status --wait >/dev/null 2>&1; docker info >/dev/null";
        loop {
            let left = deadline.saturating_duration_since(tokio::time::Instant::now());
            if left.is_zero() {
                return Err(format!(
                    "the machine wasn't ready within {:?}",
                    self.config.boot_timeout
                ));
            }
            let timeout = left.min(READY_PROBE_TIMEOUT);
            if run_ok(&*self.shell, target, probe, None, timeout)
                .await
                .is_ok()
            {
                return Ok(());
            }
            tokio::time::sleep(Duration::from_secs(5).min(left)).await;
        }
    }

    fn owner(&self) -> &str {
        self.config.runner_id.as_str()
    }

    /// The instance and groups of a machine this process doesn't know (left over
    /// from a crash), found by tag. Only this runner's own: another runner's machine
    /// isn't found, so it isn't touched (pen-test N1). The instance may have
    /// terminated itself already.
    async fn find_by_tag(
        &self,
        machine_id: &str,
    ) -> Result<(Option<String>, Vec<String>), InfrastructureError> {
        let owner = self.owner();
        let tagged = self
            .ec2
            .list_tagged(owner)
            .await
            .map_err(InfrastructureError)?;
        let instance = tagged
            .into_iter()
            .find(|t| t.machine_id == machine_id && t.owner == owner);
        let mut groups: BTreeSet<String> = instance
            .as_ref()
            .map(|t| t.security_group_ids.iter().cloned().collect())
            .unwrap_or_default();
        for g in self
            .ec2
            .list_tagged_groups(owner)
            .await
            .map_err(InfrastructureError)?
        {
            if g.machine_id == machine_id && g.owner == owner {
                groups.insert(g.group_id);
            }
        }
        Ok((
            instance.map(|t| t.instance_id),
            groups.into_iter().collect(),
        ))
    }
}

impl<E: Ec2Api + 'static, S: RemoteShell + 'static> MachineProvider for AwsProvider<E, S> {
    type Machine = AwsMachine<E, S>;

    fn name(&self) -> &'static str {
        "aws-ec2"
    }

    fn isolation(&self) -> Isolation {
        Isolation::Vm
    }

    fn machine_size(&self) -> MachineSize {
        self.config.instance.size
    }

    async fn create(&self) -> Result<Self::Machine, InfrastructureError> {
        let machine_id = format!(
            "{MACHINE_PREFIX}{}",
            &uuid::Uuid::new_v4().simple().to_string()[..12]
        );
        let (key_path, public_key) = self
            .shell
            .new_key(&self.keys.path().join(&machine_id))
            .await
            .map_err(InfrastructureError)?;
        match self.start(&machine_id, &public_key, key_path).await {
            Ok(target) => {
                let group_id = self.live.lock().unwrap()[&machine_id].group_id.clone();
                Ok(AwsMachine {
                    id: machine_id,
                    target,
                    group_id,
                    ec2: Arc::clone(&self.ec2),
                    shell: Arc::clone(&self.shell),
                    size: self.config.instance.size,
                    runner_logs: BTreeMap::new(),
                })
            }
            Err(why) => {
                // Clean up whatever was made; the error is the reason, not the cleanup.
                let _ = self.destroy(&machine_id).await;
                Err(InfrastructureError(format!("machine {machine_id}: {why}")))
            }
        }
    }

    async fn destroy(&self, machine_id: &str) -> Result<(), InfrastructureError> {
        let known = self
            .live
            .lock()
            .unwrap()
            .get(machine_id)
            .map(|l| (l.instance_id.clone(), vec![l.group_id.clone()]));
        let (instance_id, groups) = match known {
            Some(known) => known,
            None => self.find_by_tag(machine_id).await?,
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

    /// This runner's machines with a live instance or a leftover security group, by
    /// tag (pen-test N1: never another runner's).
    async fn list_machines(&self) -> Result<Vec<String>, InfrastructureError> {
        let owner = self.owner();
        let instances = self
            .ec2
            .list_tagged(owner)
            .await
            .map_err(InfrastructureError)?;
        let groups = self
            .ec2
            .list_tagged_groups(owner)
            .await
            .map_err(InfrastructureError)?;
        let ids: BTreeSet<String> = instances
            .into_iter()
            .filter(|t| t.owner == owner)
            .map(|t| t.machine_id)
            .chain(
                groups
                    .into_iter()
                    .filter(|g| g.owner == owner)
                    .map(|g| g.machine_id),
            )
            .collect();
        Ok(ids.into_iter().collect())
    }

    /// The whole machine life (overhead plus `time_limit`), so a run's real cost can
    /// never exceed it (pen-test L1, Opus M2).
    fn max_cost_cents(&self, time_limit: Duration) -> u64 {
        self.cost_cents(self.overhead() + time_limit)
    }

    /// Billed per second, with a one-minute minimum.
    fn cost_cents(&self, duration: Duration) -> u64 {
        let billed = duration.max(Duration::from_secs(60));
        cents_for(self.config.instance.cents_per_hour, billed)
    }
}

/// Runs a command and requires exit code 0; anything else is an error message.
async fn run_ok<S: RemoteShell>(
    shell: &S,
    target: &SshTarget,
    command: &str,
    stdin: Option<&[u8]>,
    timeout: Duration,
) -> Result<ShellResult, String> {
    let result = shell.run(target, command, stdin, Some(timeout)).await?;
    if result.exit_code == Some(0) {
        Ok(result)
    } else {
        Err(format!(
            "{} (exit {:?}): {}",
            command.split_whitespace().next().unwrap_or_default(),
            result.exit_code,
            output::truncate(result.output.trim(), 500)
        ))
    }
}

pub struct AwsMachine<E: Ec2Api, S: RemoteShell> {
    id: String,
    target: SshTarget,
    group_id: String,
    ec2: Arc<E>,
    shell: Arc<S>,
    size: MachineSize,
    runner_logs: BTreeMap<String, String>,
}

impl<E: Ec2Api, S: RemoteShell> AwsMachine<E, S> {
    fn dir(&self, sub: &str) -> String {
        format!("/home/{}/{BASE}/{sub}", self.target.user)
    }

    async fn sh(
        &self,
        command: &str,
        timeout: Duration,
    ) -> Result<ShellResult, InfrastructureError> {
        self.shell
            .run(&self.target, command, None, Some(timeout))
            .await
            .map_err(InfrastructureError)
    }

    async fn sh_ok(
        &self,
        command: &str,
        stdin: Option<&[u8]>,
        timeout: Duration,
    ) -> Result<ShellResult, InfrastructureError> {
        run_ok(&*self.shell, &self.target, command, stdin, timeout)
            .await
            .map_err(InfrastructureError)
    }

    /// One regular file (no symlink, pipe or device), at most `MAX_FILE_BYTES`.
    async fn read(&self, path: &str) -> Result<Option<String>, InfrastructureError> {
        let script = output::remote_file_script(&shell_quote(path), MAX_FILE_BYTES);
        let r = self.sh(&script, READ_TIMEOUT).await?;
        Ok((r.exit_code == Some(0)).then_some(r.output))
    }

    /// The verifier logs of both steps, within the shared limits. Contents come
    /// base64-encoded, so a NUL inside a log can't fake an entry; an entry cut by the
    /// total limit doesn't decode and is dropped.
    async fn read_logs(&self) -> Result<BTreeMap<String, String>, InfrastructureError> {
        let mut logs = BTreeMap::new();
        for step in [Step::Prepare, Step::Check] {
            let dir = shell_quote(&format!("{}/logs", self.dir(&output::out_dir(step))));
            let listed = self
                .sh(&output::remote_logs_script(&dir), READ_TIMEOUT)
                .await?;
            let mut parts = listed.output.split('\0');
            while let (Some(name), Some(encoded)) = (parts.next(), parts.next()) {
                let Ok(content) = base64::engine::general_purpose::STANDARD.decode(encoded) else {
                    continue;
                };
                if !name.is_empty() {
                    logs.insert(
                        format!("{}/{name}", step.as_str()),
                        String::from_utf8_lossy(&content).into_owned(),
                    );
                }
            }
        }
        Ok(output::cap_logs(logs))
    }
}

impl<E: Ec2Api, S: RemoteShell> Machine for AwsMachine<E, S> {
    fn id(&self) -> &str {
        &self.id
    }

    async fn put_input(&mut self, name: &str, content: &[u8]) -> Result<(), InfrastructureError> {
        check_input_name(name)?;
        let command = format!(
            "mkdir -p {0} && cat > {0}/{1}",
            shell_quote(&self.dir("in")),
            shell_quote(name)
        );
        self.sh_ok(&command, Some(content), INPUT_TIMEOUT)
            .await
            .map(|_| ())
            .map_err(|e| {
                InfrastructureError(format!("could not put {name} on the machine: {}", e.0))
            })
    }

    /// Pulls the verifier image (the last thing that needs the network), then closes
    /// the machine's network for good.
    async fn ready(&mut self, image: &PinnedImage) -> Result<(), InfrastructureError> {
        let dirs = format!(
            "mkdir -p {0}/work {0}/out/prepare/logs {0}/out/check/logs",
            shell_quote(&self.dir(""))
        );
        self.sh_ok(&dirs, None, DOCKER_TIMEOUT).await?;
        let pull = format!("docker pull {}", shell_quote(image.as_str()));
        self.sh_ok(&pull, None, PULL_TIMEOUT).await.map_err(|e| {
            InfrastructureError(format!("could not pull the verifier image: {}", e.0))
        })?;
        self.ec2
            .close_egress(&self.group_id)
            .await
            .map_err(InfrastructureError)
    }

    async fn run_step(
        &mut self,
        step: Step,
        image: &PinnedImage,
        timeout: Duration,
    ) -> Result<StepResult, InfrastructureError> {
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
        let options = DockerRunOptions {
            container_name: Some(&name),
            // The VM is this run's own and destroyed afterwards (see JAIL_PERMISSIONS).
            jail_permissions: true,
            vcpus: Some(self.size.vcpus),
            memory_gb: Some(self.size.memory_gb),
            ..Default::default()
        };
        let command = format!(
            "docker {}",
            shell_join(&docker_run_args(step, image.as_str(), &dirs, &options))
        );
        let result = self.sh(&command, timeout).await?;
        self.runner_logs.insert(
            format!("runner/{}.log", step.as_str()),
            result.output.clone(),
        );

        // After the step, a connection hiccup must not turn a real verdict (a timeout,
        // say) into an infrastructure error: the VM is destroyed anyway.
        let name = shell_quote(&name);
        if result.timed_out {
            let _ = self
                .sh(&format!("docker kill {name}"), DOCKER_TIMEOUT)
                .await;
        }
        let inspect = format!(
            "docker inspect --format {} {name}",
            shell_quote(INSPECT_FORMAT)
        );
        let state = match self.sh(&inspect, DOCKER_TIMEOUT).await {
            Ok(r) => ContainerState::from_inspect(r.exit_code == Some(0), &r.output),
            Err(_) => ContainerState::unknown(),
        };
        let _ = self
            .sh(&format!("docker rm -f {name}"), DOCKER_TIMEOUT)
            .await;
        if state.docker_failed(result.exit_code, result.timed_out) {
            return Err(InfrastructureError(format!(
                "docker could not run the {} container: {}",
                step.as_str(),
                output::truncate(&result.output, 500)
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
        let mut logs = self.read_logs().await?;
        logs.extend(self.runner_logs.clone());
        Ok(StepOutput {
            sources_json,
            verdict_json,
            logs,
        })
    }
}
