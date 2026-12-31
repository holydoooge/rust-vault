//! Login counters belong to the selected vault, independent of unlocked sessions.
//! Only the desktop counter survives process exit. LAN addresses stay in memory.
use crate::error::{VaultError, VaultResult};
use crate::models::LoginLimit;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::{self, Read};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const THRESHOLD: u8 = 5;
const MAX_FAILURES: u8 = 10;
const RESET_AFTER: Duration = Duration::from_secs(15 * 60);
const DESKTOP_FILE: &str = ".rustvault-login.json";

#[derive(Clone, Copy, Eq, PartialEq, Hash)]
pub(super) enum Origin {
    Desktop,
    #[cfg(feature = "http-server")]
    Lan(std::net::IpAddr),
}

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Failures {
    count: u8,
    last_failure_ms: i64,
    #[serde(skip)]
    started: Option<Instant>,
    #[serde(skip)]
    memory_only: bool,
}

impl Failures {
    fn next(previous: Option<Self>) -> Self {
        Self {
            count: previous.map_or(1, |f| f.count.saturating_add(1).min(MAX_FAILURES)),
            last_failure_ms: Utc::now().timestamp_millis(),
            started: Some(Instant::now()),
            memory_only: false,
        }
    }

    fn status(self) -> Option<LoginLimit> {
        self.at_age(self.started?.elapsed())
    }

    fn at_age(self, age: Duration) -> Option<LoginLimit> {
        if age >= RESET_AFTER {
            return None;
        }
        let delay = if self.count < THRESHOLD {
            0
        } else {
            (10u64 << (self.count - THRESHOLD)).min(300)
        };
        let retry_after_ms = (delay * 1000).saturating_sub(age.as_millis() as u64);
        Some(LoginLimit {
            attempts_left: if retry_after_ms > 0 {
                0
            } else {
                THRESHOLD.saturating_sub(self.count).max(1)
            },
            retry_after_ms,
        })
    }

    // Use wall time only to restore elapsed time after restart. A broken or
    // future timestamp must never strand the owner behind a permanent lock.
    fn read(dir: &Path) -> io::Result<Option<Self>> {
        let path = dir.join(DESKTOP_FILE);
        match fs::symlink_metadata(&path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Ok(m) if m.is_file() && m.len() <= 256 => {}
            _ => return Err(io::ErrorKind::InvalidData.into()),
        }
        let mut stored: Self = serde_json::from_reader(fs::File::open(path)?.take(257))?;
        if !(1..=MAX_FAILURES).contains(&stored.count) {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let age = Utc::now()
            .timestamp_millis()
            .saturating_sub(stored.last_failure_ms);
        if (0..RESET_AFTER.as_millis() as i64).contains(&age) {
            stored.started = Instant::now().checked_sub(Duration::from_millis(age as u64));
        }
        Ok(Some(stored))
    }

    fn write(self, dir: &Path) -> io::Result<()> {
        let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
        serde_json::to_writer(tmp.as_file_mut(), &self)?;
        tmp.as_file().sync_all()?;
        tmp.persist(dir.join(DESKTOP_FILE))?;
        Ok(())
    }
}

#[derive(Default)]
pub(super) struct LoginLimits(Mutex<HashMap<Origin, Failures>>);

impl LoginLimits {
    // A successful login in another desktop instance removes the record.
    // Keep the monotonic timer for an unchanged record, and keep enforcing
    // any local failure we couldn't persist on a read-only or full volume.
    fn desktop_record(&self, dir: &Path) -> (Option<Failures>, io::Result<bool>) {
        let stored = Failures::read(dir);
        let cached = self.0.lock().unwrap().get(&Origin::Desktop).copied();
        let current = match (cached, &stored) {
            (Some(old), Ok(Some(f)))
                if old.last_failure_ms == f.last_failure_ms && old.count == f.count =>
            {
                Some(old)
            }
            (Some(old), Ok(Some(f))) if f.last_failure_ms > old.last_failure_ms => Some(*f),
            (Some(old), _) if old.memory_only => Some(old),
            (_, Ok(record)) => *record,
            (_, Err(_)) => cached,
        };
        (current, stored.map(|f| f.is_some()))
    }

    pub(super) fn desktop_status(&self, dir: &Path) -> Option<LoginLimit> {
        self.desktop_record(dir).0.and_then(Failures::status)
    }

    pub(super) fn status(&self, origin: Origin) -> Option<LoginLimit> {
        self.0.lock().unwrap().get(&origin).and_then(|f| f.status())
    }

    pub(super) fn check(limit: Option<LoginLimit>) -> VaultResult<()> {
        if let Some(limit) = limit {
            if limit.retry_after_ms > 0 {
                return Err(VaultError::TooManyAttempts(
                    limit.retry_after_ms.div_ceil(1000),
                ));
            }
        }
        Ok(())
    }

    pub(super) fn attempt(self: &Arc<Self>, origin: Origin) -> Attempt {
        Attempt {
            limits: self.clone(),
            origin,
        }
    }

    pub(super) fn reset(&self, dir: &Path) {
        self.0.lock().unwrap().clear();
        if let Ok(Some(_)) = Failures::read(dir) {
            let _ = fs::remove_file(dir.join(DESKTOP_FILE));
        }
    }
}

#[derive(Clone)]
pub(super) struct Attempt {
    limits: Arc<LoginLimits>,
    origin: Origin,
}

impl Attempt {
    /// Runs inside the same blocking job and directory lock as verification.
    /// Client disconnects cannot drop a pending failure, and queued requests
    /// must re-check the cooldown before doing any expensive password work.
    pub(super) fn verify<T>(
        &self,
        dir: &Path,
        check: impl FnOnce() -> VaultResult<T>,
    ) -> VaultResult<T> {
        let desktop = self.origin == Origin::Desktop;
        let (previous, stored) = if desktop {
            self.limits.desktop_record(dir)
        } else {
            (
                self.limits.0.lock().unwrap().get(&self.origin).copied(),
                Ok(false),
            )
        };
        let previous = previous.filter(|f| f.status().is_some());
        LoginLimits::check(previous.and_then(Failures::status))?;
        match check() {
            Err(VaultError::InvalidPassword) => {
                let mut next = Failures::next(previous);
                if desktop && (stored.is_err() || next.write(dir).is_err()) {
                    next.memory_only = true;
                    tracing::warn!("Desktop login counter is available in memory only");
                }
                let mut entries = self.limits.0.lock().unwrap();
                entries.retain(|_, f| f.status().is_some());
                entries.insert(self.origin, next);
                Err(VaultError::InvalidPassword)
            }
            Ok(value) => {
                self.limits.0.lock().unwrap().remove(&self.origin);
                if let Ok(true) = stored {
                    let _ = fs::remove_file(dir.join(DESKTOP_FILE));
                }
                Ok(value)
            }
            Err(other) => Err(other),
        }
    }
}

#[cfg(test)]
mod tests;
