//! The AWS adapter against fake EC2 and fake SSH: firewall phases, cleanup,
//! and failures, without an AWS account.

mod common;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use common::{job, pinned};
use proofexchange_runner::adapters::aws::{
    AwsConfig, AwsInstance, AwsProvider, Ec2Api, Egress, InstanceSpec, TaggedGroup, TaggedInstance,
};
use proofexchange_runner::adapters::ssh::{RemoteShell, ShellResult, SshTarget};
use proofexchange_runner::contract::Verdict;
use proofexchange_runner::machines::{Isolation, MachineProvider};
use proofexchange_runner::run::{RunOptions, run_once};
use proofexchange_runner::service::{RunnerService, ServiceConfig};
use proofexchange_runner::store::Store;

/// Everything both fakes did, in order.
type Log = Arc<Mutex<Vec<String>>>;

#[derive(Default)]
struct Ec2State {
    instances: HashMap<String, (String, Vec<String>)>, // instance id -> (machine id, group ids)
    groups: Vec<String>,
    owners: HashMap<String, String>, // group id -> machine id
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
        name: &str,
        _vpc: &str,
    ) -> Result<String, String> {
        let mut s = self.state.lock().unwrap();
        assert!(
            !s.names.contains(&name.to_owned()),
            "duplicate group name {name}"
        );
        s.names.push(name.to_owned());
        s.next += 1;
        let g = format!("sg-{}", s.next);
        s.groups.push(g.clone());
        s.owners.insert(g.clone(), machine_id.to_owned());
        drop(s);
        self.note(format!("create_group {machine_id}"));
        Ok(g)
    }
    async fn allow_ssh_from(&self, group: &str, cidr: &str) -> Result<(), String> {
        self.note(format!("ssh_in {group} {cidr}"));
        Ok(())
    }
    async fn set_egress(&self, group: &str, egress: &Egress) -> Result<(), String> {
        self.note(format!("egress {group} {egress:?}"));
        Ok(())
    }
    async fn delete_security_group(&self, group: &str) -> Result<(), String> {
        self.state.lock().unwrap().groups.retain(|g| g != group);
        self.note(format!("delete_group {group}"));
        Ok(())
    }
    async fn run_instance(&self, spec: &InstanceSpec) -> Result<String, String> {
        if self.fail_run_instance {
            return Err("InsufficientInstanceCapacity".into());
        }
        let mut s = self.state.lock().unwrap();
        s.next += 1;
        let id = format!("i-{}", s.next);
        s.instances.insert(
            id.clone(),
            (spec.machine_id.clone(), spec.security_group_ids.clone()),
        );
        s.specs.push(spec.clone());
        drop(s);
        self.note(format!("run_instance {id}"));
        Ok(id)
    }
    async fn wait_running(&self, _id: &str) -> Result<String, String> {
        Ok("203.0.113.7".into())
    }
    async fn terminate(&self, id: &str) -> Result<(), String> {
        self.state.lock().unwrap().instances.remove(id);
        self.note(format!("terminate {id}"));
        Ok(())
    }
    async fn wait_terminated(&self, _id: &str) -> Result<(), String> {
        Ok(())
    }
    async fn list_tagged_groups(&self) -> Result<Vec<TaggedGroup>, String> {
        let s = self.state.lock().unwrap();
        Ok(s.groups
            .iter()
            .map(|g| TaggedGroup {
                group_id: g.clone(),
                machine_id: s.owners[g].clone(),
            })
            .collect())
    }
    async fn list_tagged(&self) -> Result<Vec<TaggedInstance>, String> {
        Ok(self
            .state
            .lock()
            .unwrap()
            .instances
            .iter()
            .map(|(i, (m, g))| TaggedInstance {
                instance_id: i.clone(),
                machine_id: m.clone(),
                security_group_ids: g.clone(),
            })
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

fn ok(output: &str) -> ShellResult {
    ShellResult {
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
        stdin: Option<&str>,
        _timeout: Option<Duration>,
    ) -> Result<ShellResult, String> {
        self.log.lock().unwrap().push(format!("sh {command}"));
        if self
            .drop_connection_on
            .is_some_and(|word| command.contains(word))
        {
            return Err("ssh: connection reset".into());
        }
        if command.starts_with("cloud-init") {
            return Ok(ShellResult {
                exit_code: Some(if self.never_ready { 1 } else { 0 }),
                ..Default::default()
            });
        }
        if command.contains("cat >") {
            let job: serde_json::Value =
                serde_json::from_str(stdin.expect("job via stdin")).unwrap();
            let sources = format!(
                r#"{{"challenge":"{}","submission":"{}"}}"#,
                job["challenge"]["git"]["sha256"].as_str().unwrap(),
                job["submission"]["git"]["sha256"].as_str().unwrap()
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
                None => ShellResult {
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

    async fn new_key(&self, dir: &Path) -> Result<(PathBuf, String), String> {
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
        vec!["140.82.112.0/20".into()],
    );
    c.boot_timeout = Duration::from_millis(50);
    c
}

fn setup(ec2: FakeEc2, shell: FakeShell) -> AwsProvider<FakeEc2, FakeShell> {
    AwsProvider::new(ec2, shell, config()).unwrap()
}

#[tokio::test]
async fn f003_aws_firewall_opens_for_boot_narrows_for_prepare_and_closes_for_check() {
    let log: Log = Arc::default();
    let provider = setup(FakeEc2::new(&log), FakeShell::new(&log));
    assert_eq!(provider.isolation(), Isolation::Vm);
    let result = run_once(
        &job("Solution", &pinned()),
        &provider,
        &RunOptions::default(),
    )
    .await
    .unwrap();
    assert_eq!(result.verdict, Verdict::Passed);

    let log = log.lock().unwrap().clone();
    let pos = |needle: &str| {
        log.iter()
            .position(|l| l.contains(needle))
            .unwrap_or_else(|| panic!("{needle} missing in {log:#?}"))
    };
    assert!(pos("ssh_in sg-1 198.51.100.1/32") < pos("run_instance"));
    assert!(pos("egress sg-1 All") < pos("docker pull"));
    // Link-local (metadata service) is blocked for containers before anything runs (pen-test M3).
    assert!(pos("DOCKER-USER -d 169.254.0.0/16 -j DROP") < pos(" prepare"));
    // sg-2 is the prepare group: closed from the start, open only for prepare.
    assert!(pos("egress sg-2 Nothing") < pos("run_instance"));
    assert!(pos("docker pull") < pos("egress sg-1 Nothing"));
    assert!(pos("egress sg-1 Nothing") < pos("egress sg-2 HttpsTo([\"140.82.112.0/20\"])"));
    assert!(pos("HttpsTo") < pos(" prepare"));
    let closed_again = log
        .iter()
        .rposition(|l| l == "egress sg-2 Nothing")
        .unwrap();
    assert!(pos(" prepare") < closed_again && closed_again < pos(" check"));
    let check = &log[pos(" check")];
    assert!(check.contains("--network none"), "{check}");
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
        &RunOptions::default(),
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
    // Its own deadline (pen-test Opus H3): 30 min pull + 6 h + 20 min teardown (+ 50 ms boot), in whole minutes.
    assert!(
        user_data.contains("bootcmd:\n  - [shutdown, -P, \"+410\"]"),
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
        &RunOptions::default(),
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
        &RunOptions::default(),
    )
    .await
    .unwrap_err();
    assert!(error.0.contains("InsufficientInstanceCapacity"));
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
        &RunOptions::default(),
    )
    .await
    .unwrap_err();
    assert!(error.0.contains("wasn't ready"));
    assert!(ec2.list_tagged().await.unwrap().is_empty());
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
        &RunOptions::default(),
    )
    .await
    .unwrap_err();
    assert!(error.0.contains("connection reset"));
    assert!(provider.list_machines().await.unwrap().is_empty());
}

#[tokio::test]
async fn f003_aws_the_job_goes_through_stdin_never_the_command_line() {
    let log: Log = Arc::default();
    let provider = setup(FakeEc2::new(&log), FakeShell::new(&log));
    run_once(
        &job("Solution", &pinned()),
        &provider,
        &RunOptions::default(),
    )
    .await
    .unwrap();
    assert!(
        log.lock()
            .unwrap()
            .iter()
            .all(|l| !l.contains("example/solution")),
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

/// GitHub alone has about 100 git ranges; a security group allows 60 rules. The ranges
/// are spread over several prepare groups, all attached to the instance and deleted after.
#[tokio::test]
async fn f003_aws_many_git_ranges_are_spread_over_several_groups() {
    let log: Log = Arc::default();
    let ec2 = FakeEc2::new(&log);
    let mut c = config();
    c.prepare_egress_cidrs = (0..109).map(|i| format!("10.0.{i}.0/24")).collect();
    let provider = AwsProvider::new(ec2.clone(), FakeShell::new(&log), c).unwrap();
    run_once(
        &job("Solution", &pinned()),
        &provider,
        &RunOptions::default(),
    )
    .await
    .unwrap();
    let spec = ec2.state.lock().unwrap().specs[0].clone();
    assert_eq!(spec.security_group_ids, vec!["sg-1", "sg-2", "sg-3"]);
    let log = log.lock().unwrap().clone();
    let opened: Vec<usize> = log
        .iter()
        .filter(|l| l.contains("HttpsTo"))
        .map(|l| l.matches("/24").count())
        .collect();
    assert_eq!(opened, vec![60, 49]);
    assert!(ec2.state.lock().unwrap().groups.is_empty());
}

#[test]
fn f003_aws_refuses_more_ranges_than_its_groups_can_hold() {
    let log: Log = Arc::default();
    let mut c = config();
    c.prepare_egress_cidrs = (0..241)
        .map(|i| format!("10.{}.{}.0/24", i / 256, i % 256))
        .collect();
    assert!(AwsProvider::new(FakeEc2::new(&log), FakeShell::new(&log), c).is_err());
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
        &RunOptions::default(),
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
        for g in ["sg-a", "sg-b"] {
            s.groups.push(g.into());
            s.owners.insert(g.into(), "pxr-gone".into());
        }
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
