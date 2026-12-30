use super::*;
use ring::{rand::SystemRandom, signature::KeyPair};

fn fixture() -> Release {
    let names = [
        "RustVault-0.1.12-windows-x64-setup.exe",
        "RustVault-0.1.12-windows-x64-portable.zip",
        SUMS,
        SIGNATURE,
    ];
    Release {
        tag_name: "v0.1.12".into(),
        prerelease: false,
        draft: false,
        assets: names
            .into_iter()
            .map(|name| Asset {
                name: name.into(),
                state: "uploaded".into(),
                size: if name == SIGNATURE { 64 } else { 4 },
                browser_download_url: format!("{DOWNLOAD}/v0.1.12/{name}"),
                digest: Some(format!("sha256:{}", hex::encode(Sha256::digest(b"test")))),
            })
            .collect(),
    }
}

#[test]
fn numeric_version_comparison_and_exact_edition_only() {
    let release = fixture();
    for (portable, suffix) in [(true, "portable.zip"), (false, "setup.exe")] {
        let offer = release.select("0.1.9", portable).unwrap().unwrap();
        assert!(offer.name.ends_with(suffix));
        assert_eq!(offer.info.version, "0.1.12");
    }
    for version in ["0.1.12", "0.1.13", "0.2.0", "1.0.0"] {
        assert!(release.select(version, false).unwrap().is_none());
    }
    let mut old = fixture();
    old.assets.clear();
    assert!(old.select("0.1.12", false).unwrap().is_none());
}

#[test]
fn malformed_unpublished_and_unsigned_releases_cannot_be_installed() {
    for tag in [
        "v0.2.0-rc.1",
        "v0.1.13+build",
        "1.2.3",
        "v1.2.3/../",
        "v0.1",
    ] {
        assert!(stable(tag).is_err());
    }
    for variant in 0..9 {
        let mut r = fixture();
        match variant {
            0 => r.draft = true,
            1 => r.prerelease = true,
            2 => r.assets[0].browser_download_url.push_str("?other"),
            3 => r.assets[0].digest = None,
            4 => r.assets[0].size = MAX_PACKAGE + 1,
            5 => r.assets[0].state = "starter".into(),
            6 => {
                r.assets.pop();
            }
            7 => {
                r.assets.remove(0);
            }
            _ => {
                r.assets[1].name = SUMS.into();
            }
        }
        assert!(r.select("0.1.11", false).is_err(), "variant {variant}");
    }
    assert!(asset_redirect(
        "https://release-assets.githubusercontent.com/file?url=1"
    ));
    for path in [
        "https://release-assets.githubusercontent.com.evil.test/",
        "http://objects.githubusercontent.com/",
        "https://release-assets.githubusercontent.com@evil.test/",
        "https://other.test/file",
    ] {
        assert!(!asset_redirect(path));
    }
}

#[test]
fn publisher_signature_binds_exact_name_version_and_sha256() {
    let offer = fixture().select("0.1.11", true).unwrap().unwrap();
    let rng = SystemRandom::new();
    let alg = &signature::ECDSA_P256_SHA256_FIXED_SIGNING;
    let private = signature::EcdsaKeyPair::generate_pkcs8(alg, &rng).unwrap();
    let key = signature::EcdsaKeyPair::from_pkcs8(alg, private.as_ref(), &rng).unwrap();
    let public = key.public_key().as_ref();
    let sums = format!("{}  {}\n", offer.sha256, offer.name);
    let sign = |s: &str| key.sign(&rng, s.as_bytes()).unwrap();
    let sig = sign(&sums);
    offer
        .verify_sums(sums.as_bytes(), sig.as_ref(), public)
        .unwrap();
    assert_eq!(
        offer.verify_sums(
            sums.as_bytes(),
            sig.as_ref(),
            &hex::decode(PUBLIC_KEY.trim()).unwrap()
        ),
        Err(Error::Signature)
    );
    assert_eq!(
        offer.verify_sums(b"modified", sig.as_ref(), public),
        Err(Error::Signature)
    );
    for other in [
        sums.repeat(2),
        sums.replace("portable.zip", "setup.exe"),
        sums.replace("0.1.12", "0.1.11"),
        sums.replace(&offer.sha256, &"a".repeat(64)),
    ] {
        assert_eq!(
            offer.verify_sums(other.as_bytes(), sign(&other).as_ref(), public),
            Err(Error::Integrity)
        );
    }
    assert!(offer.verified_package(b"test".to_vec()).is_ok());
    for bad in [b"tes".as_slice(), b"TesT", b"test+"] {
        assert!(matches!(
            offer.verified_package(bad.to_vec()),
            Err(Error::Integrity)
        ));
    }
}

#[test]
fn checks_stream_limits_progress_and_cancellation() {
    let active = AtomicBool::new(false);
    let bytes = vec![1; 512 * 1024];
    assert_eq!(
        read_bounded(&bytes[..], 10, &active, |_| {}),
        Err(Error::Integrity)
    );
    let mut steps = vec![];
    let result = read_bounded(&bytes[..], bytes.len() as u64, &active, |n| {
        steps.push(n);
        if n >= 262144 {
            active.store(true, Ordering::Release);
        }
    });
    assert_eq!(result, Err(Error::Cancelled));
    assert_eq!(steps, vec![131072, 262144]);
}

#[test]
#[ignore = "opt-in connectivity check for metadata and the small checksum file"]
fn live_github_metadata() {
    vault_core::tls::ensure_rustls_provider();
    let bytes = fetch(&agent(), API, 1024 * 1024, &AtomicBool::new(false), |_| {}).unwrap();
    let release: Release = serde_json::from_slice(&bytes).unwrap();
    assert!(!release.draft && !release.prerelease);
    let v = stable(&release.tag_name).unwrap();
    let sums = release.asset(SUMS, 16 * 1024).unwrap();
    let actual = fetch(
        &agent(),
        &sums.browser_download_url,
        16 * 1024,
        &AtomicBool::new(false),
        |_| {},
    )
    .unwrap();
    assert_eq!(actual.len() as u64, sums.size);
    assert_eq!(
        sums.digest.as_ref().unwrap(),
        &format!("sha256:{}", hex::encode(Sha256::digest(&actual)))
    );
    for suffix in ["portable.zip", "setup.exe"] {
        let name = format!("RustVault-{v}-windows-x64-{suffix}");
        assert!(release.asset(&name, MAX_PACKAGE).unwrap().digest.is_some());
    }
    println!("Read v{v} with both Windows x64 editions");
}

#[test]
#[ignore = "supply a local distribution prepared with scripts/prepare-update.ps1"]
fn signed_release_files() {
    let dir = std::path::PathBuf::from(std::env::var_os("RUSTVAULT_TEST_RELEASE").unwrap());
    let read = |name: &str| std::fs::read(dir.join(name)).unwrap();
    let key = hex::decode(PUBLIC_KEY.trim()).unwrap();
    for suffix in ["portable.zip", "setup.exe"] {
        let version = env!("CARGO_PKG_VERSION").to_owned();
        let name = format!("RustVault-{version}-windows-x64-{suffix}");
        let data = read(&name);
        let offer = Offer {
            info: Info {
                version,
                size: data.len() as u64,
            },
            name,
            sha256: hex::encode(Sha256::digest(&data)),
        };
        offer
            .verify_sums(&read(SUMS), &read(SIGNATURE), &key)
            .unwrap();
        offer.verified_package(data).unwrap();
    }
}
