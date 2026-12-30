use crate::error::{VaultError, VaultResult};
use crate::models::LanEndpointInfo;
use axum_server::tls_rustls::RustlsConfig;
use rcgen::{CertificateParams, DistinguishedName, DnType, KeyPair, PKCS_ECDSA_P256_SHA256};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, UdpSocket};
use std::path::{Path, PathBuf};
use std::sync::Once;

static RUSTLS_INIT: Once = Once::new();

pub fn ensure_rustls_provider() {
    RUSTLS_INIT.call_once(|| {
        // Deliberately use the pure-C/asm `ring` provider so Windows builds require no CMake/NASM.
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
}

#[derive(Debug, Clone)]
pub struct TlsCertInfo {
    pub cert_path: PathBuf,
    pub key_path: PathBuf,
    pub fingerprint_sha256: String,
    pub lan_ips: Vec<String>,
}

/// Probes the OS routing table for the preferred outbound IPv4 address without sending any packets.
/// Used strictly as a tie-breaker among real physical LAN adapters (never lets a TUN VPN outrank Wi-Fi/Ethernet).
fn detect_default_outbound_ipv4() -> Option<Ipv4Addr> {
    let sock = UdpSocket::bind("0.0.0.0:0").ok()?;
    for target in ["223.5.5.5:80", "1.1.1.1:80"] {
        if sock.connect(target).is_ok() {
            if let Ok(addr) = sock.local_addr() {
                if let IpAddr::V4(v4) = addr.ip() {
                    if !v4.is_loopback() && !v4.is_unspecified() && !v4.is_link_local() {
                        return Some(v4);
                    }
                }
            }
        }
    }
    None
}

fn is_cgnat_ipv4(ip: Ipv4Addr) -> bool {
    let oct = ip.octets();
    oct[0] == 100 && (oct[1] & 0xC0) == 64
}

fn rfc1918_rank(ip: Ipv4Addr) -> u8 {
    let oct = ip.octets();
    if oct[0] == 192 && oct[1] == 168 {
        0
    } else if oct[0] == 10 {
        1
    } else if oct[0] == 172 && (16..=31).contains(&oct[1]) {
        2
    } else {
        3
    }
}

/// Classifies an OS network interface into `(kind, label, sub_rank)`:
/// - `kind`: `"lan"` | `"vpn"` | `"virtual"` | `"loopback"`
pub fn classify_lan_interface(name: &str, ip: Ipv4Addr) -> (&'static str, &'static str, u8) {
    if ip.is_loopback() {
        return ("loopback", "本机回环", 0);
    }

    let lower = name.trim().to_ascii_lowercase();

    // Virtual hypervisor / container / local-only adapters
    const VIRTUAL_PATTERNS: &[(&str, &str)] = &[
        ("vmware", "VMware 虚拟网卡"),
        ("vmnet", "VMware 虚拟网卡"),
        ("vethernet", "Hyper-V / WSL"),
        ("hyper-v", "Hyper-V / WSL"),
        ("default switch", "Hyper-V / WSL"),
        ("wsl", "Hyper-V / WSL"),
        ("virtualbox", "VirtualBox"),
        ("vbox", "VirtualBox"),
        ("docker", "Docker 虚拟网卡"),
        ("podman", "容器虚拟网卡"),
        ("virbr", "虚拟网卡"),
        ("veth", "虚拟网卡"),
        ("br-", "虚拟网桥"),
        ("kube", "虚拟网卡"),
        ("cni", "虚拟网卡"),
        ("host-only", "虚拟网卡"),
        ("teredo", "虚拟隧道"),
        ("isatap", "虚拟隧道"),
        ("npcap", "虚拟网卡"),
        ("loopback", "本机回环"),
        ("bluetooth", "蓝牙网络"),
        ("蓝牙", "蓝牙网络"),
    ];
    for (pat, lbl) in VIRTUAL_PATTERNS {
        if lower.contains(pat) {
            return ("virtual", lbl, 0);
        }
    }

    // VPN / Proxy TUN / TAP / Overlay virtual networks
    const VPN_PATTERNS: &[&str] = &[
        "vpn",
        "tun",
        "tap",
        "wireguard",
        "tailscale",
        "zerotier",
        "clash",
        "mihomo",
        "sing-box",
        "singbox",
        "v2ray",
        "flclash",
        "nekoray",
        "shadowsocks",
        "surge",
        "wintun",
        "utun",
        "openvpn",
        "nordlynx",
        "mullvad",
        "warp",
        "hamachi",
        "radmin",
        "easytier",
        "nebula",
        "ppp",
    ];
    if VPN_PATTERNS.iter().any(|pat| lower.contains(pat))
        || lower.starts_with("wg")
        || is_cgnat_ipv4(ip)
    {
        return ("vpn", "VPN / 代理", 0);
    }

    // Real physical LAN adapters (Wi-Fi / Ethernet / generic physical)
    const WIFI_PATTERNS: &[&str] = &["wi-fi", "wifi", "wlan", "wireless", "无线"];
    if WIFI_PATTERNS.iter().any(|pat| lower.contains(pat))
        || lower.starts_with("wl")
        || lower == "en0"
    {
        return ("lan", "Wi-Fi", 0);
    }

    const ETH_PATTERNS: &[&str] = &["ethernet", "以太网", "本地连接", "lan"];
    if ETH_PATTERNS.iter().any(|pat| lower.contains(pat))
        || lower.starts_with("eth")
        || lower.starts_with("enp")
        || lower.starts_with("eno")
        || lower.starts_with("en")
    {
        return ("lan", "有线网络", 0);
    }

    ("lan", "局域网", 1)
}

fn kind_priority(kind: &str) -> u8 {
    match kind {
        "lan" => 0,
        "vpn" => 1,
        "virtual" => 2,
        "loopback" => 3,
        _ => 4,
    }
}

pub fn build_lan_endpoints_from_ifaces(
    ifaces: Vec<(String, IpAddr)>,
    port: u16,
    default_outbound_ip: Option<Ipv4Addr>,
) -> Vec<LanEndpointInfo> {
    let mut by_ip: HashMap<Ipv4Addr, (String, &'static str, &'static str, u8)> = HashMap::new();

    for (name, ip) in ifaces {
        let IpAddr::V4(v4) = ip else {
            continue;
        };
        if v4.is_loopback() || v4.is_link_local() || v4.is_unspecified() {
            continue;
        }
        let (kind, label, sub_rank) = classify_lan_interface(&name, v4);
        let replace = match by_ip.get(&v4) {
            None => true,
            Some((_, prev_kind, _, prev_sub)) => {
                (kind_priority(kind), sub_rank) < (kind_priority(prev_kind), *prev_sub)
            }
        };
        if replace {
            by_ip.insert(v4, (name, kind, label, sub_rank));
        }
    }

    let mut ranked: Vec<(Ipv4Addr, String, &'static str, &'static str, u8)> = by_ip
        .into_iter()
        .map(|(ip, (name, kind, label, sub_rank))| (ip, name, kind, label, sub_rank))
        .collect();

    ranked.sort_by(|a, b| {
        let a_default = if a.2 == "lan" && Some(a.0) == default_outbound_ip {
            0u8
        } else {
            1u8
        };
        let b_default = if b.2 == "lan" && Some(b.0) == default_outbound_ip {
            0u8
        } else {
            1u8
        };
        (
            kind_priority(a.2),
            a_default,
            rfc1918_rank(a.0),
            a.4,
            a.0.octets(),
        )
            .cmp(&(
                kind_priority(b.2),
                b_default,
                rfc1918_rank(b.0),
                b.4,
                b.0.octets(),
            ))
    });

    let mut endpoints = Vec::with_capacity(ranked.len() + 1);
    let mut marked_recommended = false;
    for (ip, interface_name, kind, label, _) in ranked {
        let recommended = kind == "lan" && !marked_recommended;
        if recommended {
            marked_recommended = true;
        }
        let ip_str = ip.to_string();
        endpoints.push(LanEndpointInfo {
            url: format!("https://{ip_str}:{port}"),
            ip: ip_str,
            interface_name,
            kind: kind.to_string(),
            label: label.to_string(),
            recommended,
        });
    }

    endpoints.push(LanEndpointInfo {
        url: format!("https://127.0.0.1:{port}"),
        ip: "127.0.0.1".to_string(),
        interface_name: "Loopback".to_string(),
        kind: "loopback".to_string(),
        label: "本机回环".to_string(),
        recommended: false,
    });

    endpoints
}

pub fn detect_lan_endpoints(port: u16) -> Vec<LanEndpointInfo> {
    let ifaces = local_ip_address::list_afinet_netifas().unwrap_or_default();
    let default_ip = detect_default_outbound_ipv4();
    build_lan_endpoints_from_ifaces(ifaces, port, default_ip)
}

pub fn detect_lan_ipv4s() -> Vec<String> {
    detect_lan_endpoints(443)
        .into_iter()
        .filter(|ep| ep.kind != "loopback")
        .map(|ep| ep.ip)
        .collect()
}

pub fn format_sha256_fingerprint(der: &[u8]) -> String {
    let digest = Sha256::digest(der);
    digest
        .iter()
        .map(|b| format!("{b:02X}"))
        .collect::<Vec<_>>()
        .join(":")
}

fn pem_to_first_der(pem: &str) -> VaultResult<Vec<u8>> {
    use base64::engine::general_purpose::STANDARD as B64;
    use base64::Engine;

    let mut b64 = String::new();
    let mut in_block = false;
    for line in pem.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("-----BEGIN CERTIFICATE-----") {
            in_block = true;
            continue;
        }
        if trimmed.starts_with("-----END CERTIFICATE-----") {
            break;
        }
        if in_block {
            b64.push_str(trimmed);
        }
    }
    B64.decode(&b64)
        .map_err(|e| VaultError::Crypto(format!("证书 PEM 解码失败: {e}")))
}

/// Showing the status of a stopped server must not generate key material.
pub(crate) fn existing_fingerprint(tls_dir: &Path) -> Option<String> {
    if !tls_dir.join("key.pem").is_file() {
        return None;
    }
    let pem = std::fs::read_to_string(tls_dir.join("cert.pem")).ok()?;
    let der = pem_to_first_der(&pem).ok()?;
    (!der.is_empty()).then(|| format_sha256_fingerprint(&der))
}

pub fn ensure_tls_certificate(tls_dir: &Path, force_regenerate: bool) -> VaultResult<TlsCertInfo> {
    std::fs::create_dir_all(tls_dir)?;
    let cert_path = tls_dir.join("cert.pem");
    let key_path = tls_dir.join("key.pem");
    let lan_ips = detect_lan_ipv4s();

    if !force_regenerate && cert_path.exists() && key_path.exists() {
        let cert_pem = std::fs::read_to_string(&cert_path)?;
        let der = pem_to_first_der(&cert_pem)?;
        return Ok(TlsCertInfo {
            cert_path,
            key_path,
            fingerprint_sha256: format_sha256_fingerprint(&der),
            lan_ips,
        });
    }

    let mut sans = vec!["localhost".to_string(), "127.0.0.1".to_string()];
    for ip in &lan_ips {
        if !sans.contains(ip) {
            sans.push(ip.clone());
        }
    }

    let mut params = CertificateParams::new(sans)
        .map_err(|e| VaultError::Crypto(format!("创建 TLS 证书参数失败: {e}")))?;
    let mut dn = DistinguishedName::new();
    dn.push(DnType::CommonName, "RustVault Local LAN");
    dn.push(DnType::OrganizationName, "RustVault");
    params.distinguished_name = dn;

    let key_pair = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256)
        .map_err(|e| VaultError::Crypto(format!("生成 ECDSA 密钥对失败: {e}")))?;
    let cert = params
        .self_signed(&key_pair)
        .map_err(|e| VaultError::Crypto(format!("生成自签名证书失败: {e}")))?;

    let cert_pem = cert.pem();
    let key_pem = key_pair.serialize_pem();
    let fingerprint_sha256 = format_sha256_fingerprint(cert.der().as_ref());

    std::fs::write(&cert_path, cert_pem)?;
    std::fs::write(&key_path, key_pem)?;

    Ok(TlsCertInfo {
        cert_path,
        key_path,
        fingerprint_sha256,
        lan_ips,
    })
}

pub async fn build_rustls_config(info: &TlsCertInfo) -> VaultResult<RustlsConfig> {
    ensure_rustls_provider();
    RustlsConfig::from_pem_file(&info.cert_path, &info.key_path)
        .await
        .map_err(|e| VaultError::Internal(format!("加载 TLS 证书配置失败: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prioritizes_real_wifi_lan_over_vpn_hyperv_vmware_and_loopback() {
        let ifaces = vec![
            (
                "vEthernet (Default Switch)".to_string(),
                IpAddr::V4(Ipv4Addr::new(172, 17, 160, 1)),
            ),
            (
                "ZibVPN-Tun".to_string(),
                IpAddr::V4(Ipv4Addr::new(172, 19, 0, 1)),
            ),
            (
                "VMware Network Adapter VMnet1".to_string(),
                IpAddr::V4(Ipv4Addr::new(192, 168, 153, 1)),
            ),
            (
                "VMware Network Adapter VMnet8".to_string(),
                IpAddr::V4(Ipv4Addr::new(192, 168, 204, 1)),
            ),
            (
                "WLAN".to_string(),
                IpAddr::V4(Ipv4Addr::new(192, 168, 1, 15)),
            ),
            (
                "以太网".to_string(),
                IpAddr::V4(Ipv4Addr::new(169, 254, 14, 89)), // link-local -> ignored
            ),
        ];

        // Even if TUN VPN hijacks the OS default outbound route (172.19.0.1), real Wi-Fi LAN stays #1!
        let eps = build_lan_endpoints_from_ifaces(ifaces, 8443, Some(Ipv4Addr::new(172, 19, 0, 1)));
        assert_eq!(eps.len(), 6);

        assert_eq!(eps[0].ip, "192.168.1.15");
        assert_eq!(eps[0].kind, "lan");
        assert_eq!(eps[0].label, "Wi-Fi");
        assert!(eps[0].recommended);

        assert_eq!(eps[1].ip, "172.19.0.1");
        assert_eq!(eps[1].kind, "vpn");
        assert!(!eps[1].recommended);

        assert_eq!(eps[2].kind, "virtual");
        assert_eq!(eps[3].kind, "virtual");
        assert_eq!(eps[4].kind, "virtual");

        assert_eq!(eps[5].ip, "127.0.0.1");
        assert_eq!(eps[5].kind, "loopback");
        assert!(!eps[5].recommended);
    }

    #[test]
    fn uses_default_outbound_ip_to_break_ties_between_physical_lan_adapters() {
        let ifaces = vec![
            (
                "WLAN".to_string(),
                IpAddr::V4(Ipv4Addr::new(192, 168, 1, 15)),
            ),
            (
                "以太网".to_string(),
                IpAddr::V4(Ipv4Addr::new(192, 168, 1, 20)),
            ),
        ];
        let eps =
            build_lan_endpoints_from_ifaces(ifaces, 8443, Some(Ipv4Addr::new(192, 168, 1, 20)));
        assert_eq!(eps[0].ip, "192.168.1.20");
        assert_eq!(eps[0].label, "有线网络");
        assert!(eps[0].recommended);
        assert_eq!(eps[1].ip, "192.168.1.15");
        assert_eq!(eps[1].label, "Wi-Fi");
        assert!(!eps[1].recommended);
    }
}
