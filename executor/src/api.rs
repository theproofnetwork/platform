//! The verification Worker, as a node sees it.
use crate::contract::{Digest, Lease, Report};
use anyhow::{Context, Result, anyhow, bail, ensure};
use serde::Deserialize;
use std::collections::BTreeMap;
use std::fs::File;
use std::io::{Read, Write};
use std::path::Path;
use std::time::Duration;

pub struct Api {
    agent: ureq::Agent,
    url: String,
    token: String,
}

/// The answer to a heartbeat.
pub enum Beat {
    PaidFor(Duration),
    /// The lease isn't ours any more.
    Stop,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Paid {
    paid_for_ms: u64,
}

#[derive(Deserialize)]
struct Uploads {
    uploads: Vec<Upload>,
}

#[derive(Deserialize)]
struct Upload {
    step: String,
    url: String,
    headers: BTreeMap<String, String>,
}

/// No input is larger; a snapshot is at most 100 MB.
const MAX_INPUT_BYTES: u64 = 1 << 30;

impl Api {
    pub fn new(url: &str, token: &str, allow_http: bool) -> Result<Self> {
        ensure!(
            allow_http || url.starts_with("https://"),
            "the Worker's address must be https"
        );
        let agent = ureq::Agent::config_builder()
            .timeout_connect(Some(Duration::from_secs(10)))
            .timeout_global(Some(Duration::from_secs(30)))
            .http_status_as_error(false)
            .max_redirects(0)
            .https_only(!allow_http)
            .build()
            .into();
        Ok(Self {
            agent,
            url: url.trim_end_matches('/').into(),
            token: token.into(),
        })
    }

    pub fn lease(&self) -> Result<Option<Lease>> {
        let mut res = self.post("/v1/lease", &self.token, &serde_json::json!({}))?;
        match res.status().as_u16() {
            204 => Ok(None),
            200 => Ok(Some(res.body_mut().read_json().context("read the lease")?)),
            code => bail!("leasing answered {code}"),
        }
    }

    pub fn heartbeat(&self, lease: &Lease) -> Result<Beat> {
        let mut res = self.on_job(lease, "heartbeat", serde_json::json!({}))?;
        match res.status().as_u16() {
            200 => Ok(Beat::PaidFor(Duration::from_millis(
                res.body_mut().read_json::<Paid>()?.paid_for_ms,
            ))),
            401 | 409 => Ok(Beat::Stop),
            code => bail!("the heartbeat answered {code}"),
        }
    }

    /// False when the lease isn't ours any more.
    pub fn report(&self, lease: &Lease, report: &Report) -> Result<bool> {
        self.end(lease, "report", serde_json::json!({ "report": report }))
    }

    pub fn failed(&self, lease: &Lease) -> Result<bool> {
        self.end(lease, "failed", serde_json::json!({}))
    }

    fn end(&self, lease: &Lease, action: &str, body: serde_json::Value) -> Result<bool> {
        match self.on_job(lease, action, body)?.status().as_u16() {
            200 => Ok(true),
            401 | 409 => Ok(false),
            code => bail!("{action} answered {code}"),
        }
    }

    pub fn upload_logs(&self, lease: &Lease, logs: &[(String, Digest, std::path::PathBuf)]) -> Result<()> {
        let list: Vec<_> = logs
            .iter()
            .map(|(step, d, _)| serde_json::json!({ "step": step, "sha256": d.sha256, "bytes": d.bytes }))
            .collect();
        let mut res = self.on_job(lease, "logs", serde_json::json!({ "logs": list }))?;
        ensure!(res.status() == 200, "logs answered {}", res.status());
        for upload in res.body_mut().read_json::<Uploads>()?.uploads {
            let (_, _, path) = logs
                .iter()
                .find(|l| l.0 == upload.step)
                .context("an upload nobody asked for")?;
            let mut req = self.agent.put(&upload.url);
            for (name, value) in &upload.headers {
                // ureq sets it from the body, to the same value.
                if !name.eq_ignore_ascii_case("content-length") {
                    req = req.header(name, value);
                }
            }
            let code = req.send(&std::fs::read(path)?)?.status().as_u16();
            // 412: an earlier try already stored it.
            ensure!(code == 200 || code == 412, "uploading a log answered {code}");
        }
        Ok(())
    }

    /// Downloads an input and checks its hash.
    pub fn download(&self, url: &str, sha256: &str, to: &Path) -> Result<()> {
        let mut res = self
            .agent
            .get(url)
            .config()
            .timeout_global(Some(Duration::from_secs(600)))
            .build()
            .call()
            .map_err(|_| anyhow!("downloading an input failed"))?;
        ensure!(res.status() == 200, "an input answered {}", res.status());
        let mut reader = res.body_mut().with_config().limit(MAX_INPUT_BYTES).reader();
        let mut file = File::create(to)?;
        let mut hash = <sha2::Sha256 as sha2::Digest>::new();
        let mut buffer = vec![0; 64 * 1024];
        loop {
            let n = reader.read(&mut buffer)?;
            if n == 0 {
                break;
            }
            sha2::Digest::update(&mut hash, &buffer[..n]);
            file.write_all(&buffer[..n])?;
        }
        ensure!(
            crate::files::hex(&sha2::Digest::finalize(hash)) == sha256,
            "an input has the wrong hash"
        );
        Ok(())
    }

    fn on_job(
        &self,
        lease: &Lease,
        action: &str,
        mut body: serde_json::Value,
    ) -> Result<ureq::http::Response<ureq::Body>> {
        body["leaseNo"] = lease.lease_no.into();
        self.post(&format!("/v1/jobs/{}/{action}", lease.job_id), &lease.token, &body)
    }

    fn post(&self, path: &str, token: &str, body: &serde_json::Value) -> Result<ureq::http::Response<ureq::Body>> {
        Ok(self
            .agent
            .post(format!("{}{path}", self.url))
            .header("authorization", format!("Bearer {token}"))
            .send_json(body)?)
    }
}
