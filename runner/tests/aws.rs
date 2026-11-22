//! The AWS adapter against fake EC2 and fake SSH: the firewall, the inputs, cleanup
//! and failures, without an AWS account.

mod common;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use common::{job, pinned, snapshots};
use proofexchange_runner::adapters::aws::{
    AwsConfig, AwsInstance, AwsProvider, Ec2Api, InstanceSpec, OWNER_TAG, RunnerId, TAG,
    TaggedGroup, TaggedInstance,
};
use proofexchange_runner::adapters::ssh::{RemoteShell, SshTarget};
use proofexchange_runner::contract::Verdict;
use proofexchange_runner::contract::machine::TIME_LIMIT;
use proofexchange_runner::machines::{InfrastructureError, Isolation, MachineProvider};
use proofexchange_runner::process::CmdResult;
use proofexchange_runner::run::run_once;
use proofexchange_runner::service::{RunnerService, ServiceConfig};
use proofexchange_runner::store::Store;

/// Everything both fakes did, in order.
type Log = Arc<Mutex<Vec<String>>>;

/// This runner's id in the tests.
const RUNNER: &str = "test-runner";

#[derive(Default)]
struct Ec2State {
    instances: HashMap<String, (String, Vec<String>)>, // instance id -> (machine id, group ids)
    groups: Vec<String>,
    owners: HashMap<String, String>, // group id -> machine id
    /// Instance or group id -> the owner tag's value; missing means this runner's.
    runner_of: HashMap<String, String>,
    names: Vec<String>,
    specs: Vec<InstanceSpec>,
    next: usize,
}

#[derive(Clone)]
struct FakeEc2 {
    log: Log,
    state: Arc<Mutex<Ec2State>>,
    fail_run_instance: bool,
}

impl FakeEc2 {
    fn new(log: &Log) -> Self {
        Self {
            log: Arc::clone(log),
            state: Arc::default(),
            fail_run_instance: false,
        }
    }
    fn note(&self, s: String) {
        self.log.lock().unwrap().push(s);
    }
}

impl Ec2Api for FakeEc2 {
    async fn create_security_group(
        &self,
        machine_id: &str,
        owner: &str,
        _vpc: &str,
    ) -> Result<String, InfrastructureError> {
        assert_eq!(owner, RUNNER);
        let mut s = self.state.lock().unwrap();
        // Group names are unique per VPC on AWS.
        assert!(
            !s.names.contains(&machine_id.to_owned()),
            "duplicate group name {machine_id}"
        );
        s.names.push(machine_id.to_owned());
        s.next += 1;
        let g = format!("sg-{}", s.next);
        s.groups.push(g.clone());
        s.owners.insert(g.clone(), machine_id.to_owned());
        drop(s);
        self.note(format!("create_group {machine_id}"));
        Ok(g)
    }
    async fn allow_ssh_from(&self, group: &str, cidr: &str) -> Result<(), InfrastructureError> {
        self.note(format!("ssh_in {group} {cidr}"));
        Ok(())
    }
    async fn close_egress(&self, group: &str) -> Result<(), InfrastructureError> {
        self.note(format!("close_egress {group}"));
        Ok(())
    }
    async fn delete_security_group(&self, group: &str) -> Result<(), InfrastructureError> {
        self.state.lock().unwrap().groups.retain(|g| g != group);
        self.note(format!("delete_group {group}"));
        Ok(())
    }
    async fn run_instance(&self, spec: &InstanceSpec) -> Result<String, InfrastructureError> {
        if self.fail_run_instance {
            return Err(InfrastructureError("InsufficientInstanceCapacity".into()));
        }
        assert_eq!(spec.owner, RUNNER);
        let mut s = self.state.lock().unwrap();
        s.next += 1;
        let id = format!("i-{}", s.next);
        s.instances.insert(
            id.clone(),
            (
                spec.machine_id.clone(),
                vec![spec.security_group_id.clone()],
            ),
        );
        s.specs.push(spec.clone());
        drop(s);
        self.note(format!("run_instance {id}"));
        Ok(id)
    }
    async fn wait_running(&self, _id: &str) -> Result<String, InfrastructureError> {
        Ok("203.0.113.7".into())
    }
    async fn terminate(&self, id: &str) -> Result<(), InfrastructureError> {
        self.state.lock().unwrap().instances.remove(id);
        self.note(format!("terminate {id}"));
        Ok(())
    }
    async fn wait_terminated(&self, _id: &str) -> Result<(), InfrastructureError> {
        Ok(())
    }
    /// Like EC2's tag filter: only resources whose owner tag is `owner`.
    async fn list_tagged_groups(
        &self,
        owner: &str,
    ) -> Result<Vec<TaggedGroup>, InfrastructureError> {
        let s = self.state.lock().unwrap();
        Ok(s.groups
            .iter()
            .map(|g| TaggedGroup {
                group_id: g.clone(),
                machine_id: s.owners[g].clone(),
                owner: s.runner_of.get(g).map_or(RUNNER, String::as_str).to_owned(),
            })
            .filter(|g| g.owner == owner)
            .collect())
    }
    async fn list_tagged(&self, owner: &str) -> Result<Vec<TaggedInstance>, InfrastructureError> {
        let s = self.state.lock().unwrap();
        Ok(s.instances
            .iter()
            .map(|(i, (m, g))| TaggedInstance {
                instance_id: i.clone(),
                machine_id: m.clone(),
                owner: s.runner_of.get(i).map_or(RUNNER, String::as_str).to_owned(),
                security_group_ids: g.clone(),
            })
            .filter(|t| t.owner == owner)
            .collect())
    }
}

/// Simulates the machine: files appear when the verifier steps run.
#[derive(Clone)]
struct FakeShell {
    log: Log,
    files: Arc<Mutex<HashMap<String, String>>>,
    never_ready: bool,
    drop_connection_on: Option<&'static str>,
    verdict: &'static str,
}

impl FakeShell {
    fn new(log: &Log) -> Self {
        Self {
            log: Arc::clone(log),
            files: Arc::default(),
            never_ready: false,
            drop_connection_on: None,
            verdict: r#"{"verdict":"passed","reason":"ok","message":"m","hashes":{},"versions":{}}"#,
        }
    }
}

fn ok(output: &str) -> CmdResult {
    CmdResult {
        exit_code: Some(0),
        output: output.into(),
        timed_out: false,
    }
}

impl RemoteShell for FakeShell {
    async fn run(
        &self,
        _t: &SshTarget,
        command: &str,
        stdin: Option<&[u8]>,
        _timeout: Option<Duration>,
    ) -> Result<CmdResult, InfrastructureError> {
        self.log.lock().unwrap().push(format!("sh {command}"));
        if self
            .drop_connection_on
            .is_some_and(|word| command.contains(word))
        {
            return Err(InfrastructureError("ssh: connection reset".into()));
        }
        if command.starts_with("cloud-init") {
            return Ok(CmdResult {
                exit_code: Some(if self.never_ready { 1 } else { 0 }),
                ..Default::default()
            });
        }
        if (command.contains(".bundle") || command.contains(".lean")) && command.contains("cat >") {
            let name = command
                .rsplit('/')
                .next()
                .unwrap()
                .trim_matches('\'')
                .to_owned();
            let content = stdin.expect("bundle via stdin").to_vec();
            self.files.lock().unwrap().insert(
                format!("input {name}"),
                String::from_utf8_lossy(&content).into_owned(),
            );
            return Ok(ok(""));
        }
        if command.contains("cat >") {
            let job: serde_json::Value =
                serde_json::from_slice(stdin.expect("job via stdin")).unwrap();
            let sources = format!(
                r#"{{"challenge":"{}","submission":"{}"}}"#,
                job["challenge"]["snapshot"]["sha256"].as_str().unwrap(),
                job["submission"]["snapshot"]["sha256"].as_str().unwrap()
            );
            self.files.lock().unwrap().insert("job".into(), sources);
            return Ok(ok(""));
        }
        if command.starts_with("docker run") && command.ends_with(" prepare") {
            let sources = self.files.lock().unwrap()["job"].clone();
            self.files
                .lock()
                .unwrap()
                .insert("/home/ubuntu/pxr/out/prepare/sources.json".into(), sources);
        }
        if command.starts_with("docker run") && command.ends_with(" check") {
            self.files.lock().unwrap().insert(
                "/home/ubuntu/pxr/out/check/verdict.json".into(),
                self.verdict.into(),
            );
        }
        if let Some(rest) = command.strip_prefix("if [ -f ") {
            let path = rest.split(" ]").next().unwrap().trim_matches('\'');
            return Ok(match self.files.lock().unwrap().get(path) {
                Some(content) => ok(content),
                None => CmdResult {
                    exit_code: Some(1),
                    ..Default::default()
                },
            });
        }
        if command.starts_with("docker inspect") {
            return Ok(ok("false 2026-11-21T00:00:00Z\n"));
        }
        if command.starts_with("find ") && command.contains("/out/check/logs") {
            return Ok(ok("check.log\0Y2hlY2tpbmc=\0")); // "checking"
        }
        Ok(ok(""))
    }

    async fn new_key(&self, dir: &Path) -> Result<(PathBuf, String), InfrastructureError> {
        Ok((
            dir.join("id_ed25519"),
            "ssh-ed25519 AAAATEST proofexchange-runner".into(),
        ))
    }
}

fn config() -> AwsConfig {
    let mut c = AwsConfig::new(
        "ami-1".into(),
        "vpc-1".into(),
        "subnet-1".into(),
        "198.51.100.1/32".into(),
        RunnerId::new(RUNNER).unwrap(),
    );
    c.boot_timeout = Duration::from_millis(50);
    c
}

fn setup(ec2: FakeEc2, shell: FakeShell) -> AwsProvider<FakeEc2, FakeShell> {
    AwsProvider::new(ec2, shell, config()).unwrap()
}

#[tokio::test]
async fn f003_aws_the_network_is_open_for_boot_and_closed_before_prepare() {
    let log: Log = Arc::default();
    let provider = setup(FakeEc2::new(&log), FakeShell::new(&log));
    assert_eq!(provider.isolation(), Isolation::Vm);
    let result = run_once(
        &job("Solution", &pinned()),
        &provider,
        &snapshots(),
        TIME_LIMIT,
    )
    .await
    .unwrap();
    assert_eq!(result.outcome.verdict, Verdict::Passed);

    let log = log.lock().unwrap().clone();
    let pos = |needle: &str| {
        log.iter()
            .position(|l| l.contains(needle))
            .unwrap_or_else(|| panic!("{needle} missing in {log:#?}"))
    };
    assert!(pos("ssh_in sg-1 198.51.100.1/32") < pos("run_instance"));
    // Link-local (metadata service) is blocked for containers before anything runs (pen-test M3).
    assert!(pos("DOCKER-USER -d 169.254.0.0/16 -j DROP") < pos(" prepare"));
    // One group; nothing leaves the machine once the image is pulled, and both steps
    // run with --network none on top.
    assert!(!log.iter().any(|l| l.contains("sg-2")), "{log:#?}");
    assert!(pos("docker pull") < pos("close_egress sg-1"));
    assert!(pos("close_egress sg-1") < pos(" prepare"));
    for step in [" prepare", " check"] {
        let line = &log[pos(step)];
        assert!(line.contains("--network none"), "{line}");
    }
    // Both snapshots reach /in before prepare runs.
    assert!(pos("challenge.bundle") < pos(" prepare"));
    assert!(pos("submission.bundle") < pos(" prepare"));
    assert_eq!(result.logs["check/check.log"], "checking");
    // The verifier may build its jails on the run's own VM, in both steps.
    for step in [" prepare", " check"] {
        let line = &log[pos(step)];
        assert!(
            line.contains("--cap-add SYS_ADMIN") && line.contains("seccomp=unconfined"),
            "{line}"
        );
    }
}

#[tokio::test]
async fn f003_aws_the_instance_is_the_fixed_machine_and_tagged() {
    let log: Log = Arc::default();
    let ec2 = FakeEc2::new(&log);
    let provider = setup(ec2.clone(), FakeShell::new(&log));
    run_once(
        &job("Solution", &pinned()),
        &provider,
        &snapshots(),
        TIME_LIMIT,
    )
    .await
    .unwrap();
    let spec = ec2.state.lock().unwrap().specs[0].clone();
    assert_eq!(
        (
            spec.instance_type.as_str(),
            spec.disk_gb,
            spec.image_id.as_str()
        ),
        ("m7i.xlarge", 150, "ami-1")
    );
    assert!(spec.machine_id.starts_with("pxr-"));
    use base64::Engine;
    let user_data = String::from_utf8(
        base64::engine::general_purpose::STANDARD
            .decode(&spec.user_data)
            .unwrap(),
    )
    .unwrap();
    assert!(user_data.contains("ssh-ed25519 AAAATEST") && user_data.contains("docker.io"));
    // Its own deadline (pen-test Opus H3), in whole minutes: 10 min to run, the boot
    // timeout (50 ms here), 3 × 5 min inputs, 30 min pull, 6 h, 20 min teardown.
    assert!(
        user_data.contains("bootcmd:\n  - [shutdown, -P, \"+435\"]"),
        "{user_data}"
    );
}

#[tokio::test]
async fn f003_ac8_aws_after_a_run_the_instance_and_its_firewall_are_gone() {
    let log: Log = Arc::default();
    let ec2 = FakeEc2::new(&log);
    let provider = setup(ec2.clone(), FakeShell::new(&log));
    run_once(
        &job("Solution", &pinned()),
        &provider,
        &snapshots(),
        TIME_LIMIT,
    )
    .await
    .unwrap();
    assert!(provider.list_machines().await.unwrap().is_empty());
    assert!(ec2.state.lock().unwrap().groups.is_empty());
}

#[tokio::test]
async fn f003_ac5_aws_a_failed_start_cleans_up_and_is_an_infrastructure_error() {
    let log: Log = Arc::default();
    let mut ec2 = FakeEc2::new(&log);
    ec2.fail_run_instance = true;
    let provider = setup(ec2.clone(), FakeShell::new(&log));
    let error = run_once(
        &job("Solution", &pinned()),
        &provider,
        &snapshots(),
        TIME_LIMIT,
    )
    .await
    .unwrap_err();
    assert!(error.error.0.contains("InsufficientInstanceCapacity"));
    assert!(
        ec2.state.lock().unwrap().groups.is_empty(),
        "the firewall must be deleted again"
    );
}

#[tokio::test]
async fn f003_ac5_aws_a_machine_that_never_gets_ready_is_terminated() {
    let log: Log = Arc::default();
    let ec2 = FakeEc2::new(&log);
    let mut shell = FakeShell::new(&log);
    shell.never_ready = true;
    let provider = setup(ec2.clone(), shell);
    let error = run_once(
        &job("Solution", &pinned()),
        &provider,
        &snapshots(),
        TIME_LIMIT,
    )
    .await
    .unwrap_err();
    assert!(error.error.0.contains("wasn't ready"));
    assert!(ec2.list_tagged(RUNNER).await.unwrap().is_empty());
    assert!(ec2.state.lock().unwrap().groups.is_empty());
}

#[tokio::test]
async fn f003_ac5_aws_a_dropped_connection_mid_run_is_an_infrastructure_error_and_cleaned_up() {
    let log: Log = Arc::default();
    let ec2 = FakeEc2::new(&log);
    let mut shell = FakeShell::new(&log);
    shell.drop_connection_on = Some(" check");
    let provider = setup(ec2.clone(), shell);
    let error = run_once(
        &job("Solution", &pinned()),
        &provider,
        &snapshots(),
        TIME_LIMIT,
    )
    .await
    .unwrap_err();
    assert!(error.error.0.contains("connection reset"));
    assert!(provider.list_machines().await.unwrap().is_empty());
}

/// After a step ran, a connection hiccup while asking Docker about the container must
/// not turn the step's real result into an infrastructure error (the VM is destroyed
/// anyway).
#[tokio::test]
async fn f003_aws_a_hiccup_after_a_step_keeps_its_result() {
    let log: Log = Arc::default();
    let mut shell = FakeShell::new(&log);
    shell.drop_connection_on = Some("docker inspect");
    let provider = setup(FakeEc2::new(&log), shell);
    let result = run_once(
        &job("Solution", &pinned()),
        &provider,
        &snapshots(),
        TIME_LIMIT,
    )
    .await
    .unwrap();
    assert_eq!(result.outcome.verdict, Verdict::Passed);
}

#[tokio::test]
async fn f003_aws_the_job_goes_through_stdin_never_the_command_line() {
    let log: Log = Arc::default();
    let provider = setup(FakeEc2::new(&log), FakeShell::new(&log));
    run_once(
        &job("Solution", &pinned()),
        &provider,
        &snapshots(),
        TIME_LIMIT,
    )
    .await
    .unwrap();
    // Neither the job nor the challenge appears in any command line.
    let job = job("Solution", &pinned());
    let leaked = |l: &String| {
        l.contains(&job.job_file_json())
            || l.contains(job.submission.snapshot.sha256.as_str())
            || l.contains(job.challenge.snapshot.sha256.as_str())
    };
    assert!(
        !log.lock().unwrap().iter().any(leaked),
        "the job leaked into a command line"
    );
}

#[tokio::test]
async fn f003_ac8_aws_a_machine_left_over_from_a_crash_is_found_by_tag_and_destroyed() {
    let log: Log = Arc::default();
    let ec2 = FakeEc2::new(&log);
    // A machine created by an earlier process: only the tags know about it.
    ec2.state
        .lock()
        .unwrap()
        .instances
        .insert("i-old".into(), ("pxr-old".into(), vec!["sg-old".into()]));
    ec2.state.lock().unwrap().groups.push("sg-old".into());
    ec2.state
        .lock()
        .unwrap()
        .owners
        .insert("sg-old".into(), "pxr-old".into());
    let provider = setup(ec2.clone(), FakeShell::new(&log));
    assert_eq!(
        provider.list_machines().await.unwrap(),
        vec!["pxr-old".to_owned()]
    );
    provider.destroy("pxr-old").await.unwrap();
    assert!(provider.list_machines().await.unwrap().is_empty());
    assert!(ec2.state.lock().unwrap().groups.is_empty());
}

#[test]
fn f003_aws_cost_is_per_second_with_a_one_minute_minimum() {
    let log: Log = Arc::default();
    let provider = setup(FakeEc2::new(&log), FakeShell::new(&log));
    assert_eq!(
        provider.cost_cents(Duration::from_secs(1)),
        provider.cost_cents(Duration::from_secs(60))
    );
    assert_eq!(provider.cost_cents(Duration::from_secs(3600)), 23);
    // The announced maximum covers boot and teardown too (pen-test L1).
    let max = provider.max_cost_cents(Duration::from_secs(6 * 3600));
    assert!(
        max >= provider.cost_cents(Duration::from_secs(6 * 3600 + 20 * 60)),
        "{max}"
    );
}

/// The machine size is a setting (for now AWS's free plan): the instance type, its
/// disk, the containers' limits and /v1/limits all follow it.
#[tokio::test]
async fn f003_aws_a_smaller_instance_is_used_and_reported_everywhere() {
    let log: Log = Arc::default();
    let ec2 = FakeEc2::new(&log);
    let mut c = config();
    c.instance = AwsInstance::FREE_PLAN;
    let provider = AwsProvider::new(ec2.clone(), FakeShell::new(&log), c).unwrap();
    run_once(
        &job("Solution", &pinned()),
        &provider,
        &snapshots(),
        TIME_LIMIT,
    )
    .await
    .unwrap();
    let spec = ec2.state.lock().unwrap().specs[0].clone();
    assert_eq!(
        (spec.instance_type.as_str(), spec.disk_gb),
        ("m7i-flex.large", 30)
    );
    let check = log
        .lock()
        .unwrap()
        .iter()
        .find(|l| l.ends_with(" check"))
        .cloned()
        .unwrap();
    assert!(check.contains("--cpus 2 --memory 7g"), "{check}");

    let store = Store::open("sqlite::memory:").await.unwrap();
    let service = RunnerService::new(provider, store, ServiceConfig::default()).unwrap();
    let limits = service.limits();
    assert_eq!((limits.vcpus, limits.memory_gb, limits.disk_gb), (2, 7, 30));
}

/// A machine that terminated itself (its own deadline) while the runner was gone
/// leaves its security groups; the sweep finds and deletes them by tag.
#[tokio::test]
async fn f003_ac8_aws_groups_of_a_self_terminated_machine_are_swept() {
    let log: Log = Arc::default();
    let ec2 = FakeEc2::new(&log);
    {
        let mut s = ec2.state.lock().unwrap();
        s.groups.push("sg-gone".into());
        s.owners.insert("sg-gone".into(), "pxr-gone".into());
    }
    let provider = setup(ec2.clone(), FakeShell::new(&log));
    assert_eq!(
        provider.list_machines().await.unwrap(),
        vec!["pxr-gone".to_owned()]
    );
    provider.destroy("pxr-gone").await.unwrap();
    assert!(ec2.state.lock().unwrap().groups.is_empty());
    assert!(provider.list_machines().await.unwrap().is_empty());
    assert!(
        !log.lock()
            .unwrap()
            .iter()
            .any(|l| l.starts_with("terminate"))
    );
}

/// Pen-test N1: the sweep only touches this runner's own machines. Another runner's
/// machine in the same account and region (production while a smoke test runs, say)
/// is neither listed nor destroyed, even when asked for by its id.
#[tokio::test]
async fn f003_ac8_aws_the_sweep_only_touches_this_runners_machines() {
    let log: Log = Arc::default();
    let ec2 = FakeEc2::new(&log);
    {
        let mut s = ec2.state.lock().unwrap();
        s.instances.insert(
            "i-other".into(),
            ("pxr-other".into(), vec!["sg-other".into()]),
        );
        s.groups.push("sg-other".into());
        s.owners.insert("sg-other".into(), "pxr-other".into());
        s.runner_of.insert("i-other".into(), "production".into());
        s.runner_of.insert("sg-other".into(), "production".into());
    }
    let provider = setup(ec2.clone(), FakeShell::new(&log));
    assert!(provider.list_machines().await.unwrap().is_empty());
    provider.destroy("pxr-other").await.unwrap();
    let s = ec2.state.lock().unwrap();
    assert!(s.instances.contains_key("i-other"));
    assert_eq!(s.groups, ["sg-other"]);
}

/// Pen-test round 5 (info): stolen runner credentials can only start the runner's own
/// instance types, tagged as the runner's, and only change resources tagged with this
/// runner's id. The policy names exactly the types in `AwsInstance`.
#[test]
fn f003_aws_the_iam_policy_allows_only_the_runners_instance_types_and_tags() {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/aws-iam-policy.json");
    let policy: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let statements = policy["Statement"].as_array().unwrap();
    let run_instances: Vec<_> = statements
        .iter()
        .filter(|s| s["Action"] == "ec2:RunInstances")
        .collect();
    let instance = run_instances
        .iter()
        .find(|s| s["Resource"] == "arn:aws:ec2:*:*:instance/*")
        .expect("a RunInstances statement for instances");
    let mut types: Vec<&str> = instance["Condition"]["StringEquals"]["ec2:InstanceType"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t.as_str().unwrap())
        .collect();
    types.sort_unstable();
    let mut known = [
        AwsInstance::STANDARD.instance_type,
        AwsInstance::FREE_PLAN.instance_type,
    ];
    known.sort_unstable();
    assert_eq!(types, known);
    // Instances, volumes and security groups can only be created with both runner tags.
    let tagged_on_create = |s: &serde_json::Value| {
        s["Condition"]["StringEquals"][format!("aws:RequestTag/{OWNER_TAG}")] == "RUNNER-ID"
            && s["Condition"]["StringLike"][format!("aws:RequestTag/{TAG}")] == "pxr-*"
    };
    for resource in ["instance/*", "volume/*", "security-group/*"] {
        let arn = format!("arn:aws:ec2:*:*:{resource}");
        let creating: Vec<_> = statements
            .iter()
            .filter(|s| s["Resource"] == arn.as_str())
            .collect();
        assert!(!creating.is_empty(), "{resource}");
        assert!(creating.iter().all(|s| tagged_on_create(s)), "{resource}");
    }
    // Changing or deleting needs this runner's own tag.
    let change = statements
        .iter()
        .find(|s| s["Sid"] == "ChangeOnlyThisRunnersOwnResources")
        .unwrap();
    assert_eq!(
        change["Condition"]["StringEquals"][format!("aws:ResourceTag/{OWNER_TAG}")],
        "RUNNER-ID"
    );
    // Nothing allows RunInstances on every resource without conditions.
    assert!(
        !run_instances
            .iter()
            .any(|s| s["Resource"] == "*" && s.get("Condition").is_none())
    );
}

#[test]
fn f003_aws_runner_ids_are_short_plain_names() {
    for ok in ["prod", "smoke-1", "a", &"x".repeat(32)] {
        assert!(RunnerId::new(ok).is_ok(), "{ok}");
    }
    for bad in ["", "Prod", "a b", "a_b", "ä", "pxr*", &"x".repeat(33)] {
        assert!(RunnerId::new(bad).is_err(), "{bad}");
    }
}
