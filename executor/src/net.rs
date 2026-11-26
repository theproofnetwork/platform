//! What a sandbox may reach. Verifiers reach nothing. A fetch reaches the
//! public addresses of one host on port 443, enforced outside the sandbox on
//! the packets themselves: a redirect, another DNS answer or code in the
//! sandbox can't change it. Needs root.
use anyhow::{Context, Result, ensure};
use std::io::Write;
use std::net::{IpAddr, Ipv4Addr, ToSocketAddrs};
use std::process::{Command, Stdio};

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum Allow {
    #[default]
    Nothing,
    Https(Vec<Ipv4Addr>),
}

/// Where a host is, if all of it is public. One private address among them
/// refuses the host: nobody serves a repository like that by accident.
pub fn public_addresses(host: &str) -> Option<Vec<Ipv4Addr>> {
    let found: Vec<Ipv4Addr> = (host, 443)
        .to_socket_addrs()
        .ok()?
        .filter_map(|a| match a.ip() {
            IpAddr::V4(ip) => Some(ip),
            IpAddr::V6(_) => None,
        })
        .collect();
    (!found.is_empty() && found.len() <= 32 && found.iter().all(|ip| is_public(*ip))).then_some(found)
}

pub fn is_public(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    !(a == 0
        || a == 10
        || a == 127
        || a >= 224
        || (a == 100 && (64..128).contains(&b))
        || (a == 169 && b == 254)
        || (a == 172 && (16..32).contains(&b))
        || (a == 192 && b == 168)
        || (a == 192 && b == 0 && (c == 0 || c == 2))
        || (a == 192 && b == 88 && c == 99)
        || (a == 198 && (b == 18 || b == 19))
        || (a == 198 && b == 51 && c == 100)
        || (a == 203 && b == 0 && c == 113))
}

/// A network namespace with one way out. Gone when dropped.
pub struct Namespace {
    pub name: String,
}

const NAME: &str = "pxfetch";
const HOST_SIDE: &str = "pxh0";
const INSIDE: &str = "pxi0";

impl Namespace {
    pub fn create(allow: &[Ipv4Addr]) -> Result<Self> {
        ensure!(
            !allow.is_empty() && allow.iter().all(|ip| is_public(*ip)),
            "nothing to reach"
        );
        let ns = Self { name: NAME.into() };
        ns.clean();
        // The rules first, so nothing is ever open.
        let list = allow.iter().map(ToString::to_string).collect::<Vec<_>>().join(", ");
        nft(&format!(
            "table inet pxfetch {{
  chain forward {{
    type filter hook forward priority -10; policy accept;
    iifname \"{HOST_SIDE}\" ip daddr {{ {list} }} tcp dport 443 accept
    iifname \"{HOST_SIDE}\" drop
    oifname \"{HOST_SIDE}\" ct state established,related accept
    oifname \"{HOST_SIDE}\" drop
  }}
  chain input {{
    type filter hook input priority -10; policy accept;
    iifname \"{HOST_SIDE}\" drop
  }}
  chain out {{
    type nat hook postrouting priority 100; policy accept;
    ip saddr 10.200.77.2 masquerade
  }}
}}
"
        ))?;
        let n = ns.name.as_str();
        ip(&["netns", "add", n])?;
        ip(&[
            "link", "add", HOST_SIDE, "type", "veth", "peer", "name", INSIDE, "netns", n,
        ])?;
        ip(&["addr", "add", "10.200.77.1/30", "dev", HOST_SIDE])?;
        ip(&["link", "set", HOST_SIDE, "up"])?;
        ip(&["-n", n, "addr", "add", "10.200.77.2/30", "dev", INSIDE])?;
        ip(&["-n", n, "link", "set", "lo", "up"])?;
        ip(&["-n", n, "link", "set", INSIDE, "up"])?;
        ip(&["-n", n, "route", "add", "default", "via", "10.200.77.1"])?;
        std::fs::write("/proc/sys/net/ipv4/ip_forward", "1")?;
        Ok(ns)
    }

    pub fn path(&self) -> String {
        format!("/var/run/netns/{}", self.name)
    }

    /// What a crash left behind.
    pub fn sweep() {
        Self { name: NAME.into() }.clean();
    }

    fn clean(&self) {
        for args in [&["link", "del", HOST_SIDE][..], &["netns", "del", &self.name][..]] {
            let _ = Command::new("ip").args(args).stderr(Stdio::null()).status();
        }
        let _ = Command::new("nft")
            .args(["delete", "table", "inet", "pxfetch"])
            .stderr(Stdio::null())
            .status();
    }
}

impl Drop for Namespace {
    fn drop(&mut self) {
        self.clean();
    }
}

fn ip(args: &[&str]) -> Result<()> {
    let out = Command::new("ip").args(args).output().context("start ip")?;
    ensure!(
        out.status.success(),
        "ip {}: {}",
        args.join(" "),
        String::from_utf8_lossy(&out.stderr)
    );
    Ok(())
}

fn nft(rules: &str) -> Result<()> {
    let mut child = Command::new("nft")
        .args(["-f", "-"])
        .stdin(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    child.stdin.take().context("nft's input")?.write_all(rules.as_bytes())?;
    let out = child.wait_with_output()?;
    ensure!(out.status.success(), "nft: {}", String::from_utf8_lossy(&out.stderr));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knows_what_is_public() {
        for ip in [
            "1.1.1.1",
            "140.82.121.3",
            "172.15.0.1",
            "172.32.0.1",
            "100.63.0.1",
            "100.128.0.1",
            "192.167.1.1",
            "223.255.255.1",
        ] {
            assert!(is_public(ip.parse().unwrap()), "{ip}");
        }
        for ip in [
            "0.0.0.0",
            "10.0.0.1",
            "10.77.0.2",
            "127.0.0.1",
            "100.64.0.1",
            "100.127.1.1",
            "169.254.169.254",
            "172.16.0.1",
            "172.31.255.255",
            "192.168.1.1",
            "192.0.0.1",
            "192.0.2.1",
            "198.18.0.1",
            "198.51.100.1",
            "203.0.113.1",
            "224.0.0.1",
            "240.0.0.1",
            "255.255.255.255",
        ] {
            assert!(!is_public(ip.parse().unwrap()), "{ip}");
        }
    }

    #[test]
    fn refuses_hosts_that_are_not_public() {
        for host in [
            "localhost",
            "127.0.0.1",
            "169.254.169.254",
            "10.0.0.1",
            "",
            "no.such.host.invalid",
        ] {
            assert!(public_addresses(host).is_none(), "{host}");
        }
        assert!(Namespace::create(&[]).is_err());
        assert!(Namespace::create(&["10.0.0.1".parse().unwrap()]).is_err());
    }
}
