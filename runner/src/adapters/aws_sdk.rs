//! The real `Ec2Api`, on top of the AWS SDK. Credentials and region come from
//! the usual AWS environment (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`,
//! `AWS_REGION`).

use std::time::Duration;

use aws_sdk_ec2::Client;
use aws_sdk_ec2::types::{
    BlockDeviceMapping, EbsBlockDevice, Filter, HttpTokensState, InstanceMetadataOptionsRequest,
    InstanceNetworkInterfaceSpecification, InstanceStateName, InstanceType, IpPermission, IpRange,
    ResourceType, ShutdownBehavior, Tag, TagSpecification, VolumeType,
};

use super::aws::{Ec2Api, Egress, InstanceSpec, TAG, TaggedInstance};

#[derive(Clone)]
pub struct SdkEc2 {
    client: Client,
}

impl SdkEc2 {
    pub async fn from_env() -> Self {
        let config = aws_config::load_from_env().await;
        Self {
            client: Client::new(&config),
        }
    }
}

fn tags(resource: ResourceType, machine_id: &str) -> TagSpecification {
    TagSpecification::builder()
        .resource_type(resource)
        .tags(Tag::builder().key(TAG).value(machine_id).build())
        .tags(Tag::builder().key("Name").value(machine_id).build())
        .build()
}

fn err(e: impl std::fmt::Display) -> String {
    format!("EC2: {e}")
}

/// Gives up after `limit`; between attempts, waits a few seconds.
struct Deadline {
    what: &'static str,
    until: tokio::time::Instant,
}

impl Deadline {
    fn new(what: &'static str, limit: Duration) -> Self {
        Self {
            what,
            until: tokio::time::Instant::now() + limit,
        }
    }

    async fn wait(&self) -> Result<(), String> {
        if tokio::time::Instant::now() >= self.until {
            return Err(format!("EC2: timed out waiting for {}", self.what));
        }
        tokio::time::sleep(Duration::from_secs(3)).await;
        Ok(())
    }
}

impl Ec2Api for SdkEc2 {
    async fn create_security_group(
        &self,
        machine_id: &str,
        vpc_id: &str,
    ) -> Result<String, String> {
        let out = self
            .client
            .create_security_group()
            .group_name(machine_id)
            .description("proofexchange runner machine (one run)")
            .vpc_id(vpc_id)
            .tag_specifications(tags(ResourceType::SecurityGroup, machine_id))
            .send()
            .await
            .map_err(err)?;
        out.group_id()
            .map(str::to_owned)
            .ok_or_else(|| err("no group id returned"))
    }

    async fn allow_ssh_from(&self, group_id: &str, cidr: &str) -> Result<(), String> {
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

    async fn set_egress(&self, group_id: &str, egress: &Egress) -> Result<(), String> {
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
        let rules: Vec<IpPermission> = match egress {
            Egress::Nothing => vec![],
            Egress::All => vec![
                IpPermission::builder()
                    .ip_protocol("-1")
                    .ip_ranges(IpRange::builder().cidr_ip("0.0.0.0/0").build())
                    .build(),
            ],
            Egress::HttpsTo(cidrs) if cidrs.is_empty() => vec![],
            Egress::HttpsTo(cidrs) => {
                let mut rule = IpPermission::builder()
                    .ip_protocol("tcp")
                    .from_port(443)
                    .to_port(443);
                for cidr in cidrs {
                    rule = rule.ip_ranges(IpRange::builder().cidr_ip(cidr).build());
                }
                vec![rule.build()]
            }
        };
        if !rules.is_empty() {
            self.client
                .authorize_security_group_egress()
                .group_id(group_id)
                .set_ip_permissions(Some(rules))
                .send()
                .await
                .map_err(err)?;
        }
        Ok(())
    }

    async fn delete_security_group(&self, group_id: &str) -> Result<(), String> {
        // The group stays in use until the instance's network interface is gone; retry for a while.
        let deadline = Deadline::new(
            "the security group to be deletable",
            Duration::from_secs(180),
        );
        loop {
            match self
                .client
                .delete_security_group()
                .group_id(group_id)
                .send()
                .await
            {
                Ok(_) => return Ok(()),
                Err(e) if format!("{e:?}").contains("InvalidGroup.NotFound") => return Ok(()),
                Err(e) if format!("{e:?}").contains("DependencyViolation") => {
                    deadline.wait().await?
                }
                Err(e) => return Err(err(e)),
            }
        }
    }

    async fn run_instance(&self, spec: &InstanceSpec) -> Result<String, String> {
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
            .tag_specifications(tags(ResourceType::Instance, &spec.machine_id))
            .tag_specifications(tags(ResourceType::Volume, &spec.machine_id))
            .send()
            .await
            .map_err(err)?;
        out.instances()
            .first()
            .and_then(|i| i.instance_id())
            .map(str::to_owned)
            .ok_or_else(|| err("no instance id returned"))
    }

    async fn wait_running(&self, instance_id: &str) -> Result<String, String> {
        let deadline = Deadline::new("the instance to run", Duration::from_secs(600));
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
            deadline.wait().await?;
        }
    }

    async fn terminate(&self, instance_id: &str) -> Result<(), String> {
        match self
            .client
            .terminate_instances()
            .instance_ids(instance_id)
            .send()
            .await
        {
            Ok(_) => Ok(()),
            Err(e) if format!("{e:?}").contains("InvalidInstanceID.NotFound") => Ok(()),
            Err(e) => Err(err(e)),
        }
    }

    async fn wait_terminated(&self, instance_id: &str) -> Result<(), String> {
        let deadline = Deadline::new("the instance to terminate", Duration::from_secs(600));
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
            if matches!(state, None | Some(InstanceStateName::Terminated)) {
                return Ok(());
            }
            deadline.wait().await?;
        }
    }

    async fn list_tagged(&self) -> Result<Vec<TaggedInstance>, String> {
        let out = self
            .client
            .describe_instances()
            .filters(Filter::builder().name("tag-key").values(TAG).build())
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
                let machine_id = i
                    .tags()
                    .iter()
                    .find(|t| t.key() == Some(TAG))
                    .and_then(|t| t.value())?
                    .to_owned();
                Some(TaggedInstance {
                    instance_id: i.instance_id()?.to_owned(),
                    machine_id,
                    security_group_id: i
                        .security_groups()
                        .first()
                        .and_then(|g| g.group_id())
                        .map(str::to_owned),
                })
            })
            .collect())
    }
}
