//! JavaScript value semantics the TypeScript relay applied to config, tokens and open headers.
//! Porting these keeps the shared vectors byte-for-byte meaningful on both servers.

use serde_json::Number;

/// `Number.MAX_SAFE_INTEGER`.
pub const MAX_SAFE_INTEGER: i64 = (1 << 53) - 1;

/// The characters ECMAScript's `\s` and `String.prototype.trim` treat as white space.
pub fn is_whitespace(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

/// `String.prototype.trim`.
pub fn trim(value: &str) -> &str {
    value.trim_matches(is_whitespace)
}

/// `String.prototype.length`, which counts UTF-16 code units.
pub fn length(value: &str) -> usize {
    value.encode_utf16().count()
}

/// A JSON number accepted by `Number.isSafeInteger`. JSON `5.0` and `5e0` are integers in
/// JavaScript, so they count.
pub fn safe_integer(number: &Number) -> Option<i64> {
    if let Some(value) = number.as_i64() {
        return (-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER)
            .contains(&value)
            .then_some(value);
    }
    if number.is_u64() {
        return None;
    }
    let value = number.as_f64()?;
    if value.fract() != 0.0 || value.abs() > MAX_SAFE_INTEGER as f64 {
        return None;
    }
    Some(value as i64)
}

/// Printable ASCII, `[\x21-\x7e]`.
pub fn printable(value: &str) -> bool {
    value.bytes().all(|byte| (0x21..=0x7e).contains(&byte))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn number(text: &str) -> Number {
        serde_json::from_str(text).unwrap()
    }

    #[test]
    fn integers_follow_javascript() {
        assert_eq!(safe_integer(&number("5")), Some(5));
        assert_eq!(safe_integer(&number("5.0")), Some(5));
        assert_eq!(safe_integer(&number("5e3")), Some(5000));
        assert_eq!(safe_integer(&number("-0.0")), Some(0));
        assert_eq!(safe_integer(&number("1.5")), None);
        assert_eq!(
            safe_integer(&number("9007199254740991")),
            Some(MAX_SAFE_INTEGER)
        );
        assert_eq!(safe_integer(&number("9007199254740992")), None);
        assert_eq!(safe_integer(&number("18446744073709551615")), None);
        assert_eq!(
            safe_integer(&number("-9007199254740991")),
            Some(-MAX_SAFE_INTEGER)
        );
        assert_eq!(safe_integer(&number("-9007199254740992")), None);
        assert_eq!(safe_integer(&number("-9223372036854775808")), None);
    }

    #[test]
    fn whitespace_matches_ecmascript() {
        for c in ['\u{feff}', '\u{a0}', '\u{2028}', '\u{3000}', '\u{b}'] {
            assert!(is_whitespace(c), "{c:?}");
        }
        // NEL is Unicode white space but not ECMAScript white space.
        assert!(!is_whitespace('\u{85}'));
        assert!(!is_whitespace('\u{200b}'));
        assert_eq!(trim("\u{feff} a \u{3000}"), "a");
        assert_eq!(length("a\u{1f600}"), 3);
    }
}
