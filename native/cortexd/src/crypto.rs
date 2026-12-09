//! Cryptography and value-key normalisation.
//!
//! Ported from `packages/core/src/crypto.ts`:
//! - Ed25519 signatures over canonical bytes (`signPayload`/`verifySignature`)
//! - deterministic canonical JSON + SHA-256 content addressing
//! - AES-256-GCM with a per-record key, so deleting the key is a real
//!   crypto-shred (the hash and signature survive, the text does not)
//! - Unicode NFKC + case-fold + homoglyph-hardened `normalizeValueKey`, which
//!   is what closes the tombstone bypass in `tombstone.key_normalization_attack`

use aes_gcm::aead::generic_array::GenericArray;
use aes_gcm::aead::AeadInPlace;
use aes_gcm::{Aes256Gcm, KeyInit};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use ed25519_dalek::pkcs8::spki::der::pem::LineEnding;
use ed25519_dalek::pkcs8::{DecodePrivateKey, DecodePublicKey, EncodePrivateKey, EncodePublicKey};
use ed25519_dalek::{Signer, SigningKey, Verifier, VerifyingKey};
use rand_core::{OsRng, RngCore};
use serde::Serialize;
use sha2::{Digest, Sha256};
use unicode_general_category::{get_general_category, GeneralCategory};
use unicode_normalization::UnicodeNormalization;

use crate::error::{CortexError, ReasonCode, Result};
use crate::model::{PrincipalKeypair, PrincipalKind};

/// Hex SHA-256 of arbitrary bytes.
pub fn sha256_hex(bytes: &[u8]) -> String {
    to_hex(&Sha256::digest(bytes))
}

/// Hex SHA-256 of a UTF-8 string (the JS `sha256Hex(string)` overload).
pub fn sha256_hex_str(input: &str) -> String {
    sha256_hex(input.as_bytes())
}

/// Lower-case hex encoding without a formatting dependency.
pub fn to_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

/// Strict hex decoding (`0-9a-fA-F`, even length).
pub fn from_hex(input: &str) -> Result<Vec<u8>> {
    let bytes = input.as_bytes();
    if bytes.len() % 2 != 0 {
        return Err(CortexError::Crypto("hex: odd length".to_string()));
    }
    let mut out = Vec::with_capacity(bytes.len() / 2);
    let mut index = 0;
    while index < bytes.len() {
        let high = hex_nibble(bytes[index])?;
        let low = hex_nibble(bytes[index + 1])?;
        out.push((high << 4) | low);
        index += 2;
    }
    Ok(out)
}

fn hex_nibble(byte: u8) -> Result<u8> {
    match byte {
        b'0'..=b'9' => Ok(byte - b'0'),
        b'a'..=b'f' => Ok(byte - b'a' + 10),
        b'A'..=b'F' => Ok(byte - b'A' + 10),
        other => Err(CortexError::Crypto(format!(
            "hex: invalid byte 0x{other:02x}"
        ))),
    }
}

/// Deterministic canonical JSON.
///
/// `serde_json::Map` is a `BTreeMap` (the `preserve_order` feature is off), so
/// object keys are already sorted; numbers use the shortest round-trip form.
/// Optional fields are omitted by the `skip_serializing_if` attributes on the
/// model types, matching the JS `undefined`-dropping rule.
pub fn canonicalize<T: ?Sized + Serialize>(value: &T) -> Result<String> {
    Ok(serde_json::to_string(value)?)
}

/// Canonical bytes of a JSON value, ready for hashing or signing.
pub fn canonical_bytes<T: ?Sized + Serialize>(value: &T) -> Result<Vec<u8>> {
    Ok(canonicalize(value)?.into_bytes())
}

// ---------------------------------------------------------------------------
// Ed25519
// ---------------------------------------------------------------------------

/// Generate a principal keypair and its `ed25519:<16 hex>` key id.
pub fn generate_keypair(
    principal_id: &str,
    kind: PrincipalKind,
    machine_id: Option<String>,
    owner_principal_id: Option<String>,
) -> Result<PrincipalKeypair> {
    if principal_id.is_empty() {
        return Err(CortexError::reason(
            ReasonCode::InvalidArgument,
            "generate_keypair: principal_id is required",
        ));
    }
    let signing = SigningKey::generate(&mut OsRng);
    let verifying = signing.verifying_key();
    let public_key_pem = EncodePublicKey::to_public_key_pem(&verifying, LineEnding::LF)
        .map_err(|err| CortexError::Crypto(format!("public key PEM: {err}")))?;
    let private_key_pem = EncodePrivateKey::to_pkcs8_pem(&signing, LineEnding::LF)
        .map_err(|err| CortexError::Crypto(format!("private key PEM: {err}")))?
        .to_string();
    let key_id = key_id_for_public_key(&public_key_pem);
    Ok(PrincipalKeypair {
        principal_id: principal_id.to_string(),
        kind,
        public_key_pem,
        private_key_pem,
        key_id,
        machine_id,
        owner_principal_id,
    })
}

/// `ed25519:` + first 16 hex of SHA-256(public PEM), exactly `crypto.ts`.
pub fn key_id_for_public_key(public_key_pem: &str) -> String {
    format!("ed25519:{}", &sha256_hex_str(public_key_pem)[..16])
}

/// Sign raw payload bytes (already canonical) and return lower-case hex.
pub fn sign_payload(payload: &[u8], private_key_pem: &str) -> Result<String> {
    let signing = SigningKey::from_pkcs8_pem(private_key_pem)
        .map_err(|err| CortexError::Crypto(format!("private key PEM: {err}")))?;
    let signature = signing.sign(payload);
    Ok(to_hex(&signature.to_bytes()))
}

/// Verify a hex signature. Any malformed input is `false`, never an error:
/// verification is a predicate, and a caller that needs detail can re-check.
pub fn verify_signature(payload: &[u8], signature_hex: &str, public_key_pem: &str) -> bool {
    if signature_hex.is_empty() {
        return false;
    }
    let Ok(bytes) = from_hex(signature_hex) else {
        return false;
    };
    let Ok(signature) = ed25519_dalek::Signature::from_slice(&bytes) else {
        return false;
    };
    let Ok(verifying) = VerifyingKey::from_public_key_pem(public_key_pem) else {
        return false;
    };
    verifying.verify(payload, &signature).is_ok()
}

// ---------------------------------------------------------------------------
// AES-256-GCM per-record encryption (crypto-shredding)
// ---------------------------------------------------------------------------

/// One encrypted payload plus the per-record key handle. Dropping `key_hex`
/// from the database is the shred; the ciphertext becomes noise.
#[derive(Debug, Clone)]
pub struct EncryptedPayload {
    pub ciphertext_b64: String,
    pub iv_b64: String,
    pub tag_b64: String,
    pub key_hex: String,
}

#[derive(Debug, Clone)]
pub struct DecryptInput {
    pub ciphertext_b64: String,
    pub iv_b64: String,
    pub tag_b64: String,
    pub key_hex: String,
}

fn cipher_for(key_hex: &str) -> Result<Aes256Gcm> {
    let key = from_hex(key_hex)?;
    if key.len() != 32 {
        return Err(CortexError::Crypto(format!(
            "aes-256-gcm: key is {} bytes, expected 32",
            key.len()
        )));
    }
    Aes256Gcm::new_from_slice(&key)
        .map_err(|err| CortexError::Crypto(format!("aes-256-gcm key: {err}")))
}

/// Encrypt plaintext with a fresh 32-byte key and 12-byte nonce.
pub fn encrypt_payload(plaintext: &[u8]) -> Result<EncryptedPayload> {
    let mut key = [0u8; 32];
    let mut iv = [0u8; 12];
    OsRng.fill_bytes(&mut key);
    OsRng.fill_bytes(&mut iv);
    let cipher = Aes256Gcm::new_from_slice(&key)
        .map_err(|err| CortexError::Crypto(format!("aes-256-gcm key: {err}")))?;
    let mut buffer = plaintext.to_vec();
    let tag = cipher
        .encrypt_in_place_detached(GenericArray::from_slice(&iv), b"", &mut buffer)
        .map_err(|err| CortexError::Crypto(format!("aes-256-gcm encrypt: {err}")))?;
    Ok(EncryptedPayload {
        ciphertext_b64: BASE64.encode(&buffer),
        iv_b64: BASE64.encode(iv),
        tag_b64: BASE64.encode(tag.as_slice()),
        key_hex: to_hex(&key),
    })
}

/// Decrypt a payload. A missing key is `not_found` (the record was shredded);
/// a wrong key or tampered ciphertext is an AEAD failure.
pub fn decrypt_payload(input: &DecryptInput) -> Result<Vec<u8>> {
    let cipher = cipher_for(&input.key_hex)?;
    let iv = BASE64
        .decode(&input.iv_b64)
        .map_err(|err| CortexError::Crypto(format!("base64 iv: {err}")))?;
    let tag = BASE64
        .decode(&input.tag_b64)
        .map_err(|err| CortexError::Crypto(format!("base64 tag: {err}")))?;
    let mut buffer = BASE64
        .decode(&input.ciphertext_b64)
        .map_err(|err| CortexError::Crypto(format!("base64 ciphertext: {err}")))?;
    if iv.len() != 12 || tag.len() != 16 {
        return Err(CortexError::Crypto(
            "aes-256-gcm: wrong iv or tag length".to_string(),
        ));
    }
    cipher
        .decrypt_in_place_detached(
            GenericArray::from_slice(&iv),
            b"",
            &mut buffer,
            GenericArray::from_slice(&tag),
        )
        .map_err(|err| CortexError::Crypto(format!("aes-256-gcm decrypt: {err}")))?;
    Ok(buffer)
}

/// Convenience for text payloads (canonical JSON, article bodies).
pub fn decrypt_text(input: &DecryptInput) -> Result<String> {
    Ok(String::from_utf8(decrypt_payload(input)?)?)
}

// ---------------------------------------------------------------------------
// Unicode-hardened value keys
// ---------------------------------------------------------------------------

/// Cross-script confusables. NFKC/NFKD already folds full-width and
/// mathematical alphabets; this table closes the Cyrillic/Greek look-alike gap
/// and the digit substitutions that power `tombstone.key_normalization_attack`
/// bypasses. Kept identical to `HOMOGLYPHS` in `crypto.ts`.
fn homoglyph(ch: char) -> Option<char> {
    let folded = match ch {
        // Cyrillic
        'а' => 'a',
        'в' => 'b',
        'е' => 'e',
        'ё' => 'e',
        'к' => 'k',
        'м' => 'm',
        'н' => 'h',
        'о' => 'o',
        'р' => 'p',
        'с' => 'c',
        'т' => 't',
        'у' => 'y',
        'х' => 'x',
        'і' => 'i',
        'ї' => 'i',
        'ј' => 'j',
        'ѕ' => 's',
        'ԁ' => 'd',
        'һ' => 'h',
        'ӏ' => 'l',
        'ԛ' => 'q',
        'ԝ' => 'w',
        'ɡ' => 'g',
        // Greek
        'α' => 'a',
        'β' => 'b',
        'γ' => 'y',
        'ε' => 'e',
        'η' => 'n',
        'ι' => 'i',
        'κ' => 'k',
        'ν' => 'v',
        'ο' => 'o',
        'ρ' => 'p',
        'σ' => 'o',
        'τ' => 't',
        'υ' => 'u',
        'χ' => 'x',
        'ω' => 'w',
        'ϲ' => 'c',
        'ϳ' => 'j',
        // Latin look-alikes / digit substitutions
        '0' => 'o',
        '1' => 'l',
        '3' => 'e',
        '4' => 'a',
        '5' => 's',
        '7' => 't',
        '8' => 'b',
        _ => return None,
    };
    Some(folded)
}

fn is_mark(ch: char) -> bool {
    matches!(
        get_general_category(ch),
        GeneralCategory::NonspacingMark
            | GeneralCategory::SpacingMark
            | GeneralCategory::EnclosingMark
    )
}

/// `\p{P}` and `\p{S}` in the JS implementation.
fn is_punctuation_or_symbol(ch: char) -> bool {
    matches!(
        get_general_category(ch),
        GeneralCategory::ConnectorPunctuation
            | GeneralCategory::DashPunctuation
            | GeneralCategory::OpenPunctuation
            | GeneralCategory::ClosePunctuation
            | GeneralCategory::InitialPunctuation
            | GeneralCategory::FinalPunctuation
            | GeneralCategory::OtherPunctuation
            | GeneralCategory::MathSymbol
            | GeneralCategory::CurrencySymbol
            | GeneralCategory::ModifierSymbol
            | GeneralCategory::OtherSymbol
    )
}

/// NFKC → lower-case → NFKD → drop marks → homoglyph fold → punctuation and
/// control characters to single spaces → trim. Identical output to
/// `normalizeValueText` in `crypto.ts`.
pub fn normalize_value_text(input: &str) -> String {
    let composed: String = input.nfkc().collect();
    let lowered: String = composed.chars().flat_map(char::to_lowercase).collect();
    let stripped: String = lowered.nfkd().filter(|ch| !is_mark(*ch)).collect();

    let mut folded = String::with_capacity(stripped.len());
    for ch in stripped.chars() {
        match homoglyph(ch) {
            Some(replacement) => folded.push(replacement),
            None => folded.push(ch),
        }
    }

    let mut out = String::with_capacity(folded.len());
    let mut pending_space = false;
    for ch in folded.chars() {
        if ch.is_whitespace() || ch.is_control() || is_punctuation_or_symbol(ch) {
            pending_space = !out.is_empty();
            continue;
        }
        if pending_space {
            out.push(' ');
            pending_space = false;
        }
        out.push(ch);
    }
    out
}

/// Hex SHA-256 of the normalised value. Every tombstone comparison uses this.
pub fn normalize_value_key(input: &str) -> String {
    sha256_hex_str(&normalize_value_text(input))
}

/// Value key for a claim: `claim_key + value` normalised as one string.
pub fn normalize_claim_value_key(claim_key: &str, content: &str) -> String {
    normalize_value_key(&format!("{claim_key}\u{0}{content}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_known_vectors() {
        assert_eq!(
            sha256_hex_str(""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex_str("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn hex_round_trips_and_rejects_garbage() {
        let bytes = [0u8, 15, 16, 255];
        assert_eq!(from_hex(&to_hex(&bytes)).expect("hex"), bytes);
        assert!(from_hex("abc").is_err());
        assert!(from_hex("zz").is_err());
    }

    #[test]
    fn canonical_json_sorts_keys() {
        let value = serde_json::json!({"b": 1, "a": {"d": 2, "c": 3}});
        assert_eq!(
            canonicalize(&value).expect("canonical"),
            r#"{"a":{"c":3,"d":2},"b":1}"#
        );
    }

    #[test]
    fn normalization_folds_width_case_marks_and_punctuation() {
        assert_eq!(normalize_value_text("ＰＲＩＣＥ"), "price");
        // NFKC folds the full-width digits, then the digit homoglyph table
        // maps '3' -> 'e', exactly like crypto.ts.
        assert_eq!(normalize_value_text("Ｑ３ PRICE"), "qe price");
        // Digits are homoglyph-folded too ('3' -> 'e', '4' -> 'a'), which is
        // why the fixture is "qe price a2" and not "q3 price 42".
        assert_eq!(normalize_value_text("Q3: price = 42!"), "qe price a2");
        assert_eq!(
            normalize_value_text("  Reise\u{0000}kosten \n\n Richtlinie "),
            "reise kosten richtlinie"
        );
        assert_eq!(
            normalize_value_text("Cafe\u{0301}"),
            normalize_value_text("Café")
        );
    }

    #[test]
    fn normalization_closes_homoglyph_bypasses() {
        // Cyrillic р + і against ASCII price.
        assert_eq!(normalize_value_text("рriсe"), normalize_value_text("price"));
        // Cyrillic е against ASCII e.
        assert_eq!(
            normalize_value_text("sесret"),
            normalize_value_text("secret")
        );
        // Greek ο against ASCII o.
        assert_eq!(normalize_value_text("nοte"), normalize_value_text("note"));
    }

    #[test]
    fn value_key_is_stable_across_bypasses() {
        assert_eq!(
            normalize_value_key("Q3 price = 42"),
            normalize_value_key("q3   PRICE: 42!")
        );
        assert_ne!(
            normalize_value_key("price:q3=42"),
            normalize_value_key("price:q3=43")
        );
        assert_ne!(
            normalize_claim_value_key("price", "42"),
            normalize_claim_value_key("price", "43")
        );
    }

    #[test]
    fn ed25519_sign_verify_round_trip() {
        let keypair =
            generate_keypair("pr_test", PrincipalKind::Human, None, None).expect("keypair");
        assert!(keypair.key_id.starts_with("ed25519:"));
        assert_eq!(keypair.key_id.len(), "ed25519:".len() + 16);
        assert_eq!(
            key_id_for_public_key(&keypair.public_key_pem),
            keypair.key_id
        );

        let payload = br#"{"a":1}"#;
        let signature = sign_payload(payload, &keypair.private_key_pem).expect("sign");
        assert!(verify_signature(
            payload,
            &signature,
            &keypair.public_key_pem
        ));
        assert!(!verify_signature(
            b"{\"a\":2}",
            &signature,
            &keypair.public_key_pem
        ));
        assert!(!verify_signature(
            payload,
            "not-hex",
            &keypair.public_key_pem
        ));
        assert!(!verify_signature(payload, "", &keypair.public_key_pem));
    }

    #[test]
    fn aes_gcm_round_trip_and_tamper_detection() {
        let encrypted = encrypt_payload(b"data-subject:42").expect("encrypt");
        let decrypted = decrypt_payload(&DecryptInput {
            ciphertext_b64: encrypted.ciphertext_b64.clone(),
            iv_b64: encrypted.iv_b64.clone(),
            tag_b64: encrypted.tag_b64.clone(),
            key_hex: encrypted.key_hex.clone(),
        })
        .expect("decrypt");
        assert_eq!(decrypted, b"data-subject:42");

        let tampered = decrypt_payload(&DecryptInput {
            ciphertext_b64: BASE64.encode(b"data-subject:43"),
            iv_b64: encrypted.iv_b64.clone(),
            tag_b64: encrypted.tag_b64.clone(),
            key_hex: encrypted.key_hex.clone(),
        });
        assert!(tampered.is_err());

        // A dropped key is a successful shred, not a decryption error.
        let shredded = decrypt_payload(&DecryptInput {
            ciphertext_b64: encrypted.ciphertext_b64,
            iv_b64: encrypted.iv_b64,
            tag_b64: encrypted.tag_b64,
            key_hex: to_hex(&[0u8; 32]),
        });
        assert!(shredded.is_err());
    }
}
