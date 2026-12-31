use super::*;
use crate::models::{KdfParams, VaultLockState};
use crate::vault::VaultManager;

const PASSWORD: &str = "Login Test Fixture 123";

async fn fixture(dir: &Path) -> Arc<VaultManager> {
    let vault = VaultManager::new(dir.to_owned()).unwrap();
    vault.set_kdf_override(KdfParams {
        m_cost_kib: 8192,
        t_cost: 1,
        p_cost: 1,
        ..Default::default()
    });
    vault.init_vault(PASSWORD).await.unwrap();
    vault
}

#[test]
fn delays_double_to_five_minutes_then_reset_after_quiet_period() {
    let mut prev = None;
    for (i, seconds) in [0, 0, 0, 0, 10, 20, 40, 80, 160, 300, 300]
        .into_iter()
        .enumerate()
    {
        let f = Failures::next(prev);
        let status = f.at_age(Duration::ZERO).unwrap();
        assert_eq!(status.retry_after_ms, seconds * 1000);
        assert_eq!(status.attempts_left, 4u8.saturating_sub(i as u8));
        if seconds > 0 {
            let end = Duration::from_secs(seconds);
            assert_eq!(
                f.at_age(end - Duration::from_millis(1))
                    .unwrap()
                    .retry_after_ms,
                1
            );
            assert_eq!(
                f.at_age(end).unwrap(),
                LoginLimit {
                    attempts_left: 1,
                    retry_after_ms: 0
                }
            );
        }
        assert_eq!(f.at_age(RESET_AFTER), None);
        prev = Some(f);
    }
}

#[tokio::test]
async fn queued_desktop_logins_share_a_budget_and_restore_after_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let vault = fixture(dir.path()).await;
    let file = vault
        .create_text_file("sample.txt", None, "unchanged")
        .await
        .unwrap();
    vault.lock();
    let path = dir.path().join(DESKTOP_FILE);
    let mut concurrent = tokio::task::JoinSet::new();
    for _ in 0..8 {
        let vault = vault.clone();
        concurrent.spawn(async move { vault.unlock("incorrect").await });
    }
    let mut checked = 0;
    while let Some(res) = concurrent.join_next().await {
        match res.unwrap() {
            Err(VaultError::InvalidPassword) => checked += 1,
            Err(VaultError::TooManyAttempts(1..=10)) => {}
            other => panic!("unexpected login result {other:?}"),
        }
    }
    assert_eq!(checked, 5);
    let stored = fs::read(&path).unwrap();
    let json: serde_json::Value = serde_json::from_slice(&stored).unwrap();
    assert_eq!(json.as_object().unwrap().len(), 2);
    assert_eq!(json["count"], 5);
    assert!(json["last_failure_ms"].is_number());

    let other = tempfile::tempdir().unwrap();
    vault.reload_directory(other.path().to_owned()).unwrap();
    assert_eq!(vault.status().login_limit, None);
    vault.reload_directory(dir.path().to_owned()).unwrap();
    assert!(vault.status().login_limit.unwrap().retry_after_ms > 0);
    drop(vault);
    let reopened = VaultManager::new(dir.path().to_owned()).unwrap();
    assert!(matches!(
        reopened.unlock(PASSWORD).await,
        Err(VaultError::TooManyAttempts(1..=10))
    ));
    assert_eq!(fs::read(&path).unwrap(), stored);
    assert_eq!(reopened.status().state, VaultLockState::Locked);
    assert!(reopened.read_text_file(&file.id).await.is_err());

    // Simulate elapsed time without making the test wait for a real cooldown.
    let mut elapsed = Failures::read(dir.path()).unwrap().unwrap();
    elapsed.last_failure_ms -= 11_000;
    elapsed.write(dir.path()).unwrap();
    reopened.reload_directory(dir.path().to_owned()).unwrap();
    assert!(matches!(
        reopened.unlock("incorrect").await,
        Err(VaultError::InvalidPassword)
    ));
    assert!(reopened.desktop_login_limit().unwrap().retry_after_ms > 10_000);
    elapsed.last_failure_ms -= 20_000;
    elapsed.write(dir.path()).unwrap();
    reopened.reload_directory(dir.path().to_owned()).unwrap();
    reopened.unlock(PASSWORD).await.unwrap();
    assert!(!path.exists());
    assert_eq!(
        reopened.read_text_file(&file.id).await.unwrap(),
        "unchanged"
    );
    reopened.lock();
    reopened.unlock("incorrect").await.unwrap_err();
    assert_eq!(reopened.desktop_login_limit().unwrap().attempts_left, 4);
}

#[tokio::test]
async fn second_desktop_observes_a_shared_counter_and_success_reset() {
    let dir = tempfile::tempdir().unwrap();
    let first = fixture(dir.path()).await;
    first.lock();
    let second = VaultManager::new(dir.path().to_owned()).unwrap();
    for _ in 0..4 {
        first.unlock("incorrect").await.unwrap_err();
    }
    assert_eq!(second.desktop_login_limit().unwrap().attempts_left, 1);
    second.unlock(PASSWORD).await.unwrap();
    assert_eq!(first.desktop_login_limit(), None);
    first.unlock("incorrect").await.unwrap_err();
    assert_eq!(first.desktop_login_limit().unwrap().attempts_left, 4);
    second.lock();
    for _ in 0..4 {
        second.unlock("incorrect").await.unwrap_err();
    }
    assert!(matches!(
        first.unlock(PASSWORD).await,
        Err(VaultError::TooManyAttempts(_))
    ));
}

#[tokio::test]
async fn recovery_remains_available_and_resets_the_old_cooldown() {
    let dir = tempfile::tempdir().unwrap();
    let vault = fixture(dir.path()).await;
    let key = vault.generate_recovery_key().await.unwrap();
    vault.lock();
    for _ in 0..5 {
        vault.unlock("incorrect").await.unwrap_err();
    }
    assert!(vault.desktop_login_limit().unwrap().retry_after_ms > 0);
    assert!(vault
        .reset_password_with_recovery("invalid", "new password", None)
        .await
        .is_err());
    assert!(vault.desktop_login_limit().unwrap().retry_after_ms > 0);
    vault
        .reset_password_with_recovery(&key.recovery_key, "new password", None)
        .await
        .unwrap();
    assert!(!dir.path().join(DESKTOP_FILE).exists());
    vault.lock();
    vault.unlock("new password").await.unwrap();
}

#[test]
fn auxiliary_file_errors_cannot_replace_other_files_or_disable_in_memory_limits() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join(DESKTOP_FILE);
    fs::write(&path, b"unknown format").unwrap();
    let limits = Arc::new(LoginLimits::default());
    let attempt = limits.attempt(Origin::Desktop);
    let refused = || Err::<(), _>(VaultError::InvalidPassword);
    let fail = || Err::<(), _>(VaultError::Locked);
    assert!(attempt.verify(dir.path(), fail).is_err());
    assert_eq!(limits.status(Origin::Desktop), None);
    for _ in 0..5 {
        attempt.verify(dir.path(), refused).unwrap_err();
    }
    assert!(matches!(
        attempt.verify(dir.path(), || Ok(())),
        Err(VaultError::TooManyAttempts(_))
    ));
    assert_eq!(fs::read(&path).unwrap(), b"unknown format");
    for stamp in [i64::MAX, i64::MIN, 0] {
        Failures {
            count: 10,
            last_failure_ms: stamp,
            started: None,
            memory_only: false,
        }
        .write(dir.path())
        .unwrap();
        assert_eq!(LoginLimits::default().desktop_status(dir.path()), None);
    }
}

#[cfg(feature = "http-server")]
#[tokio::test]
async fn warm_vault_does_not_share_counters_or_unlock_grants_between_clients() {
    let dir = tempfile::tempdir().unwrap();
    let vault = fixture(dir.path()).await;
    let ip = "192.0.2.11".parse().unwrap();
    let other = "192.0.2.12".parse().unwrap();
    let token = vault.login_lan(PASSWORD, ip, String::new()).await.unwrap();
    vault.lock_desktop();
    vault
        .update_config(crate::models::VaultConfig {
            allow_lan_unlock: true,
            ..vault.config()
        })
        .unwrap();
    for _ in 0..5 {
        vault.unlock("incorrect").await.unwrap_err();
    }
    assert!(matches!(
        vault.unlock(PASSWORD).await,
        Err(VaultError::TooManyAttempts(_))
    ));
    assert!(vault.validate_lan_session(&token));
    assert_eq!(vault.lan_login_limit(ip), None);
    let mut jobs = tokio::task::JoinSet::new();
    for _ in 0..7 {
        let v = vault.clone();
        jobs.spawn(async move { v.login_lan("incorrect", ip, String::new()).await });
    }
    let mut blocked = 0;
    while let Some(job) = jobs.join_next().await {
        if matches!(job.unwrap(), Err(VaultError::TooManyAttempts(_))) {
            blocked += 1;
        }
    }
    assert_eq!(blocked, 2);
    assert!(vault.lan_login_limit(ip).unwrap().retry_after_ms > 0);
    assert!(vault
        .login_lan(PASSWORD, other, String::new())
        .await
        .is_ok());
    assert!(vault.lan_login_limit(ip).unwrap().retry_after_ms > 0);
    assert!(vault.desktop_login_limit().unwrap().retry_after_ms > 0);
    assert!(!vault.is_unlocked());
    assert!(vault.validate_lan_session(&token));
}
