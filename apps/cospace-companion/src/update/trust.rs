//! Build-time release signing trust anchor, never sourced from the network.

use super::TrustedKey;

/// Return the build-configured release key, or no key for development builds.
///
/// An unconfigured build must report that update checking is unavailable; it
/// must never accept a key supplied by an extension, server, or runtime env.
pub fn configured_update_key() -> Option<TrustedKey<'static>> {
    let id = option_env!("COSPACE_UPDATE_KEY_ID")?;
    let value = option_env!("COSPACE_UPDATE_PUBLIC_KEY_HEX")?;
    if value.len() != 64 {
        return None;
    }
    let mut public_key = [0u8; 32];
    for (index, chunk) in value.as_bytes().chunks_exact(2).enumerate() {
        let text = std::str::from_utf8(chunk).ok()?;
        public_key[index] = u8::from_str_radix(text, 16).ok()?;
    }
    Some(TrustedKey { id, public_key })
}

#[cfg(test)]
mod tests {
    use super::configured_update_key;

    #[test]
    fn build_configuration_is_embedded_without_runtime_overrides() {
        let key = configured_update_key();
        assert_eq!(
            key.is_some(),
            option_env!("COSPACE_UPDATE_KEY_ID").is_some()
        );
        if let Some(key) = key {
            assert_eq!(Some(key.id), option_env!("COSPACE_UPDATE_KEY_ID"));
            let actual: String = key
                .public_key
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect();
            assert_eq!(
                Some(actual.as_str()),
                option_env!("COSPACE_UPDATE_PUBLIC_KEY_HEX")
            );
        }
    }
}
