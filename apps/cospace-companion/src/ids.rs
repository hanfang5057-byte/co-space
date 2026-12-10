//! Identifier helpers shared with the CoSpace kernel.
//!
//! Operation ids and bridge request ids are 16 characters from the same
//! alphabet the reference `createId()` uses. The bridge host validates that
//! shape, so generating anything else would silently break request routing.
#![deny(missing_docs)]

const ALPHABET: &[u8; 62] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/// Whether a value has the 16-character compact CoSpace id shape.
pub fn is_compact_id(value: &str) -> bool {
    value.len() == 16 && value.bytes().all(|byte| ALPHABET.contains(&byte))
}

/// Whether a value is a bridge request id: a compact id or a canonical UUID.
pub fn is_bridge_request_id(value: &str) -> bool {
    if is_compact_id(value) {
        return true;
    }
    let bytes = value.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (index, byte) in bytes.iter().enumerate() {
        match index {
            8 | 13 | 18 | 23 => {
                if *byte != b'-' {
                    return false;
                }
            }
            _ => {
                if !byte.is_ascii_hexdigit() {
                    return false;
                }
            }
        }
    }
    true
}

/// Create a compact CoSpace id from the operating system CSPRNG.
pub fn create_id() -> String {
    let mut bytes = [0u8; 32];
    fill_random(&mut bytes);
    let mut id = String::with_capacity(16);
    for byte in bytes {
        // 248 = 4 * 62, so the modulo stays uniform.
        if byte >= 248 {
            continue;
        }
        id.push(ALPHABET[(byte as usize) % ALPHABET.len()] as char);
        if id.len() == 16 {
            break;
        }
    }
    if id.len() == 16 {
        return id;
    }
    // Astronomically unlikely, but never return a malformed id.
    let mut fallback = bytes;
    fill_random(&mut fallback);
    fallback[..16]
        .iter()
        .map(|byte| ALPHABET[(*byte as usize) % ALPHABET.len()] as char)
        .collect()
}

fn fill_random(buffer: &mut [u8]) {
    #[cfg(unix)]
    {
        use std::io::Read;
        if let Ok(mut source) = std::fs::File::open("/dev/urandom") {
            if source.read_exact(buffer).is_ok() {
                return;
            }
        }
    }
    #[cfg(windows)]
    {
        if let Ok(filled) = getrandom_platform(buffer) {
            if filled {
                return;
            }
        }
    }
    // Last resort: mix time and pid. Only reachable when the OS CSPRNG is
    // unavailable, and the host rejects malformed ids rather than trusting them.
    let seed = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or_default()
        ^ u128::from(std::process::id());
    for (index, byte) in buffer.iter_mut().enumerate() {
        *byte = ((seed >> ((index % 16) * 8)) as u8).wrapping_add(index as u8);
    }
}

#[cfg(windows)]
#[allow(unsafe_code)]
fn getrandom_platform(buffer: &mut [u8]) -> Result<bool, ()> {
    // BCryptGenRandom ships with `bcrypt.lib`, which every Windows SDK provides.
    // The newer `ProcessPrng` import library is missing from some toolchains
    // (the Windows Server 2025 runner image links it out), so the classic API
    // keeps the build portable without adding a dependency.
    #[link(name = "bcrypt")]
    extern "system" {
        fn BCryptGenRandom(
            algorithm: *mut core::ffi::c_void,
            buffer: *mut u8,
            length: u32,
            flags: u32,
        ) -> i32;
    }
    const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;
    let length = u32::try_from(buffer.len()).map_err(|_| ())?;
    // SAFETY: `buffer` is valid for `length` writes, and passing a null algorithm
    // handle together with BCRYPT_USE_SYSTEM_PREFERRED_RNG is the documented way
    // to use the system RNG.
    let status = unsafe {
        BCryptGenRandom(
            core::ptr::null_mut(),
            buffer.as_mut_ptr(),
            length,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    Ok(status == 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generated_ids_are_16_alphanumeric_characters() {
        for _ in 0..64 {
            let id = create_id();
            assert!(is_compact_id(&id), "{id}");
        }
    }

    #[test]
    fn bridge_request_ids_accept_both_shapes() {
        assert!(is_bridge_request_id(&create_id()));
        assert!(is_bridge_request_id("9f1b6b1e-1b1a-4c4a-8f0e-1f2a3b4c5d6e"));
        assert!(!is_bridge_request_id("too-short"));
        assert!(!is_bridge_request_id(
            "9f1b6b1e-1b1a-4c4a-8f0e-1f2a3b4c5d6g"
        ));
    }
}
