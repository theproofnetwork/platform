//! The verification Worker, as a node sees it.
use crate::contract::{Digest, FetchLease, FetchReport, Held, ImageLease, ImageReport, Lease, Report};
use crate::images::BadCopy;
use anyhow::{Context, Result, anyhow, bail, ensure};
use serde::Deserialize;
use std::collections::BTreeMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::Duration;

pub struct Api {
    agent: ureq::Agent,
    url: String,
    token: String,
    /// For Cloudflare Access, in front of the Worker. Never sent to the store.
    access: Vec<(String, String)>,
}

/// A step's log (`name` is the step) or an output (`name` is its reference).
pub struct ToUpload {
    pub is_log: bool,
    pub name: String,
    pub digest: Digest,
    pub path: std::path::PathBuf,
}

/// Never the URL, which is a credential.
fn kind_of(e: &ureq::Error) -> &'static str {
    match e {
        ureq::Error::Timeout(_) => "timeout",
        ureq::Error::Io(_) => "io",
        _ => "request",
    }
}

/// The Worker won't take what a step made, however often it is told.
#[derive(Debug)]
pub struct Refused;

impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("refused")
    }
}

impl std::error::Error for Refused {}

/// The Worker won't take it, and what the steps made isn't why: this node's failure.
#[derive(Debug)]
pub struct NotTaken(String);

impl std::fmt::Display for NotTaken {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        write!(f, "not taken: {}", self.0)
    }
}

impl std::error::Error for NotTaken {}

/// What steps can cause, by the Worker's own words: a proxy in front of it may answer the same codes.
const THE_STEPS_FAULT: [&str; 3] = ["too_large", "unstorable", "too_many_archives"];

fn not_refused(res: &mut ureq::http::Response<ureq::Body>) -> Result<()> {
    let status = res.status().as_u16();
    if !matches!(status, 400 | 413) {
        return Ok(());
    }
    let body = res.body_mut().read_json::<serde_json::Value>().unwrap_or_default();
    let code = body["error"]["code"].as_str().unwrap_or_default();
    if THE_STEPS_FAULT.contains(&code) {
        return Err(Refused.into());
    }
    let code: String = code.chars().filter(|c| c.is_ascii_graphic()).take(50).collect();
    Err(NotTaken(format!("{status} {code}")).into())
}

/// The Worker takes this many at once.
const UPLOADS_AT_ONCE: usize = 64;

/// The answer to a heartbeat.
pub enum Beat {
    /// And how long the account could go on paying, as things are.
    PaidFor(Duration, Option<Duration>),
    /// The lease isn't ours any more.
    Stop,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Paid {
    paid_for_ms: u64,
    affordable_ms: Option<u64>,
}

#[derive(Deserialize)]
struct Uploads {
    uploads: Vec<Place>,
}

/// Where to put a file: as it is, or in parts.
#[derive(Deserialize)]
#[serde(untagged)]
enum Place {
    Whole(Upload),
    Parts { multipart: Multipart },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Multipart {
    upload_id: String,
    part_bytes: u64,
    urls: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Upload {
    url: String,
    headers: BTreeMap<String, String>,
    /// To ask whether the object is there. A Worker before #126 gives none.
    #[serde(default)]
    head_url: Option<String>,
}

/// No input is larger.
const MAX_INPUT_BYTES: u64 = crate::contract::MAX_OUTPUT_BYTES;
/// Of an input, which the store may not give for a moment: with pauses of 5, 15 and 45 seconds.
const DOWNLOAD_TRIES: u32 = 4;
const DOWNLOAD_PAUSE: Duration = Duration::from_secs(5);
/// Tries of one part of a large upload.
const PART_TRIES: u32 = 4;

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
            access: Vec::new(),
        })
    }

    /// Passes Cloudflare Access with a service token.
    pub fn with_access(mut self, id: &str, secret: &str) -> Self {
        self.access = vec![
            ("cf-access-client-id".into(), id.into()),
            ("cf-access-client-secret".into(), secret.into()),
        ];
        self
    }

    /// With what this node has unpacked, so that it gets a job that needs it.
    pub fn lease(&self, held: &Held) -> Result<Option<Lease>> {
        let mut res = self.post("/v1/lease", &self.token, &serde_json::to_value(held)?)?;
        match res.status().as_u16() {
            204 => Ok(None),
            200 => Ok(Some(res.body_mut().read_json().context("read the lease")?)),
            code => bail!("leasing answered {code}"),
        }
    }

    pub fn heartbeat(&self, lease: &Lease) -> Result<Beat> {
        let mut res = self.on_job(lease, "heartbeat", serde_json::json!({}))?;
        match res.status().as_u16() {
            200 => {
                let paid = res.body_mut().read_json::<Paid>()?;
                Ok(Beat::PaidFor(
                    Duration::from_millis(paid.paid_for_ms),
                    paid.affordable_ms.map(Duration::from_millis),
                ))
            }
            401 | 409 => Ok(Beat::Stop),
            code => bail!("the heartbeat answered {code}"),
        }
    }

    /// False when the lease isn't ours any more.
    pub fn report(&self, lease: &Lease, report: &Report) -> Result<bool> {
        let mut res = self.on_job(lease, "report", serde_json::json!({ "report": report }))?;
        not_refused(&mut res)?;
        ended(res.status().as_u16())
    }

    /// Says why, as far as the platform needs to know: a bad copy of an image, no room on this
    /// node, or anything else (which stays in the node's log).
    pub fn failed(&self, lease: &Lease, why: &anyhow::Error) -> Result<bool> {
        self.end(lease, "failed", failed_body(why))
    }

    fn end(&self, lease: &Lease, action: &str, body: serde_json::Value) -> Result<bool> {
        ended(self.on_job(lease, action, body)?.status().as_u16())
    }

    /// Uploads files that must be there before the report.
    pub fn upload(&self, lease: &Lease, files: &[ToUpload], stop: &dyn Fn() -> bool) -> Result<()> {
        files
            .chunks(UPLOADS_AT_ONCE)
            .try_for_each(|some| self.upload_some(lease, some, stop))
    }

    fn upload_some(&self, lease: &Lease, files: &[ToUpload], stop: &dyn Fn() -> bool) -> Result<()> {
        let list: Vec<_> = files
            .iter()
            .map(|f| {
                let (kind, key) = if f.is_log { ("log", "step") } else { ("output", "ref") };
                serde_json::json!({ "kind": kind, key: f.name, "sha256": f.digest.sha256, "bytes": f.digest.bytes })
            })
            .collect();
        let mut res = self.on_job(lease, "uploads", serde_json::json!({ "files": &list }))?;
        not_refused(&mut res)?;
        ensure!(res.status() == 200, "uploads answered {}", res.status());
        let uploads = res.body_mut().read_json::<Uploads>()?.uploads;
        ensure!(uploads.len() == files.len(), "not the uploads asked for");
        for ((place, file), described) in uploads.iter().zip(files).zip(list) {
            match place {
                Place::Whole(upload) => self.put(upload, &file.name, &file.path, stop)?,
                Place::Parts { multipart } => {
                    let etags = self.put_parts(multipart, &file.name, &file.digest, &file.path, stop)?;
                    let upload =
                        serde_json::json!({ "file": described, "uploadId": multipart.upload_id, "etags": etags });
                    let res = self.on_job(lease, "uploaded", serde_json::json!({ "upload": upload }))?;
                    ensure!(res.status() == 200, "uploaded answered {}", res.status());
                }
            }
        }
        Ok(())
    }

    fn put_parts(
        &self,
        parts: &Multipart,
        what: &str,
        digest: &Digest,
        path: &Path,
        stop: &dyn Fn() -> bool,
    ) -> Result<Vec<String>> {
        let bytes = digest.bytes;
        ensure!(
            parts.part_bytes > 0 && parts.urls.len() as u64 == bytes.div_ceil(parts.part_bytes),
            "not the parts of this file"
        );
        let mut etags = Vec::new();
        for (url, i) in parts.urls.iter().zip(0..) {
            let from = i * parts.part_bytes;
            let length = parts.part_bytes.min(bytes - from);
            let mut tries = 0;
            let etag = loop {
                tries += 1;
                match self.put_part(url, path, from, length, stop) {
                    Ok(etag) => break etag,
                    Err(e) if tries == PART_TRIES || stop() => {
                        return Err(e.context(format!("uploading {what}")));
                    }
                    Err(e) => {
                        eprintln!("part {i} of {what}: {e:#}");
                        std::thread::sleep(Duration::from_secs(1));
                    }
                }
            };
            etags.push(etag);
        }
        Ok(etags)
    }

    fn put_part(&self, url: &str, path: &Path, from: u64, length: u64, stop: &dyn Fn() -> bool) -> Result<String> {
        let mut file = File::open(path)?;
        file.seek(SeekFrom::Start(from))?;
        let req = self
            .agent
            .put(url)
            .header("content-length", length.to_string())
            .config()
            .timeout_global(Some(Duration::from_secs(3600)))
            .build();
        until(stop, move |cancel| {
            let res = req
                .send(ureq::SendBody::from_owned_reader(Cancellable(
                    file.take(length),
                    cancel,
                )))
                .map_err(|e| anyhow!("{}", kind_of(&e)))?;
            ensure!(res.status() == 200, "answered {}", res.status());
            let etag = res.headers().get("etag").and_then(|v| v.to_str().ok());
            Ok(etag.context("no etag")?.trim_matches('"').to_owned())
        })
    }

    pub fn fetch_lease(&self) -> Result<Option<FetchLease>> {
        let mut res = self.post("/v1/fetches", &self.token, &serde_json::json!({}))?;
        match res.status().as_u16() {
            204 => Ok(None),
            200 => Ok(Some(res.body_mut().read_json().context("read the lease")?)),
            code => bail!("leasing answered {code}"),
        }
    }

    pub fn upload_bundle(
        &self,
        lease: &FetchLease,
        digest: &Digest,
        path: &Path,
        stop: &dyn Fn() -> bool,
    ) -> Result<()> {
        let body = serde_json::json!({ "file": { "sha256": digest.sha256, "bytes": digest.bytes } });
        let mut res = self.on_fetch(lease, "upload", body)?;
        ensure!(res.status() == 200, "upload answered {}", res.status());
        self.put(&res.body_mut().read_json::<Upload>()?, "the bundle", path, stop)
    }

    /// The browsable copy of the tree's text files (#148), next to the bundle.
    pub fn upload_sources(
        &self,
        lease: &FetchLease,
        digest: &Digest,
        path: &Path,
        stop: &dyn Fn() -> bool,
    ) -> Result<()> {
        let body = serde_json::json!({ "of": "sources", "file": { "sha256": digest.sha256, "bytes": digest.bytes } });
        let mut res = self.on_fetch(lease, "upload", body)?;
        ensure!(res.status() == 200, "upload answered {}", res.status());
        self.put(&res.body_mut().read_json::<Upload>()?, "the browsable copy", path, stop)
    }

    pub fn fetch_report(&self, lease: &FetchLease, report: &FetchReport) -> Result<bool> {
        ended(
            self.on_fetch(lease, "report", serde_json::json!({ "report": report }))?
                .status()
                .as_u16(),
        )
    }

    pub fn fetch_failed(&self, lease: &FetchLease) -> Result<bool> {
        ended(self.on_fetch(lease, "failed", serde_json::json!({}))?.status().as_u16())
    }

    pub fn image_lease(&self) -> Result<Option<ImageLease>> {
        let mut res = self.post("/v1/images", &self.token, &serde_json::json!({}))?;
        match res.status().as_u16() {
            204 => Ok(None),
            200 => Ok(Some(res.body_mut().read_json().context("read the lease")?)),
            code => bail!("leasing answered {code}"),
        }
    }

    pub fn upload_image(
        &self,
        lease: &ImageLease,
        digest: &Digest,
        path: &Path,
        stop: &dyn Fn() -> bool,
    ) -> Result<()> {
        let file = serde_json::json!({ "sha256": digest.sha256, "bytes": digest.bytes });
        let mut res = self.on_image(lease, "upload", serde_json::json!({ "file": &file }))?;
        ensure!(res.status() == 200, "upload answered {}", res.status());
        match res.body_mut().read_json::<Place>()? {
            Place::Whole(upload) => self.put(&upload, "the image", path, stop),
            Place::Parts { multipart } => {
                let etags = self.put_parts(&multipart, "the image", digest, path, stop)?;
                let upload = serde_json::json!({ "file": file, "uploadId": multipart.upload_id, "etags": etags });
                let res = self.on_image(lease, "uploaded", serde_json::json!({ "upload": upload }))?;
                ensure!(res.status() == 200, "uploaded answered {}", res.status());
                Ok(())
            }
        }
    }

    pub fn image_report(&self, lease: &ImageLease, report: &ImageReport) -> Result<bool> {
        let body = serde_json::json!({ "report": report });
        ended(self.on_image(lease, "report", body)?.status().as_u16())
    }

    pub fn image_failed(&self, lease: &ImageLease) -> Result<bool> {
        ended(self.on_image(lease, "failed", serde_json::json!({}))?.status().as_u16())
    }

    fn on_image(
        &self,
        lease: &ImageLease,
        action: &str,
        mut body: serde_json::Value,
    ) -> Result<ureq::http::Response<ureq::Body>> {
        body["leaseNo"] = lease.lease_no.into();
        let digest = crate::images::digest_of(&lease.image)?;
        self.post(&format!("/v1/images/{digest}/{action}"), &lease.token, &body)
    }

    fn on_fetch(
        &self,
        lease: &FetchLease,
        action: &str,
        mut body: serde_json::Value,
    ) -> Result<ureq::http::Response<ureq::Body>> {
        body["leaseNo"] = lease.lease_no.into();
        self.post(&format!("/v1/fetches/{}/{action}", lease.fetch_id), &lease.token, &body)
    }

    fn put(&self, upload: &Upload, what: &str, path: &Path, stop: &dyn Fn() -> bool) -> Result<()> {
        let mut req = self.agent.put(&upload.url);
        for (name, value) in &upload.headers {
            req = req.header(name, value);
        }
        // With its length in a header, ureq streams the file as it is.
        let file = File::open(path)?;
        let bytes = file.metadata()?.len();
        // Never in chunks, which the store refuses.
        if !upload.headers.keys().any(|k| k.eq_ignore_ascii_case("content-length")) {
            req = req.header("content-length", bytes);
        }
        let req = req.config().timeout_global(Some(Duration::from_secs(3600))).build();
        let sent = until(stop, move |cancel| {
            req.send(ureq::SendBody::from_owned_reader(Cancellable(file, cancel)))
                .map(|res| res.status().as_u16())
                .map_err(|e| anyhow!("{}", kind_of(&e)))
        });
        let code = match sent {
            Ok(code) => code,
            // The store may answer 412 (it is there) before it has read the body, and close the
            // connection: ureq then reports only a broken connection. Whether it is there tells.
            Err(_) if !stop() && upload.head_url.as_deref().is_some_and(|url| self.stored(url, bytes)) => 200,
            Err(e) => return Err(e.context(format!("uploading {what} failed"))),
        };
        // 409: there, and locked. 412: an earlier try already stored these bytes.
        ensure!(matches!(code, 200 | 409 | 412), "uploading {what} answered {code}");
        Ok(())
    }

    /// Whether the store has an object of this size. An upload is tied to its bytes and never
    /// replaces what is there, so that is what was to be uploaded. Any doubt is a no.
    fn stored(&self, head_url: &str, bytes: u64) -> bool {
        let Ok(res) = self.agent.head(head_url).call() else {
            return false;
        };
        let length = res.headers().get("content-length").and_then(|v| v.to_str().ok());
        res.status() == 200 && length.and_then(|v| v.parse::<u64>().ok()) == Some(bytes)
    }

    /// Downloads an input and checks its hash. Tries again while the store doesn't answer.
    pub fn download(&self, url: &str, sha256: &str, to: &Path, stop: &dyn Fn() -> bool) -> Result<()> {
        let (agent, url, sha256) = (self.agent.clone(), url.to_owned(), sha256.to_owned());
        // Opened here: if it goes on after it was given up, it can't reach the next job's files.
        let file = File::create(to)?;
        let mut pause = DOWNLOAD_PAUSE;
        for left in (0..DOWNLOAD_TRIES).rev() {
            let (agent, url, sha256) = (agent.clone(), url.clone(), sha256.clone());
            let mut again = file.try_clone()?;
            again.seek(SeekFrom::Start(0))?;
            again.set_len(0)?;
            let done = until(stop, move |cancel| download(&agent, &url, &sha256, again, &cancel));
            let Err(e) = done else { return Ok(()) };
            if left == 0 || stop() || e.is::<Wrong>() {
                return Err(e);
            }
            eprintln!("download: {e:#}");
            let next = std::time::Instant::now() + pause;
            while std::time::Instant::now() < next && !stop() {
                std::thread::sleep(Duration::from_millis(50));
            }
            pause *= 3;
        }
        bail!("not downloaded")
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
        let mut req = self
            .agent
            .post(format!("{}{path}", self.url))
            .header("authorization", format!("Bearer {token}"));
        for (name, value) in &self.access {
            req = req.header(name, value);
        }
        Ok(req.send_json(body)?)
    }
}

/// Does something in the background, and gives up on it when `stop` says so:
/// then whatever it still reads or writes fails.
fn until<T: Send + 'static>(
    stop: &dyn Fn() -> bool,
    work: impl FnOnce(Cancel) -> Result<T> + Send + 'static,
) -> Result<T> {
    let cancel = Cancel::default();
    let (tell, told) = mpsc::channel();
    let theirs = cancel.clone();
    std::thread::spawn(move || tell.send(work(theirs)));
    loop {
        match told.recv_timeout(Duration::from_millis(50)) {
            Ok(result) => return result,
            Err(RecvTimeoutError::Disconnected) => bail!("a transfer panicked"),
            Err(RecvTimeoutError::Timeout) if stop() => {
                cancel.0.store(true, Ordering::Relaxed);
                bail!("out of time");
            }
            Err(RecvTimeoutError::Timeout) => {}
        }
    }
}

#[derive(Clone, Default)]
struct Cancel(Arc<AtomicBool>);

impl Cancel {
    fn check(&self) -> std::io::Result<()> {
        if self.0.load(Ordering::Relaxed) {
            return Err(std::io::Error::other("given up"));
        }
        Ok(())
    }
}

/// Reads until it is cancelled.
struct Cancellable<R>(R, Cancel);

impl<R: Read> Read for Cancellable<R> {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        self.1.check()?;
        self.0.read(buffer)
    }
}

/// The store answered, and will again: trying on changes nothing.
#[derive(Debug)]
struct Wrong(String);

impl std::fmt::Display for Wrong {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Wrong {}

fn download(agent: &ureq::Agent, url: &str, sha256: &str, mut file: File, cancel: &Cancel) -> Result<()> {
    let mut res = agent
        .get(url)
        .config()
        .timeout_global(Some(Duration::from_secs(3600)))
        .build()
        .call()
        .map_err(|_| anyhow!("downloading an input failed"))?;
    let code = res.status().as_u16();
    if (400..500).contains(&code) && code != 429 {
        return Err(Wrong(format!("an input answered {code}")).into());
    }
    ensure!(code == 200, "an input answered {code}");
    let mut reader = res.body_mut().with_config().limit(MAX_INPUT_BYTES).reader();
    let mut hash = <sha2::Sha256 as sha2::Digest>::new();
    let mut buffer = vec![0; 64 * 1024];
    loop {
        let n = reader.read(&mut buffer)?;
        cancel.check()?;
        if n == 0 {
            break;
        }
        sha2::Digest::update(&mut hash, &buffer[..n]);
        file.write_all(&buffer[..n])?;
    }
    if crate::files::hex(&sha2::Digest::finalize(hash)) != sha256 {
        return Err(Wrong("an input has the wrong hash".into()).into());
    }
    Ok(())
}

fn ended(code: u16) -> Result<bool> {
    match code {
        200 => Ok(true),
        401 | 409 => Ok(false),
        code => bail!("the Worker answered {code}"),
    }
}

/// The body of `/failed`.
fn failed_body(why: &anyhow::Error) -> serde_json::Value {
    if let Some(b) = why.downcast_ref::<BadCopy>() {
        serde_json::json!({ "cause": "bad_copy", "badCopy": { "digest": b.digest, "sha256": b.sha256 } })
    } else if why.is::<crate::cache::NoRoom>() {
        serde_json::json!({ "cause": "no_room" })
    } else {
        serde_json::json!({ "cause": "error" })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::net::TcpListener;
    use std::sync::Mutex;

    /// A store that has the object (#126): it answers a PUT with 412 at once, before it has read
    /// the body, and closes the connection. A HEAD gets `head`, as status and content-length.
    fn early_412(head: (u16, u64)) -> (String, Arc<Mutex<Vec<String>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let asked = Arc::new(Mutex::new(Vec::new()));
        let seen = asked.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut reader = BufReader::new(stream.unwrap());
                let mut first = String::new();
                reader.read_line(&mut first).unwrap();
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    if line.trim().is_empty() {
                        break;
                    }
                }
                let method = first.split(' ').next().unwrap_or_default().to_string();
                let answer = if method == "HEAD" {
                    format!(
                        "HTTP/1.1 {} x\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                        head.0, head.1
                    )
                } else {
                    "HTTP/1.1 412 Precondition Failed\r\ncontent-length: 0\r\nconnection: close\r\n\r\n".into()
                };
                seen.lock().unwrap().push(method);
                let _ = reader.get_mut().write_all(answer.as_bytes());
                // Closed with the body unread: the client's next write fails.
            }
        });
        (url, asked)
    }

    /// Larger than what the connection buffers, so the PUT can't be through before it is closed.
    const LARGE: u64 = 32_000_000;

    fn upload_to(url: &str, head: bool) -> Upload {
        Upload {
            url: format!("{url}/put"),
            headers: BTreeMap::new(),
            head_url: head.then(|| format!("{url}/head")),
        }
    }

    fn large_file() -> tempfile::NamedTempFile {
        let file = tempfile::NamedTempFile::new().unwrap();
        file.as_file().set_len(LARGE).unwrap();
        file
    }

    #[test]
    fn an_upload_cut_short_by_412_is_there_when_the_store_has_it() {
        let (url, asked) = early_412((200, LARGE));
        let api = Api::new(&url, "t", true).unwrap();
        let file = large_file();
        api.put(&upload_to(&url, true), "the bundle", file.path(), &|| false)
            .unwrap();
        assert_eq!(*asked.lock().unwrap(), ["PUT", "HEAD"]);
    }

    #[test]
    fn an_upload_cut_short_is_not_there_unless_the_store_has_it_whole() {
        let file = large_file();
        for head in [(404, 0), (200, LARGE - 1), (500, LARGE)] {
            let (url, asked) = early_412(head);
            let api = Api::new(&url, "t", true).unwrap();
            let failed = api.put(&upload_to(&url, true), "the bundle", file.path(), &|| false);
            assert!(failed.is_err(), "{head:?}");
            assert_eq!(*asked.lock().unwrap(), ["PUT", "HEAD"], "{head:?}");
        }
        // A Worker that gives no way to ask: an error is never taken for success.
        let (url, asked) = early_412((200, LARGE));
        let api = Api::new(&url, "t", true).unwrap();
        assert!(
            api.put(&upload_to(&url, false), "the bundle", file.path(), &|| false)
                .is_err()
        );
        assert_eq!(*asked.lock().unwrap(), ["PUT"]);
    }

    #[test]
    fn an_upload_that_reads_its_412_needs_no_question() {
        let (url, asked) = early_412((404, 0));
        let api = Api::new(&url, "t", true).unwrap();
        let file = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(file.path(), b"small").unwrap();
        api.put(&upload_to(&url, true), "a log", file.path(), &|| false)
            .unwrap();
        assert_eq!(*asked.lock().unwrap(), ["PUT"]);
    }

    #[test]
    fn says_why_a_job_failed() {
        let no_room = anyhow::Error::new(crate::cache::NoRoom("1 byte free of 2".into())).context("making room");
        assert_eq!(failed_body(&no_room), serde_json::json!({ "cause": "no_room" }));
        assert_eq!(
            failed_body(&anyhow!("/var/lib/x: gone")),
            serde_json::json!({ "cause": "error" })
        );
    }
}
