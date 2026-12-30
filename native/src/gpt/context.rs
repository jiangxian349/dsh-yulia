//! All counts follow the host's JavaScript UTF-16 accounting. DSH's own
//! token meter, when available, remains authoritative over estimates.
use napi::bindgen_prelude::Utf16String;
use napi_derive::napi;
use serde::Deserialize;
use serde_json::{Value, value::RawValue};

fn tokens(units: u64) -> u64 {
    (units * 2).div_ceil(7)
}

pub(super) fn estimate_str(text: &str) -> u64 {
    if text.is_ascii() {
        return tokens(text.len() as u64);
    }
    // Every ASCII byte costs one, each UTF-8 leading byte four, with an
    // extra four on the leading byte of an astral character's surrogate pair.
    let mut units = 0_u64;
    for chunk in text.as_bytes().chunks(32_768) {
        let sum: u32 = chunk
            .iter()
            .map(|&b| u32::from(b < 128) + 4 * (u32::from(b >= 192) + u32::from(b >= 240)))
            .sum();
        units += sum as u64;
    }
    tokens(units)
}

#[napi]
pub fn gpt_estimate_text(text: Utf16String) -> f64 {
    estimate_units(&text)
}

pub(super) fn estimate_units(text: &[u16]) -> f64 {
    let non_ascii = text
        .chunks(32_768)
        .map(|chunk| chunk.iter().map(|&u| u32::from(u >= 128)).sum::<u32>() as u64)
        .sum::<u64>();
    tokens(text.len() as u64 + 3 * non_ascii) as f64
}

const MAX_WINDOW: u32 = 10_000_000;
const DEFAULT_WINDOW: u32 = 128_000;

fn positive(n: f64) -> bool {
    n.fract() == 0. && n > 0. && n <= 9_007_199_254_740_991.
}

fn window(n: f64) -> Option<u32> {
    (positive(n) && n <= MAX_WINDOW as f64).then_some(n as u32)
}

#[napi(object)]
pub struct GptLimits {
    pub advertised: u32,
    pub input: u32,
    #[napi(js_name = "override")]
    pub model_override: Option<u32>,
}

#[napi]
pub fn gpt_context_limits(
    manual: bool,
    configured: f64,
    reported: f64,
    reserve: f64,
    effective: f64,
    maximum: f64,
    percent: f64,
) -> GptLimits {
    let maximum = window(maximum).unwrap_or(MAX_WINDOW);
    let requested = window(configured)
        .filter(|_| manual)
        .map(|n| n.min(maximum));
    let measured = window(reported).filter(|&n| n <= maximum);
    let percent = window(percent).filter(|n| *n <= 100).unwrap_or(100);
    let model_override = requested.map(|n| (n * 100).div_ceil(percent));
    let physical = match requested {
        Some(n) => n.min(measured.unwrap_or(n)),
        None => measured
            .or_else(|| window(effective))
            .unwrap_or(DEFAULT_WINDOW),
    };
    let advertised = if positive(configured) {
        physical.min(configured as u32)
    } else {
        physical
    };
    let input = if positive(reserve) {
        advertised.saturating_sub(reserve as u32)
    } else {
        advertised
    };
    GptLimits {
        advertised,
        input,
        model_override,
    }
}

#[derive(Deserialize)]
struct Catalog<'a> {
    #[serde(borrow)]
    models: Vec<&'a RawValue>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Model {
    slug: Value,
    context_window: Value,
    max_context_window: Value,
    effective_context_window_percent: Value,
}

#[napi(object)]
pub struct GptWindow {
    pub slug: String,
    pub effective: u32,
    pub maximum: Option<u32>,
    pub percent: u32,
}

fn read_windows(bytes: &[u8]) -> Option<Vec<GptWindow>> {
    // A serde struct also accepts positional arrays. Such arrays in the
    // optional cache must never override a real model's context limit.
    let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
    if bytes.iter().find(|c| !c.is_ascii_whitespace()) != Some(&b'{') {
        return None;
    }
    let catalog: Catalog<'_> = serde_json::from_slice(bytes).ok()?;
    let models = catalog
        .models
        .into_iter()
        .map(RawValue::get)
        .filter(|value| value.starts_with('{'))
        .map(serde_json::from_str::<Model>)
        .collect::<Result<Vec<_>, _>>()
        .ok()?;
    Some(
        models
            .into_iter()
            .filter_map(|row| {
                let slug = row.slug.as_str()?.to_owned();
                let context = window(row.context_window.as_f64()?)?;
                let percent = row
                    .effective_context_window_percent
                    .as_f64()
                    .and_then(window)
                    .filter(|&n| n <= 100)
                    .unwrap_or(100);
                let effective = context * percent / 100;
                if effective == 0 {
                    return None;
                }
                let maximum = row
                    .max_context_window
                    .as_f64()
                    .and_then(window)
                    .filter(|&n| n >= context)
                    .map(|n| n * percent / 100);
                Some(GptWindow {
                    slug,
                    effective,
                    maximum,
                    percent,
                })
            })
            .collect(),
    )
}

#[napi]
pub fn gpt_model_windows(bytes: &[u8]) -> Option<Vec<GptWindow>> {
    read_windows(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn estimates_count_utf16_units_including_surrogate_pairs() {
        for text in ["", "abc", "中🙂\u{feff}", "a\r\n\0界", "𐐀"] {
            let expected = (text
                .encode_utf16()
                .map(|u| if u < 128 { 1. } else { 4. })
                .sum::<f64>()
                / 3.5)
                .ceil();
            assert_eq!(estimate_str(text) as f64, expected);
            assert_eq!(gpt_estimate_text(text.to_owned().into()), expected);
        }
        assert_eq!(gpt_estimate_text(vec![0xd800, 0xdc00, 0xd800].into()), 4.);
    }

    #[test]
    fn manual_cap_and_output_reserve_are_applied_once() {
        let limits = gpt_context_limits(true, 999999., 900000., 4000., 258400., 828400., 95.);
        assert_eq!(limits.advertised, 828400);
        assert_eq!(limits.input, 824400);
        assert_eq!(limits.model_override, Some(872000));
        let limits = gpt_context_limits(false, 70000., f64::NAN, 80000., 0., 0., 0.);
        assert_eq!(limits.advertised, 70000);
        assert_eq!(limits.input, 0);
        assert_eq!(limits.model_override, None);
    }

    #[test]
    fn optional_registry_drops_non_numeric_and_ignores_private_fields() {
        let rows = read_windows(br#"{"models":[null,{"slug":"m","context_window":2000,"effective_context_window_percent":95,"max_context_window":3000,"base_instructions":"private"},{"slug":"bad","context_window":"1000"}]}"#).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].slug, "m");
        assert_eq!(rows[0].effective, 1900);
        assert_eq!(rows[0].maximum, Some(2850));
    }

    #[test]
    fn positional_arrays_cannot_inflate_an_existing_model_window() {
        let rows = read_windows(br#" {"models":[{"slug":"small","context_window":1234},["small",9999999,9999999,100]]}"#).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].effective, 1234);
        assert_eq!(rows[0].maximum, None);
        assert!(gpt_model_windows(br#"[[{"slug":"small","context_window":1234}]]"#).is_none());
    }
}
