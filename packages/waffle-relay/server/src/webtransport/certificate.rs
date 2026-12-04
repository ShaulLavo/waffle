//! WebTransport certificates.
//!
//! - **Generated** (`rotating-hash`): a self-signed P-256 certificate with `CN=waffle-relay` that
//!   lasts 13 days, as the TypeScript server made with OpenSSL. Browsers pin it by the SHA-256 of
//!   its DER, sent as unpadded base64url. The key is generated in memory and never written out.
//! - **Operator files** (`{ certFile, keyFile }`): a PEM chain and key that browsers validate
//!   normally. It advertises no hash.
//!
//! Each certificate is checked before it is built into a server config, so a replacement that fails
//! is never presented and never advertised.

use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName};
use sha2::{Digest, Sha256};
use web_transport_quinn::crypto;
use web_transport_quinn::quinn;

/// The generated certificate's lifetime, as the TypeScript server's `openssl -days 13`.
pub const LIFETIME: Duration = Duration::from_secs(13 * 86_400);
/// Chromium refuses a hash-pinned certificate valid for longer than 14 days.
const MAX_PINNED_LIFETIME: Duration = Duration::from_secs(14 * 86_400);
/// A certificate this close to expiry is replaced (generated) or stops being served (operator).
pub const EXPIRY_GUARD: Duration = Duration::from_secs(3600);

/// One certificate and key, ready to be built into a server config.
pub struct Material {
    chain: Vec<CertificateDer<'static>>,
    key: PrivateKeyDer<'static>,
    /// `notBefore` and `notAfter`, whole seconds since the epoch.
    pub starts: SystemTime,
    pub expires: SystemTime,
    /// The pin for a generated certificate; `None` for operator files.
    pub hash: Option<String>,
}

impl Material {
    /// The certificate as a QUIC server config with the WebTransport ALPN, TLS 1.3 only.
    pub fn server_config(&self) -> Result<quinn::ServerConfig, String> {
        let provider = crypto::default_provider().map_err(|error| error.to_string())?;
        let mut tls = rustls::ServerConfig::builder_with_provider(provider)
            .with_protocol_versions(&[&rustls::version::TLS13])
            .map_err(|error| error.to_string())?
            .with_no_client_auth()
            .with_single_cert(self.chain.clone(), self.key.clone_key())
            .map_err(|error| format!("WebTransport certificate and key do not match: {error}"))?;
        tls.alpn_protocols = vec![web_transport_quinn::ALPN.as_bytes().to_vec()];
        let tls = crypto::QuicServerConfig::try_from(tls).map_err(|error| error.to_string())?;
        crypto::server_config(Arc::new(tls)).map_err(|error| error.to_string())
    }

    /// Valid at `now` and not inside the expiry guard.
    pub fn current(&self, now: SystemTime) -> bool {
        now >= self.starts && now + EXPIRY_GUARD < self.expires
    }
}

/// A fresh generated certificate, valid from `now` (whole seconds) for [`LIFETIME`].
pub fn generate(now: SystemTime) -> Result<Material, String> {
    let key =
        SigningKey::generate().ok_or_else(|| "cannot generate a WebTransport key".to_string())?;
    let starts = whole_seconds(now);
    let expires = starts + LIFETIME;
    let mut params =
        rcgen::CertificateParams::new(Vec::<String>::new()).map_err(|error| error.to_string())?;
    let mut name = rcgen::DistinguishedName::new();
    name.push(rcgen::DnType::CommonName, "waffle-relay");
    params.distinguished_name = name;
    params.serial_number = Some(serial()?);
    // Chromium's pinned-hash verifier rejects a certificate with no extensions block, which rcgen
    // omits unless asked for one.
    params.key_usages = vec![rcgen::KeyUsagePurpose::DigitalSignature];
    params.extended_key_usages = vec![rcgen::ExtendedKeyUsagePurpose::ServerAuth];
    params.not_before = time::OffsetDateTime::from(starts);
    params.not_after = time::OffsetDateTime::from(expires);
    let certificate = params
        .self_signed(&key)
        .map_err(|_| "cannot sign the WebTransport certificate".to_string())?;
    let der = certificate.der().clone();
    let pkcs8 = PrivatePkcs8KeyDer::from(key.pair.to_pkcs8().as_ref().to_vec());
    Ok(Material {
        hash: Some(pin(&der)),
        chain: vec![der],
        key: PrivateKeyDer::Pkcs8(pkcs8),
        starts,
        expires,
    })
}

/// Checks a generated certificate before it is served: its own lifetime fits the pin rule, it is
/// valid now, and it outlives one rotation plus the expiry guard.
pub fn check_generated(
    material: &Material,
    now: SystemTime,
    rotation: Duration,
) -> Result<(), String> {
    let lifetime = material
        .expires
        .duration_since(material.starts)
        .map_err(|_| "Invalid generated certificate validity".to_string())?;
    let outlives = now + rotation + EXPIRY_GUARD <= material.expires;
    if material.hash.is_none()
        || lifetime > MAX_PINNED_LIFETIME
        || now < material.starts
        || !outlives
    {
        return Err("Invalid generated certificate validity".into());
    }
    Ok(())
}

/// An operator's PEM chain and key, checked as the TypeScript server checked them: the leaf parses,
/// is valid at `now`, names `hostname` (a DNS name or an IP address), and matches the key.
pub fn operator(
    cert: &str,
    key: &str,
    hostname: &str,
    now: SystemTime,
) -> Result<Material, String> {
    let chain = CertificateDer::pem_slice_iter(cert.as_bytes())
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| "Invalid WebTransport certificate".to_string())?;
    let leaf = chain
        .first()
        .ok_or_else(|| "Invalid WebTransport certificate".to_string())?;
    let (starts, expires) = validity(leaf)?;
    if now < starts || now >= expires {
        return Err("Invalid WebTransport certificate validity".into());
    }
    if !names(leaf, hostname) {
        return Err("WebTransport certificate does not match advertised hostname".into());
    }
    let key = PrivateKeyDer::from_pem_slice(key.as_bytes())
        .map_err(|_| "Invalid WebTransport private key".to_string())?;
    let material = Material {
        chain,
        key,
        starts,
        expires,
        hash: None,
    };
    // rustls compares the key's public half with the leaf's.
    material.server_config()?;
    Ok(material)
}

/// SHA-256 over the certificate's DER, as unpadded base64url.
pub fn pin(der: &CertificateDer<'_>) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(der.as_ref()))
}

fn validity(der: &CertificateDer<'_>) -> Result<(SystemTime, SystemTime), String> {
    let invalid = || "Invalid WebTransport certificate".to_string();
    let (_, parsed) = x509_parser::parse_x509_certificate(der.as_ref()).map_err(|_| invalid())?;
    let at = |seconds: i64| {
        u64::try_from(seconds)
            .map(|seconds| UNIX_EPOCH + Duration::from_secs(seconds))
            .map_err(|_| "Invalid WebTransport certificate validity".to_string())
    };
    let validity = parsed.validity();
    Ok((
        at(validity.not_before.timestamp())?,
        at(validity.not_after.timestamp())?,
    ))
}

/// The leaf names `hostname` under the browser rules webpki applies: subject alternative names
/// only, with a wildcard in the leftmost label.
fn names(der: &CertificateDer<'_>, hostname: &str) -> bool {
    let Ok(name) = ServerName::try_from(hostname) else {
        return false;
    };
    webpki::EndEntityCert::try_from(der)
        .is_ok_and(|leaf| leaf.verify_is_valid_for_subject_name(&name).is_ok())
}

/// A random positive 128-bit serial number. rcgen draws one itself only with a crypto backend.
fn serial() -> Result<rcgen::SerialNumber, String> {
    let mut bytes = [0; 16];
    rind::rand::fill(&mut bytes).map_err(|_| "cannot draw a certificate serial".to_string())?;
    bytes[0] &= 0x7f;
    Ok(rcgen::SerialNumber::from_slice(&bytes))
}

fn whole_seconds(now: SystemTime) -> SystemTime {
    let seconds = now
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs())
        .unwrap_or_default();
    UNIX_EPOCH + Duration::from_secs(seconds)
}

/// rind's P-256 key as rcgen's signer, so certificate generation needs no C library.
struct SigningKey {
    pair: rind::signature::EcdsaKeyPair,
    /// The uncompressed public point.
    point: Vec<u8>,
}

impl SigningKey {
    fn generate() -> Option<SigningKey> {
        let algorithm = &rind::signature::sign::ECDSA_P256_SHA256_ASN1;
        let pair = rind::signature::EcdsaKeyPair::generate(algorithm).ok()?;
        let point = pair.public_key().as_ref().to_vec();
        Some(SigningKey { pair, point })
    }
}

impl rcgen::PublicKeyData for SigningKey {
    fn der_bytes(&self) -> &[u8] {
        &self.point
    }

    fn algorithm(&self) -> &'static rcgen::SignatureAlgorithm {
        &rcgen::PKCS_ECDSA_P256_SHA256
    }
}

impl rcgen::SigningKey for SigningKey {
    fn sign(&self, message: &[u8]) -> Result<Vec<u8>, rcgen::Error> {
        let signature = self
            .pair
            .sign(message)
            .map_err(|_| rcgen::Error::RemoteKeyError)?;
        Ok(signature.as_ref().to_vec())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn now() -> SystemTime {
        UNIX_EPOCH + Duration::from_secs(1_800_000_000)
    }

    #[test]
    fn a_generated_certificate_is_p256_for_13_days_and_pinned_by_its_der() {
        let material = generate(now()).unwrap();
        let (_, parsed) = x509_parser::parse_x509_certificate(material.chain[0].as_ref()).unwrap();
        assert_eq!(
            parsed.subject().to_string(),
            "CN=waffle-relay",
            "the TypeScript server's subject"
        );
        assert_eq!(
            parsed
                .public_key()
                .algorithm
                .parameters
                .as_ref()
                .map(|p| p.as_oid().unwrap().to_id_string()),
            Some("1.2.840.10045.3.1.7".to_string()),
            "prime256v1"
        );
        assert_eq!(material.starts, now());
        assert_eq!(material.expires, now() + LIFETIME);
        // Chromium refuses a pinned certificate without extensions (CERTIFICATE_VERIFY_FAILED).
        let usage = parsed.key_usage().unwrap().unwrap().value;
        assert!(usage.digital_signature());
        let extended = parsed.extended_key_usage().unwrap().unwrap().value;
        assert!(extended.server_auth);
        let names = parsed.subject_alternative_name().unwrap();
        assert!(names.is_none(), "no SANs");
        let hash = material.hash.as_deref().unwrap();
        assert_eq!(hash.len(), 43, "unpadded base64url of 32 bytes");
        assert_eq!(hash, pin(&material.chain[0]));
        // The certificate verifies under its own key and builds into a server config.
        let point = parsed.public_key().subject_public_key.data.as_ref();
        let verifier = &rind::signature::verify::ECDSA_P256_SHA256_ASN1;
        let public = rind::signature::PublicKey::new(verifier, point).unwrap();
        let signed = parsed.tbs_certificate.as_ref();
        public
            .verify(signed, parsed.signature_value.data.as_ref())
            .unwrap();
        material.server_config().unwrap();
        // Two generations never share a key or a pin.
        assert_ne!(generate(now()).unwrap().hash.as_deref(), Some(hash));
    }

    #[test]
    fn generated_certificates_must_outlive_one_rotation() {
        let material = generate(now()).unwrap();
        let week = Duration::from_secs(7 * 86_400);
        assert_eq!(check_generated(&material, now(), week), Ok(()));
        let twelve_days = Duration::from_secs(12 * 86_400);
        assert_eq!(check_generated(&material, now(), twelve_days), Ok(()));
        // Near the end of its life the same certificate no longer covers a rotation.
        let late = now() + Duration::from_secs(6 * 86_400 + 1);
        assert!(check_generated(&material, late, week).is_err());
        assert!(check_generated(&material, now() - Duration::from_secs(1), week).is_err());
        assert!(material.current(now()));
        assert!(!material.current(material.expires - EXPIRY_GUARD));
    }

    /// An operator certificate signed for `names`, valid from `starts` for `days`.
    fn operator_pem(names: &[&str], starts: SystemTime, days: u64) -> (String, String) {
        let key = SigningKey::generate().unwrap();
        let mut params =
            rcgen::CertificateParams::new(names.iter().map(|n| n.to_string()).collect::<Vec<_>>())
                .unwrap();
        params.serial_number = Some(serial().unwrap());
        params.not_before = time::OffsetDateTime::from(starts);
        params.not_after = time::OffsetDateTime::from(starts + Duration::from_secs(days * 86_400));
        let certificate = params.self_signed(&key).unwrap();
        let pkcs8 = key.pair.to_pkcs8();
        let key_pem = pem("PRIVATE KEY", pkcs8.as_ref());
        (pem("CERTIFICATE", certificate.der()), key_pem)
    }

    fn pem(label: &str, der: &[u8]) -> String {
        let body = base64::engine::general_purpose::STANDARD.encode(der);
        let lines = body
            .as_bytes()
            .chunks(64)
            .map(|line| std::str::from_utf8(line).unwrap())
            .collect::<Vec<_>>()
            .join("\n");
        format!("-----BEGIN {label}-----\n{lines}\n-----END {label}-----\n")
    }

    #[test]
    fn operator_files_are_checked_for_validity_name_and_key() {
        let (cert, key) = operator_pem(&["relay.example", "127.0.0.1"], now(), 90);
        let material = operator(&cert, &key, "relay.example", now()).unwrap();
        assert_eq!(
            material.hash, None,
            "operator certificates advertise no hash"
        );
        assert!(operator(&cert, &key, "127.0.0.1", now()).is_ok());
        assert_eq!(
            operator(&cert, &key, "other.example", now())
                .err()
                .as_deref(),
            Some("WebTransport certificate does not match advertised hostname")
        );
        let expired = now() + Duration::from_secs(91 * 86_400);
        assert_eq!(
            operator(&cert, &key, "relay.example", expired)
                .err()
                .as_deref(),
            Some("Invalid WebTransport certificate validity")
        );
        let early = now() - Duration::from_secs(1);
        assert!(operator(&cert, &key, "relay.example", early).is_err());
        let (_, other_key) = operator_pem(&["relay.example"], now(), 90);
        let mismatch = operator(&cert, &other_key, "relay.example", now());
        assert!(
            mismatch
                .err()
                .unwrap()
                .starts_with("WebTransport certificate and key do not match")
        );
        assert!(operator("not pem", &key, "relay.example", now()).is_err());
        assert!(operator(&cert, "not pem", "relay.example", now()).is_err());
    }

    #[test]
    fn wildcards_cover_one_leftmost_label() {
        let (cert, key) = operator_pem(&["*.relay.example"], now(), 90);
        assert!(operator(&cert, &key, "a.relay.example", now()).is_ok());
        assert!(operator(&cert, &key, "relay.example", now()).is_err());
        assert!(operator(&cert, &key, "a.b.relay.example", now()).is_err());
    }
}
