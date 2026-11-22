//! The real `Ec2Api`, on top of the AWS SDK. Credentials and region come from
//! the usual AWS environment (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`,
//! `AWS_REGION`).

use std::time::Duration;

use std::future::Future;

use aws_sdk_ec2::Client;
use aws_sdk_ec2::error::ProvideErrorMetadata;
use aws_sdk_ec2::types::{
    BlockDeviceMapping, EbsBlockDevice, Filter, HttpTokensState, InstanceMetadataOptionsRequest,
    InstanceNetworkInterfaceSpecification, InstanceStateName, InstanceType, IpPermission, IpRange,
    ResourceType, ShutdownBehavior, Tag, TagSpecification, VolumeType,
};

use crate::machines::InfrastructureError;

use super::aws::{
    AwsConfig, Ec2Api, InstanceSpec, OWNER_TAG, RunnerId, TAG, TaggedGroup, TaggedInstance,
    WAIT_RUNNING_TIMEOUT,
};

#[derive(Clone)]
pub struct SdkEc2 {
    client: Client,
}

impl SdkEc2 {
    /// On the AWS configuration `main` loads once (credentials and region from the
    /// usual variables).
    pub fn new(config: &aws_config::SdkConfig) -> Self {
        Self {
            client: Client::new(config),
        }
    }

    /// The account's default VPC and one of its default subnets.
    pub async fn default_network(&self) -> Result<(String, String), InfrastructureError> {
        let vpcs = self
            .client
            .describe_vpcs()
            .filters(Filter::builder().name("is-default").values("true").build())
            .send()
            .await
            .map_err(err)?;
        let vpc = vpcs
            .vpcs()
            .first()
            .and_then(|v| v.vpc_id())
            .ok_or_else(|| missing("no default VPC in this region"))?
            .to_owned();
        let subnets = self
            .client
            .describe_subnets()
            .filters(Filter::builder().name("vpc-id").values(&vpc).build())
            .filters(
                Filter::builder()
                    .name("default-for-az")
                    .values("true")
                    .build(),
            )
            .send()
            .await
            .map_err(err)?;
        let subnet = subnets
            .subnets()
            .first()
            .and_then(|s| s.subnet_id())
            .ok_or_else(|| missing("no default subnet in the default VPC"))?
            .to_owned();
        Ok((vpc, subnet))
    }

    /// The newest official Ubuntu 24.04 (x86-64) image from Canonical.
    pub async fn latest_ubuntu_2404(&self) -> Result<String, InfrastructureError> {
        let images = self
            .client
            .describe_images()
            .owners("099720109477")
            .filters(
                Filter::builder()
                    .name("name")
                    .values("ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*")
                    .build(),
            )
            .filters(Filter::builder().name("state").values("available").build())
            .send()
            .await
            .map_err(err)?;
        images
            .images()
            .iter()
            .max_by_key(|i| i.creation_date().unwrap_or_default().to_owned())
            .and_then(|i| i.image_id())
            .map(str::to_owned)
            .ok_or_else(|| missing("no Ubuntu 24.04 image found"))
    }
}

fn tags(resource: ResourceType, machine_id: &str, owner: &str) -> TagSpecification {
    TagSpecification::builder()
        .resource_type(resource)
        .tags(Tag::builder().key(TAG).value(machine_id).build())
        .tags(Tag::builder().key(OWNER_TAG).value(owner).build())
        .tags(Tag::builder().key("Name").value(machine_id).build())
        .build()
}

/// Both runner tags, the second with this runner's id (pen-test N1).
fn owned_by(owner: &str) -> [Filter; 2] {
    [
        Filter::builder().name("tag-key").values(TAG).build(),
        Filter::builder()
            .name(format!("tag:{OWNER_TAG}"))
            .values(owner)
            .build(),
    ]
}

fn tag_value<'a>(tags: &'a [Tag], key: &str) -> Option<&'a str> {
    tags.iter().find(|t| t.key() == Some(key))?.value()
}

/// The full error chain: the SDK's own Display only says "service error".
fn err<E: std::error::Error>(e: E) -> InfrastructureError {
    InfrastructureError(format!(
        "EC2: {}",
        aws_sdk_ec2::error::DisplayErrorContext(e)
    ))
}

fn missing(what: &str) -> InfrastructureError {
    InfrastructureError(format!("EC2: {what}"))
}

/// Between polls.
const POLL: Duration = Duration::from_secs(3);

/// `work` (a polling loop), given up after `limit`.
async fn within<T>(
    limit: Duration,
    what: &str,
    work: impl Future<Output = Result<T, InfrastructureError>>,
) -> Result<T, InfrastructureError> {
    tokio::time::timeout(limit, work).await.unwrap_or_else(|_| {
        Err(InfrastructureError(format!(
            "EC2: timed out waiting for {what}"
        )))
    })
}

impl Ec2Api for SdkEc2 {
    async fn create_security_group(
        &self,
        machine_id: &str,
        owner: &str,
        vpc_id: &str,
    ) -> Result<String, InfrastructureError> {
        let out = self
            .client
            .create_security_group()
            .group_name(machine_id)
            .description("proofexchange runner machine (one run)")
            .vpc_id(vpc_id)
            .tag_specifications(tags(ResourceType::SecurityGroup, machine_id, owner))
            .send()
            .await
            .map_err(err)?;
        out.group_id()
            .map(str::to_owned)
            .ok_or_else(|| missing("no group id returned"))
    }

    async fn allow_ssh_from(&self, group_id: &str, cidr: &str) -> Result<(), InfrastructureError> {
        let rule = IpPermission::builder()
            .ip_protocol("tcp")
            .from_port(22)
            .to_port(22)
            .ip_ranges(IpRange::builder().cidr_ip(cidr).build())
            .build();
        self.client
            .authorize_security_group_ingress()
            .group_id(group_id)
            .ip_permissions(rule)
            .send()
            .await
            .map_err(err)?;
        Ok(())
    }

    async fn close_egress(&self, group_id: &str) -> Result<(), InfrastructureError> {
        let groups = self
            .client
            .describe_security_groups()
            .group_ids(group_id)
            .send()
            .await
            .map_err(err)?;
        let existing = groups
            .security_groups()
            .first()
            .map(|g| g.ip_permissions_egress().to_vec())
            .unwrap_or_default();
        if !existing.is_empty() {
            self.client
                .revoke_security_group_egress()
                .group_id(group_id)
                .set_ip_permissions(Some(existing))
                .send()
                .await
                .map_err(err)?;
        }
        Ok(())
    }

    async fn delete_security_group(&self, group_id: &str) -> Result<(), InfrastructureError> {
        // The group stays in use until the instance's network interface is gone; retry for a while.
        let delete = async {
            loop {
                match self
                    .client
                    .delete_security_group()
                    .group_id(group_id)
                    .send()
                    .await
                {
                    Ok(_) => return Ok(()),
                    Err(e) => match e.code() {
                        Some("InvalidGroup.NotFound") => return Ok(()),
                        Some("DependencyViolation") => tokio::time::sleep(POLL).await,
                        _ => return Err(err(e)),
                    },
                }
            }
        };
        within(
            Duration::from_secs(180),
            "the security group to be deletable",
            delete,
        )
        .await
    }

    async fn run_instance(&self, spec: &InstanceSpec) -> Result<String, InfrastructureError> {
        let network = InstanceNetworkInterfaceSpecification::builder()
            .device_index(0)
            .subnet_id(&spec.subnet_id)
            .groups(&spec.security_group_id)
            .associate_public_ip_address(true)
            .delete_on_termination(true)
            .build();
        let disk = BlockDeviceMapping::builder()
            .device_name(&spec.root_device)
            .ebs(
                EbsBlockDevice::builder()
                    .volume_size(spec.disk_gb as i32)
                    .volume_type(VolumeType::Gp3)
                    .delete_on_termination(true)
                    .build(),
            )
            .build();
        let out = self
            .client
            .run_instances()
            .image_id(&spec.image_id)
            .instance_type(InstanceType::from(spec.instance_type.as_str()))
            .min_count(1)
            .max_count(1)
            .network_interfaces(network)
            .block_device_mappings(disk)
            .user_data(&spec.user_data)
            .instance_initiated_shutdown_behavior(ShutdownBehavior::Terminate)
            // IMDSv2 only, one hop: containers on the machine can't reach the metadata service.
            .metadata_options(
                InstanceMetadataOptionsRequest::builder()
                    .http_tokens(HttpTokensState::Required)
                    .http_put_response_hop_limit(1)
                    .build(),
            )
            .tag_specifications(tags(ResourceType::Instance, &spec.machine_id, &spec.owner))
            .tag_specifications(tags(ResourceType::Volume, &spec.machine_id, &spec.owner))
            .send()
            .await
            .map_err(err)?;
        out.instances()
            .first()
            .and_then(|i| i.instance_id())
            .map(str::to_owned)
            .ok_or_else(|| missing("no instance id returned"))
    }

    async fn wait_running(&self, instance_id: &str) -> Result<String, InfrastructureError> {
        let wait = async {
            loop {
                let out = self
                    .client
                    .describe_instances()
                    .instance_ids(instance_id)
                    .send()
                    .await
                    .map_err(err)?;
                let instance = out.reservations().iter().flat_map(|r| r.instances()).next();
                let running = instance.and_then(|i| i.state()).and_then(|s| s.name())
                    == Some(&InstanceStateName::Running);
                if let Some(ip) = instance
                    .filter(|_| running)
                    .and_then(|i| i.public_ip_address())
                {
                    return Ok(ip.to_owned());
                }
                tokio::time::sleep(POLL).await;
            }
        };
        within(WAIT_RUNNING_TIMEOUT, "the instance to run", wait).await
    }

    async fn terminate(&self, instance_id: &str) -> Result<(), InfrastructureError> {
        match self
            .client
            .terminate_instances()
            .instance_ids(instance_id)
            .send()
            .await
        {
            Ok(_) => Ok(()),
            Err(e) if e.code() == Some("InvalidInstanceID.NotFound") => Ok(()),
            Err(e) => Err(err(e)),
        }
    }

    async fn wait_terminated(&self, instance_id: &str) -> Result<(), InfrastructureError> {
        let wait = async {
            loop {
                let out = self
                    .client
                    .describe_instances()
                    .instance_ids(instance_id)
                    .send()
                    .await
                    .map_err(err)?;
                let state = out
                    .reservations()
                    .iter()
                    .flat_map(|r| r.instances())
                    .next()
                    .and_then(|i| i.state())
                    .and_then(|s| s.name())
                    .cloned();
                // No longer listed counts as gone (the SDK's waiter would keep polling).
                if matches!(state, None | Some(InstanceStateName::Terminated)) {
                    return Ok(());
                }
                tokio::time::sleep(POLL).await;
            }
        };
        within(Duration::from_secs(600), "the instance to terminate", wait).await
    }

    async fn list_tagged_groups(
        &self,
        owner: &str,
    ) -> Result<Vec<TaggedGroup>, InfrastructureError> {
        let out = self
            .client
            .describe_security_groups()
            .set_filters(Some(owned_by(owner).to_vec()))
            .send()
            .await
            .map_err(err)?;
        Ok(out
            .security_groups()
            .iter()
            .filter_map(|g| {
                Some(TaggedGroup {
                    group_id: g.group_id()?.to_owned(),
                    machine_id: tag_value(g.tags(), TAG)?.to_owned(),
                    owner: tag_value(g.tags(), OWNER_TAG)?.to_owned(),
                })
            })
            .collect())
    }

    async fn list_tagged(&self, owner: &str) -> Result<Vec<TaggedInstance>, InfrastructureError> {
        let out = self
            .client
            .describe_instances()
            .set_filters(Some(owned_by(owner).to_vec()))
            .filters(
                Filter::builder()
                    .name("instance-state-name")
                    .values("pending")
                    .values("running")
                    .values("stopping")
                    .values("stopped")
                    .build(),
            )
            .send()
            .await
            .map_err(err)?;
        Ok(out
            .reservations()
            .iter()
            .flat_map(|r| r.instances())
            .filter_map(|i| {
                Some(TaggedInstance {
                    instance_id: i.instance_id()?.to_owned(),
                    machine_id: tag_value(i.tags(), TAG)?.to_owned(),
                    owner: tag_value(i.tags(), OWNER_TAG)?.to_owned(),
                    security_group_ids: i
                        .security_groups()
                        .iter()
                        .filter_map(|g| g.group_id())
                        .map(str::to_owned)
                        .collect(),
                })
            })
            .collect())
    }
}

/// What a runner on this account needs, discovered: the default VPC and subnet and
/// the newest Ubuntu 24.04 image. `ssh_from` is the CIDR the runner connects from.
pub async fn discover_config(
    ec2: &SdkEc2,
    ssh_from: String,
    runner_id: RunnerId,
) -> Result<AwsConfig, InfrastructureError> {
    let (vpc, subnet) = ec2.default_network().await?;
    let ami = ec2.latest_ubuntu_2404().await?;
    Ok(AwsConfig::new(ami, vpc, subnet, ssh_from, runner_id))
}

/// This machine's public IPv4 address, as AWS sees it.
pub async fn own_public_ip() -> Result<std::net::Ipv4Addr, String> {
    let url = "https://checkip.amazonaws.com";
    let out = tokio::process::Command::new("curl")
        .args(["-fsSL", "--max-time", "20", url])
        .output()
        .await
        .map_err(|e| format!("could not run curl: {e}"))?;
    if !out.status.success() {
        return Err(format!("could not fetch {url}"));
    }
    let text = String::from_utf8_lossy(&out.stdout);
    text.trim()
        .parse()
        .map_err(|_| format!("{url} didn't answer with an IPv4 address"))
}
