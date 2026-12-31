//! The decrypted store has one writer. Desktop and LAN callers get distinct,
//! revocable handles to it. Only the last client releases the store's keys.
use super::{parse_user_agent_device, LanSession, Origin, VaultManager, VaultState};
use crate::crypto::random_token_hex;
use crate::error::{VaultError, VaultResult};
use crate::models::VaultStatus;
use chrono::Utc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLockReadGuard, RwLockWriteGuard};
use std::time::{Duration, Instant};

#[derive(Debug, Default)]
pub(super) struct ClientSession {
    last_activity: Mutex<Option<Instant>>,
    // Local to this grant. Locking one client must not abort another's upload.
    pub(super) epoch: AtomicU64,
}

impl ClientSession {
    pub(super) fn start(&self) {
        *self.last_activity.lock().unwrap() = Some(Instant::now());
    }

    fn end(&self) {
        *self.last_activity.lock().unwrap() = None;
        self.epoch.fetch_add(1, Ordering::SeqCst);
    }

    fn active(&self, timeout: Duration) -> bool {
        self.last_activity
            .lock()
            .unwrap()
            .is_some_and(|last| timeout.is_zero() || last.elapsed() < timeout)
    }

    // Polls and failed requests must not resurrect an expired session, even
    // during the gap between the deadline and the watchdog's next tick.
    pub(super) fn touch(&self, timeout: Duration) -> bool {
        let mut activity = self.last_activity.lock().unwrap();
        let Some(last) = activity.as_mut() else {
            return false;
        };
        if !timeout.is_zero() && last.elapsed() >= timeout {
            return false;
        }
        *last = Instant::now();
        true
    }

    fn remaining(&self, timeout: Duration) -> Option<u64> {
        if timeout.is_zero() {
            return None;
        }
        self.last_activity
            .lock()
            .unwrap()
            .map(|last| timeout.as_secs().saturating_sub(last.elapsed().as_secs()))
    }
}

impl VaultManager {
    pub(super) fn idle_timeout(&self) -> Duration {
        Duration::from_secs(
            self.shared
                .config
                .read()
                .unwrap()
                .idle_lock_minutes
                .saturating_mul(60),
        )
    }

    pub(super) fn has_access(&self) -> bool {
        self.client.active(self.idle_timeout())
    }

    // Check access with the same storage lock used by every revocation. An
    // in-flight request must re-check its own grant before committing a write.
    pub(super) fn read_state(&self) -> VaultResult<RwLockReadGuard<'_, VaultState>> {
        let state = self.shared.state.read().unwrap();
        if !self.has_access() || !matches!(*state, VaultState::Unlocked { .. }) {
            return Err(VaultError::Locked);
        }
        Ok(state)
    }

    pub(super) fn write_state(&self) -> VaultResult<RwLockWriteGuard<'_, VaultState>> {
        let state = self.shared.state.write().unwrap();
        if !self.has_access() || !matches!(*state, VaultState::Unlocked { .. }) {
            return Err(VaultError::Locked);
        }
        // A request may have passed HTTP validation before a long upload or
        // while waiting for the writer. Recheck policy at the commit boundary.
        if !Arc::ptr_eq(&self.client, &self.shared.desktop)
            && self.shared.config.read().unwrap().lan_read_only
        {
            return Err(VaultError::Forbidden("当前局域网服务为只读模式".into()));
        }
        Ok(state)
    }

    pub fn touch_activity(&self) {
        self.client.touch(self.idle_timeout());
    }

    pub fn idle_remaining_secs(&self) -> Option<u64> {
        self.client.remaining(self.idle_timeout())
    }

    /// Check an outstanding media or clipboard operation against the session
    /// that started it. A new unlock never reauthorizes an old operation.
    pub fn session_guard(&self) -> impl Fn() -> bool + Clone + Send + Sync + 'static {
        self.stream_guard(false)
    }

    #[cfg(feature = "http-server")]
    pub(crate) fn same_session(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.client, &other.client)
    }

    pub(crate) fn stream_guard(
        &self,
        download: bool,
    ) -> impl Fn() -> bool + Clone + Send + Sync + 'static {
        let client = self.client.clone();
        let epoch = self.current_session_epoch();
        let granted = self.has_access();
        let shared = Arc::clone(&self.shared);
        move || {
            let config = shared.config.read().unwrap();
            if download && config.lan_read_only {
                return false;
            }
            let timeout = Duration::from_secs(config.idle_lock_minutes.saturating_mul(60));
            drop(config);
            granted && client.active(timeout) && client.epoch.load(Ordering::SeqCst) == epoch
        }
    }

    /// A cold login loads keys and the index once. Subsequent clients still
    /// verify the password, but never overwrite the live index or reset its jobs.
    async fn with_password<T>(
        &self,
        password: &str,
        origin: Origin,
        grant: impl FnOnce() -> T,
    ) -> VaultResult<T> {
        self.check_and_enforce_idle_lock();
        let lan = origin != Origin::Desktop;
        let generation = if lan {
            &self.shared.lan_epoch
        } else {
            &self.shared.desktop.epoch
        };
        let before = generation.load(Ordering::SeqCst);
        let _io = self.shared.io_mutex.lock().await;
        let allowed = || {
            generation.load(Ordering::SeqCst) == before
                && (!lan
                    || self.config().allow_lan_unlock
                    || self.shared.desktop.active(self.idle_timeout()))
        };
        let (dir, meta, cold, attempt) = {
            let st = self.shared.state.read().unwrap();
            if !allowed() {
                return Err(VaultError::Locked);
            }
            let (meta, cold) = match &*st {
                VaultState::Uninitialized => return Err(VaultError::Uninitialized),
                VaultState::HeaderMissing => {
                    return Err(VaultError::Crypto(
                        "vault.meta.json 已缺失，请使用离线 .rvkey 应急恢复文件重建保险箱头".into(),
                    ))
                }
                VaultState::Locked(meta) => (meta, true),
                VaultState::Unlocked { meta, .. } => (meta, false),
            };
            let limits = self.shared.login_limits.read().unwrap();
            if lan {
                super::LoginLimits::check(limits.status(origin))?;
            }
            (
                self.vault_dir(),
                meta.as_ref().clone(),
                cold,
                limits.attempt(origin),
            )
        };
        if !cold {
            if !Self::verify_password_for(
                password,
                dir.clone(),
                meta.clone(),
                Some(attempt.clone()),
            )
            .await?
            {
                return Err(VaultError::InvalidPassword);
            }
            // Hold a read lock through the grant. Client revocation and store
            // teardown both require the write lock.
            let st = self.shared.state.read().unwrap();
            if !allowed() {
                return Err(VaultError::Locked);
            }
            match &*st {
                VaultState::Unlocked { .. } => return Ok(grant()),
                // The other client signed out during verification. The index
                // was released, so reopen it for this independent login.
                VaultState::Locked(_) => {}
                _ => return Err(VaultError::Locked),
            }
        }

        let (opened, notice, warning) = Self::load_vault(password, dir, meta, attempt).await?;
        let mut st = self.shared.state.write().unwrap();
        if !allowed() || !matches!(*st, VaultState::Locked(_)) {
            return Err(VaultError::Locked);
        }
        if let Some(n) = notice {
            *self.shared.recovery_notice.write().unwrap() = Some(n);
        }
        *self.shared.backup_warning.write().unwrap() = warning;
        *st = opened;
        Ok(grant())
    }

    pub async fn unlock(&self, password: &str) -> VaultResult<VaultStatus> {
        self.with_password(password, Origin::Desktop, || self.shared.desktop.start())
            .await?;
        Ok(self.status())
    }

    #[cfg(feature = "http-server")]
    pub(crate) async fn login_lan(
        &self,
        password: &str,
        ip: std::net::IpAddr,
        user_agent: String,
    ) -> VaultResult<String> {
        self.with_password(password, Origin::Lan(ip), || {
            self.insert_lan_session(ip.to_string(), user_agent)
        })
        .await
    }

    /// Keep the existing trusted embedding API only for the unlocked desktop.
    pub fn create_lan_session(&self, client_ip: String) -> String {
        self.create_lan_session_with_meta(client_ip, String::new())
    }

    pub fn create_lan_session_with_meta(&self, client_ip: String, user_agent: String) -> String {
        if !Arc::ptr_eq(&self.client, &self.shared.desktop) {
            return String::new();
        }
        let Ok(_state) = self.read_state() else {
            return String::new();
        };
        self.insert_lan_session(client_ip, user_agent)
    }

    fn insert_lan_session(&self, client_ip: String, user_agent: String) -> String {
        let client = Arc::new(ClientSession::default());
        client.start();
        let token = random_token_hex(32);
        let session_id = format!("S-{}", random_token_hex(4).to_ascii_uppercase());
        let clean_ua: String = user_agent.trim().chars().take(256).collect();
        let (device_label, device_kind) = parse_user_agent_device(&clean_ua);
        let now = Instant::now();
        let now_utc = Utc::now();
        self.shared.sessions.write().unwrap().insert(
            token.clone(),
            LanSession {
                client,
                session_id,
                client_ip,
                user_agent: clean_ua,
                device_label,
                device_kind,
                seen_cookie: false,
                seen_bearer: false,
                created_at_utc: now_utc,
                last_seen_utc: now_utc,
                created_at: now,
                last_seen: now,
                request_count: 1,
            },
        );
        token
    }

    pub fn validate_lan_session(&self, token: &str) -> bool {
        self.validate_lan_session_with_meta(token, None, true)
    }

    pub fn validate_lan_session_with_meta(
        &self,
        token: &str,
        user_agent: Option<&str>,
        via_cookie: bool,
    ) -> bool {
        self.lan_client(token, user_agent, via_cookie, true)
            .is_some()
    }

    pub(crate) fn lan_client(
        &self,
        token: &str,
        user_agent: Option<&str>,
        via_cookie: bool,
        activity: bool,
    ) -> Option<Arc<Self>> {
        let timeout = self.idle_timeout();
        let mut sessions = self.shared.sessions.write().unwrap();
        let sess = sessions.get_mut(token)?;
        if activity {
            if !sess.client.touch(timeout) {
                return None;
            }
            sess.last_seen = Instant::now();
            sess.last_seen_utc = Utc::now();
            sess.request_count = sess.request_count.saturating_add(1);
        } else if !sess.client.active(timeout) {
            return None;
        }
        sess.seen_cookie |= via_cookie;
        sess.seen_bearer |= !via_cookie;
        if sess.user_agent.is_empty() {
            if let Some(ua) = user_agent {
                let clean: String = ua.trim().chars().take(256).collect();
                (sess.device_label, sess.device_kind) = parse_user_agent_device(&clean);
                sess.user_agent = clean;
            }
        }
        Some(Arc::new(Self {
            shared: self.shared.clone(),
            client: sess.client.clone(),
        }))
    }

    fn notify_desktop_locked(&self) {
        let hook = self.shared.on_lock_hook.read().unwrap().clone();
        if let Some(cb) = hook {
            cb();
        }
    }

    fn end_desktop_locked(&self) {
        self.shared.desktop.end();
        self.cancel_health_check();
        self.stop_duplicate_job(&self.shared.desktop);
        self.shared
            .stream_tickets
            .write()
            .unwrap()
            .retain(|_, ticket| ticket.lan_session_token.is_some());
    }

    /// Called with the state write lock, before any new session can start.
    fn end_lan_where(&self, mut matches: impl FnMut(&str, &LanSession) -> bool) -> bool {
        let mut sessions = self.shared.sessions.write().unwrap();
        let old_len = sessions.len();
        sessions.retain(|token, session| {
            if !matches(token, session) {
                return true;
            }
            session.client.end();
            self.stop_duplicate_job(&session.client);
            false
        });
        if sessions.len() == old_len {
            return false;
        }
        self.shared
            .stream_tickets
            .write()
            .unwrap()
            .retain(|_, ticket| {
                ticket
                    .lan_session_token
                    .as_ref()
                    .is_none_or(|k| sessions.contains_key(k))
            });
        true
    }

    pub(super) fn invalidate_lan_locked(&self) {
        self.shared.lan_epoch.fetch_add(1, Ordering::SeqCst);
        self.end_lan_where(|_, _| true);
    }

    pub(super) fn release_if_unused(&self, st: &mut VaultState) {
        if self.shared.desktop.active(Duration::ZERO)
            || !self.shared.sessions.read().unwrap().is_empty()
        {
            return;
        }
        if let VaultState::Unlocked { meta, .. } = st {
            *st = VaultState::Locked(meta.clone());
            self.shared.store_epoch.fetch_add(1, Ordering::Relaxed);
            self.shared.stream_tickets.write().unwrap().clear();
            self.shared.audio_no_cover_cache.write().unwrap().clear();
            *self.shared.listing_cache.write().unwrap() = None;
            self.shared.media_engine.clear_all();
        }
    }

    pub(super) fn close_all_locked(&self, state: &mut VaultState) {
        self.end_desktop_locked();
        self.invalidate_lan_locked();
        self.release_if_unused(state);
    }

    /// Global teardown for switching vaults or exiting the process.
    pub fn lock(&self) {
        let mut state = self.shared.state.write().unwrap();
        self.close_all_locked(&mut state);
        drop(state);
        self.notify_desktop_locked();
    }

    /// Ordinary desktop and tray locks leave active browser sessions alone.
    pub fn lock_desktop(&self) {
        let mut state = self.shared.state.write().unwrap();
        self.end_desktop_locked();
        self.release_if_unused(&mut state);
        drop(state);
        self.notify_desktop_locked();
    }

    pub fn revoke_lan_session(&self, token: &str) {
        let mut state = self.shared.state.write().unwrap();
        self.end_lan_where(|key, _| key == token);
        self.release_if_unused(&mut state);
    }

    pub fn revoke_lan_session_by_id(&self, session_id: &str) -> bool {
        let mut state = self.shared.state.write().unwrap();
        let found = self.end_lan_where(|_, s| s.session_id == session_id);
        self.release_if_unused(&mut state);
        found
    }

    pub fn revoke_all_lan_sessions(&self) {
        let mut state = self.shared.state.write().unwrap();
        self.invalidate_lan_locked();
        self.release_if_unused(&mut state);
    }

    pub fn check_and_enforce_idle_lock(&self) -> bool {
        let timeout = self.idle_timeout();
        if timeout.is_zero() {
            return false;
        }
        let mut state = self.shared.state.write().unwrap();
        let desktop_expired = self.shared.desktop.remaining(timeout) == Some(0);
        if desktop_expired {
            self.end_desktop_locked();
        }
        let web_expired = self.end_lan_where(|_, s| !s.client.active(timeout));
        self.release_if_unused(&mut state);
        drop(state);
        if desktop_expired {
            self.notify_desktop_locked();
        }
        desktop_expired || web_expired
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{KdfParams, VaultConfig, VaultLockState};

    fn backdate(client: &ClientSession, secs: u64) {
        *client.last_activity.lock().unwrap() = Some(Instant::now() - Duration::from_secs(secs));
    }

    #[tokio::test]
    async fn independent_idle_clocks_and_last_client_teardown() {
        let dir = tempfile::tempdir().unwrap();
        let pc = VaultManager::new(dir.path().to_owned()).unwrap();
        pc.set_kdf_override(KdfParams {
            algorithm: "argon2id".into(),
            m_cost_kib: 8192,
            t_cost: 1,
            p_cost: 1,
        });
        pc.init_vault("test-session").await.unwrap();
        pc.update_config(VaultConfig {
            idle_lock_minutes: 1,
            ..Default::default()
        })
        .unwrap();
        let file = pc
            .create_text_file("sample.txt", None, "sample")
            .await
            .unwrap();
        let desktop_ticket = pc.issue_stream_ticket(&file.id).unwrap();
        let original_access = pc.session_guard();
        assert!(original_access());
        let a = pc.create_lan_session("a".into());
        let b = pc.create_lan_session("b".into());
        let phone = pc.lan_client(&a, None, true, false).unwrap();
        let other = pc.lan_client(&b, None, true, false).unwrap();
        let ticket = phone.issue_lan_stream_ticket(&file.id, &a).unwrap();
        let hooks = Arc::new(AtomicU64::new(0));
        let count = hooks.clone();
        pc.set_on_lock_hook(move || {
            count.fetch_add(1, Ordering::Relaxed);
        });

        backdate(&pc.client, 45);
        backdate(&phone.client, 33);
        backdate(&other.client, 27);
        // Browser status checks and file reads never refresh another client.
        for _ in 0..3 {
            assert!(pc.lan_client(&a, None, true, false).is_some());
            assert!(phone.idle_remaining_secs().unwrap() <= 27);
        }
        assert_eq!(phone.read_text_file(&file.id).await.unwrap(), "sample");
        assert!(phone.idle_remaining_secs().unwrap() >= 58);
        assert!(pc.idle_remaining_secs().unwrap() <= 15);
        assert!(other.idle_remaining_secs().unwrap() <= 33);

        backdate(&pc.client, 61);
        // Fail closed even before the watchdog, including APIs that touch first.
        assert!(!pc.validate_stream_ticket(&desktop_ticket, &file.id));
        assert!(pc.get_file_entry(&file.id).is_err());
        assert!(pc.check_and_enforce_idle_lock());
        assert_eq!(hooks.load(Ordering::Relaxed), 1);
        assert_eq!(pc.status().state, VaultLockState::Locked);
        assert_eq!(pc.active_lan_session_count(), 2);
        assert!(pc.validate_lan_stream_ticket(&ticket, &file.id));

        backdate(&other.client, 61);
        assert!(!pc.validate_lan_session(&b));
        assert!(pc.check_and_enforce_idle_lock());
        assert_eq!(pc.active_lan_session_count(), 1);
        assert!(other.list_contents(None, None, None).is_err());
        assert!(phone.list_contents(None, None, None).is_ok());
        assert_eq!(hooks.load(Ordering::Relaxed), 1);

        backdate(&phone.client, 61);
        assert!(pc.check_and_enforce_idle_lock());
        assert!(matches!(
            *pc.shared.state.read().unwrap(),
            VaultState::Locked(_)
        ));
        assert!(pc.shared.stream_tickets.read().unwrap().is_empty());
        assert!(pc.shared.listing_cache.read().unwrap().is_none());
        pc.unlock("test-session").await.unwrap();
        assert!(!original_access());
        assert!(!pc.validate_stream_ticket(&desktop_ticket, &file.id));
        assert!(!pc.validate_lan_stream_ticket(&ticket, &file.id));
        assert!(phone.create_folder("stale", None).await.is_err());
        assert_eq!(pc.read_text_file(&file.id).await.unwrap(), "sample");
    }

    #[tokio::test]
    async fn increasing_idle_time_does_not_reactivate_expired_browsers() {
        let dir = tempfile::tempdir().unwrap();
        let pc = VaultManager::new(dir.path().to_owned()).unwrap();
        pc.set_kdf_override(KdfParams {
            algorithm: "argon2id".into(),
            m_cost_kib: 8192,
            t_cost: 1,
            p_cost: 1,
        });
        pc.init_vault("test-session").await.unwrap();
        let key = pc.create_lan_session("test".into());
        let web = pc.lan_client(&key, None, true, false).unwrap();
        backdate(&web.client, pc.idle_timeout().as_secs() + 1);
        pc.update_config(VaultConfig {
            idle_lock_minutes: 0,
            ..pc.config()
        })
        .unwrap();
        assert!(!web.is_unlocked());
        assert!(!pc.validate_lan_session(&key));
        assert_eq!(pc.idle_remaining_secs(), None);
        assert!(pc.is_unlocked());
    }

    #[tokio::test]
    async fn pending_upload_checks_owner_and_read_only_policy_at_commit() {
        let dir = tempfile::tempdir().unwrap();
        let pc = VaultManager::new(dir.path().to_owned()).unwrap();
        pc.set_kdf_override(KdfParams {
            algorithm: "argon2id".into(),
            m_cost_kib: 8192,
            t_cost: 1,
            p_cost: 1,
        });
        pc.init_vault("test-session").await.unwrap();
        let token = pc.create_lan_session("a".into());
        let web = pc.lan_client(&token, None, true, false).unwrap();
        struct Paused {
            ready: Option<tokio::sync::oneshot::Sender<()>>,
            resume: std::sync::mpsc::Receiver<()>,
        }
        impl std::io::Read for Paused {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                let Some(ready) = self.ready.take() else {
                    return Ok(0);
                };
                ready.send(()).unwrap();
                self.resume.recv_timeout(Duration::from_secs(5)).unwrap();
                buf[0] = 23;
                Ok(1)
            }
        }
        for index in 0..3 {
            let (ready, started) = tokio::sync::oneshot::channel();
            let (resume, rx) = std::sync::mpsc::channel();
            let client = web.clone();
            let task = tokio::spawn(async move {
                let reader = Paused {
                    ready: Some(ready),
                    resume: rx,
                };
                client
                    .import_from_reader(reader, &format!("part-{index}.bin"), None, None)
                    .await
            });
            tokio::time::timeout(Duration::from_secs(5), started)
                .await
                .unwrap()
                .unwrap();
            match index {
                0 => pc.lock_desktop(),
                1 => {
                    let mut cfg = pc.config();
                    cfg.lan_read_only = true;
                    pc.update_config(cfg).unwrap();
                }
                _ => pc.revoke_lan_session(&token),
            }
            resume.send(()).unwrap();
            let result = task.await.unwrap();
            match index {
                0 => {
                    result.unwrap();
                    pc.unlock("test-session").await.unwrap();
                }
                1 => {
                    assert!(matches!(result, Err(VaultError::Forbidden(_))));
                    assert!(web.is_unlocked());
                    let mut cfg = pc.config();
                    cfg.lan_read_only = false;
                    pc.update_config(cfg).unwrap();
                }
                _ => assert!(result.is_err()),
            }
        }
        assert!(pc.is_unlocked());
        assert_eq!(pc.list_contents(None, None, None).unwrap().files.len(), 1);
    }
}
