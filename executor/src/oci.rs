//! An image as its registry has it: manifests and blobs, each named by its
//! hash. Our copies are that, so whoever uses one can check all of it against
//! the image's digest, and need not trust who made the copy. A copy is served
//! to `crane` from this machine, which does that check.
use crate::files;
use anyhow::{Context, Result, bail, ensure};
use serde_json::Value;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::JoinHandle;

const MAX_MANIFEST_BYTES: u64 = 4 << 20;

/// The registries an image may come from. Anyone can publish there, and nothing internal is one.
const REGISTRIES: [&str; 5] = [
    "ghcr.io",
    "docker.io",
    "quay.io",
    "registry.gitlab.com",
    "public.ecr.aws",
];

pub fn is_public_registry(image: &str) -> bool {
    image
        .split_once('/')
        .is_some_and(|(host, _)| REGISTRIES.contains(&host))
}

/// What a manifest refers to: of a list, the manifest for our machines; of a manifest, its blobs.
pub enum Refers {
    Manifest(String),
    Blobs(Vec<String>),
}

pub fn refers(manifest: &[u8]) -> Result<Refers> {
    let m: Value = serde_json::from_slice(manifest).context("not a manifest")?;
    let digest = |v: &Value| -> Result<String> {
        let digest = v["digest"].as_str().and_then(|d| d.strip_prefix("sha256:"));
        let digest = digest.context("not a digest")?;
        ensure!(crate::contract::is_sha256(digest), "not a digest");
        Ok(digest.to_owned())
    };
    if let Some(list) = m["manifests"].as_array() {
        let ours = list
            .iter()
            .find(|e| e["platform"]["os"] == "linux" && e["platform"]["architecture"] == "amd64");
        return Ok(Refers::Manifest(digest(ours.context("not for linux/amd64")?)?));
    }
    let mut blobs = vec![digest(&m["config"])?];
    let layers = m["layers"].as_array().context("no layers")?;
    ensure!(layers.len() <= 500, "too many layers");
    for layer in layers {
        blobs.push(digest(layer)?);
    }
    blobs.sort();
    blobs.dedup();
    Ok(Refers::Blobs(blobs))
}

/// Serves a folder of blobs to `crane`, on this machine only, until dropped.
pub struct Registry {
    pub address: String,
    over: Arc<AtomicBool>,
    server: Option<JoinHandle<()>>,
}

impl Registry {
    pub fn serve(dir: &Path) -> Result<Self> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        let address = listener.local_addr()?.to_string();
        let over = Arc::new(AtomicBool::new(false));
        let (dir, ended) = (dir.to_path_buf(), over.clone());
        let server = std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                if ended.load(Ordering::Relaxed) {
                    return;
                }
                let dir = dir.clone();
                std::thread::spawn(move || {
                    let _ = answer(stream, &dir);
                });
            }
        });
        Ok(Self {
            address,
            over,
            server: Some(server),
        })
    }
}

impl Drop for Registry {
    fn drop(&mut self) {
        self.over.store(true, Ordering::Relaxed);
        // Wakes it up.
        let _ = TcpStream::connect(&self.address);
        if let Some(server) = self.server.take() {
            let _ = server.join();
        }
    }
}

fn answer(stream: TcpStream, dir: &Path) -> Result<()> {
    let mut reader = BufReader::new(stream.try_clone()?.take(64 * 1024));
    let mut stream = stream;
    let mut first = String::new();
    reader.read_line(&mut first)?;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line)? == 0 || line.trim().is_empty() {
            break;
        }
    }
    let mut words = first.split(' ');
    let (method, path) = (words.next().unwrap_or_default(), words.next().unwrap_or_default());
    let digest = path.rsplit("sha256:").next().unwrap_or_default();
    if path == "/v2/" {
        write!(
            stream,
            "HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
        )?;
        return Ok(());
    }
    let file = crate::contract::is_sha256(digest).then(|| blob(dir, digest)).flatten();
    let Some((mut file, bytes)) = file else {
        write!(
            stream,
            "HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
        )?;
        return Ok(());
    };
    let kind = if path.contains("/manifests/") {
        media_type(&files::read_small(&dir.join(digest), MAX_MANIFEST_BYTES).unwrap_or_default())
    } else {
        "application/octet-stream".into()
    };
    write!(
        stream,
        "HTTP/1.1 200 OK\r\ncontent-type: {kind}\r\ndocker-content-digest: sha256:{digest}\r\ncontent-length: {bytes}\r\nconnection: close\r\n\r\n"
    )?;
    if method == "GET" {
        std::io::copy(&mut file, &mut stream)?;
    }
    Ok(())
}

fn blob(dir: &Path, digest: &str) -> Option<(File, u64)> {
    let file = files::open_plain(&dir.join(digest)).ok()??;
    let bytes = file.metadata().ok()?.len();
    Some((file, bytes))
}

/// Says what it is, or one can tell.
fn media_type(manifest: &[u8]) -> String {
    let m: Value = serde_json::from_slice(manifest).unwrap_or_default();
    let said = m["mediaType"].as_str().unwrap_or_default();
    if !said.is_empty() && said.bytes().all(|b| b.is_ascii_graphic()) {
        return said.into();
    }
    if m["manifests"].is_array() {
        "application/vnd.oci.image.index.v1+json".into()
    } else {
        "application/vnd.oci.image.manifest.v1+json".into()
    }
}

/// Where `crane` puts each manifest and blob it got, in a folder, by its hash.
pub fn keep(dir: &Path, digest: &str, from: &Path) -> Result<PathBuf> {
    let (sha256, _) = files::digest(from)?;
    if sha256 != digest {
        bail!("a blob has the wrong hash");
    }
    let to = dir.join(digest);
    fs::rename(from, &to)?;
    Ok(to)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knows_public_registries() {
        assert!(is_public_registry("ghcr.io/x/y@sha256:a"));
        for bad in [
            "127.0.0.1:5000/x",
            "localhost/x",
            "busybox",
            "evil.test/x",
            "ghcr.io.evil.test/x",
        ] {
            assert!(!is_public_registry(bad), "{bad}");
        }
    }

    #[test]
    fn follows_manifests() {
        let (a, b) = ("a".repeat(64), "b".repeat(64));
        let list = format!(
            r#"{{"manifests":[{{"digest":"sha256:{b}","platform":{{"os":"linux","architecture":"arm64"}}}},
                {{"digest":"sha256:{a}","platform":{{"os":"linux","architecture":"amd64"}}}}]}}"#
        );
        assert!(matches!(refers(list.as_bytes()).unwrap(), Refers::Manifest(d) if d == a));
        let image = format!(
            r#"{{"config":{{"digest":"sha256:{b}"}},"layers":[{{"digest":"sha256:{a}"}},{{"digest":"sha256:{a}"}}]}}"#
        );
        assert!(matches!(refers(image.as_bytes()).unwrap(), Refers::Blobs(d) if d == [a.clone(), b.clone()]));
        for bad in [
            "",
            "{}",
            r#"{"manifests":[]}"#,
            r#"{"config":{"digest":"sha256:../x"},"layers":[]}"#,
        ] {
            assert!(refers(bad.as_bytes()).is_err(), "{bad}");
        }
    }
}
