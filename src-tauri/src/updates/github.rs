//! Read public releases only. GitHub supplies discovery and transport, never the
//! authority to execute a package. Only the pinned publisher can sign its hash.
use super::{Error, Info, Package, Result};
use ring::signature;
use semver::Version;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    io::Read,
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};
use ureq::Agent;

const API: &str = "https://api.github.com/repos/holydoooge/rust-vault/releases/latest";
const DOWNLOAD: &str = "https://github.com/holydoooge/rust-vault/releases/download";
const SUMS: &str = "SHA256SUMS.txt";
const SIGNATURE: &str = "SHA256SUMS.txt.sig";
const PUBLIC_KEY: &str = include_str!("../../update-public-key.hex");
const MAX_PACKAGE: u64 = 128 * 1024 * 1024;

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    prerelease: bool,
    draft: bool,
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
struct Asset {
    name: String,
    state: String,
    size: u64,
    browser_download_url: String,
    digest: Option<String>,
}

#[derive(Clone)]
pub(super) struct Offer {
    pub info: Info,
    name: String,
    sha256: String,
}

fn stable(tag: &str) -> Result<Version> {
    let version =
        Version::parse(tag.strip_prefix('v').ok_or(Error::Release)?).map_err(|_| Error::Release)?;
    if !version.pre.is_empty() || !version.build.is_empty() {
        return Err(Error::Release);
    }
    Ok(version)
}

impl Release {
    fn asset(&self, name: &str, max_bytes: u64) -> Result<&Asset> {
        let mut matches = self.assets.iter().filter(|a| a.name == name);
        let asset = matches.next().ok_or(Error::Missing)?;
        let expected = format!("{DOWNLOAD}/{}/{name}", self.tag_name);
        if matches.next().is_some()
            || asset.state != "uploaded"
            || !(1..=max_bytes).contains(&asset.size)
            || asset.browser_download_url != expected
        {
            return Err(Error::Release);
        }
        Ok(asset)
    }

    fn select(&self, current: &str, portable: bool) -> Result<Option<Offer>> {
        if self.draft || self.prerelease {
            return Err(Error::Release);
        }
        let latest = stable(&self.tag_name)?;
        if latest <= Version::parse(current).map_err(|_| Error::Release)? {
            // Older releases predate signed updates. Never offer to reinstall or downgrade.
            return Ok(None);
        }
        let edition = if portable {
            "portable.zip"
        } else {
            "setup.exe"
        };
        let name = format!("RustVault-{latest}-windows-x64-{edition}");
        let package = self.asset(&name, MAX_PACKAGE)?;
        self.asset(SUMS, 16 * 1024)?;
        if self.asset(SIGNATURE, 64)?.size != 64 {
            return Err(Error::Signature);
        }
        let sha256 = package
            .digest
            .as_deref()
            .and_then(|s| s.strip_prefix("sha256:"))
            .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
            .ok_or(Error::Release)?
            .to_ascii_lowercase();
        Ok(Some(Offer {
            info: Info {
                version: latest.to_string(),
                size: package.size,
            },
            name,
            sha256,
        }))
    }
}

fn agent() -> Agent {
    Agent::config_builder()
        .user_agent("RustVault-Update")
        .https_only(true)
        .max_redirects(0)
        .http_status_as_error(false)
        .timeout_connect(Some(Duration::from_secs(10)))
        .timeout_per_read(Some(Duration::from_secs(20)))
        .build()
        .into()
}

// Follow a release asset's short-lived signed URL only on GitHub's download hosts.
// Never log response URLs, cookies or response bodies.
fn asset_redirect(url: &str) -> bool {
    url.starts_with("https://release-assets.githubusercontent.com/")
        || url.starts_with("https://objects.githubusercontent.com/")
}

fn fetch(
    agent: &Agent,
    url: &str,
    max: u64,
    cancelled: &AtomicBool,
    mut progress: impl FnMut(u64),
) -> Result<Vec<u8>> {
    let metadata = url == API;
    let timeout = if max <= 1024 * 1024 { 20 } else { 600 };
    let mut next = url.to_owned();
    for hop in 0..=1 {
        if cancelled.load(Ordering::Acquire) {
            return Err(Error::Cancelled);
        }
        let mut response = agent
            .get(&next)
            .header(
                "Accept",
                if metadata {
                    "application/vnd.github+json"
                } else {
                    "application/octet-stream"
                },
            )
            .config()
            .timeout_global(Some(Duration::from_secs(timeout)))
            .build()
            .call()
            .map_err(|_| Error::Network)?;
        match response.status().as_u16() {
            200 => (),
            301 | 302 | 303 | 307 | 308 if !metadata && hop == 0 => {
                next = response
                    .headers()
                    .get("Location")
                    .and_then(|v| v.to_str().ok())
                    .filter(|s| asset_redirect(s))
                    .ok_or(Error::Release)?
                    .to_owned();
                continue;
            }
            403 | 429 => return Err(Error::RateLimit),
            404 => return Err(Error::Missing),
            _ => return Err(Error::Network),
        }
        let body = response.body_mut();
        if body.content_length().is_some_and(|n| n > max) {
            return Err(Error::Integrity);
        }
        return read_bounded(body.as_reader(), max, cancelled, &mut progress);
    }
    Err(Error::Release)
}

fn read_bounded(
    mut reader: impl Read,
    max: u64,
    cancelled: &AtomicBool,
    mut progress: impl FnMut(u64),
) -> Result<Vec<u8>> {
    let mut data = Vec::with_capacity(max.min(256 * 1024) as usize);
    let mut chunk = [0; 32 * 1024];
    let mut reported = 0;
    loop {
        if cancelled.load(Ordering::Acquire) {
            return Err(Error::Cancelled);
        }
        let n = reader.read(&mut chunk).map_err(|_| Error::Network)?;
        if n == 0 {
            return Ok(data);
        }
        if (data.len() + n) as u64 > max {
            return Err(Error::Integrity);
        }
        data.extend_from_slice(&chunk[..n]);
        let received = data.len() as u64;
        if received - reported >= 128 * 1024 || received == max {
            progress(received);
            reported = received;
        }
    }
}

pub(super) fn check(portable: bool, cancelled: &AtomicBool) -> Result<Option<Offer>> {
    let json = fetch(&agent(), API, 1024 * 1024, cancelled, |_| {})?;
    serde_json::from_slice::<Release>(&json)
        .map_err(|_| Error::Release)?
        .select(env!("CARGO_PKG_VERSION"), portable)
}

impl Offer {
    fn verify_sums(&self, sums: &[u8], sig: &[u8], key: &[u8]) -> Result<()> {
        signature::UnparsedPublicKey::new(&signature::ECDSA_P256_SHA256_FIXED, key)
            .verify(sums, sig)
            .map_err(|_| Error::Signature)?;
        let sums = std::str::from_utf8(sums).map_err(|_| Error::Integrity)?;
        // The exact signed filename binds both the version and the launcher edition.
        let mut rows = sums
            .lines()
            .filter_map(|s| s.split_once("  "))
            .filter(|(_, name)| *name == self.name);
        if rows.next().map(|(hash, _)| hash) != Some(self.sha256.as_str()) || rows.next().is_some()
        {
            return Err(Error::Integrity);
        }
        Ok(())
    }

    fn verified_package(&self, bytes: Vec<u8>) -> Result<Package> {
        if bytes.len() as u64 != self.info.size
            || hex::encode(Sha256::digest(&bytes)) != self.sha256
        {
            return Err(Error::Integrity);
        }
        Ok(Package {
            version: self.info.version.clone(),
            bytes,
        })
    }

    pub(super) fn download(
        &self,
        cancelled: &AtomicBool,
        progress: impl FnMut(u64),
    ) -> Result<Package> {
        let agent = agent();
        let url = |file: &str| format!("{DOWNLOAD}/v{}/{file}", self.info.version);
        let sums = fetch(&agent, &url(SUMS), 16 * 1024, cancelled, |_| {})?;
        let sig = fetch(&agent, &url(SIGNATURE), 64, cancelled, |_| {})?;
        let key = hex::decode(PUBLIC_KEY.trim()).map_err(|_| Error::Signature)?;
        self.verify_sums(&sums, &sig, &key)?;
        let bytes = fetch(
            &agent,
            &url(&self.name),
            self.info.size,
            cancelled,
            progress,
        )?;
        self.verified_package(bytes)
    }
}

#[cfg(test)]
mod tests;
