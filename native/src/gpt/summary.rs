//! Validate the complete checkpoint before exposing any of it to DSH.
//! DSH chooses the prompt and markup. A valid summary is never rewritten.
use super::js_trim;
use napi_derive::napi;
use regex::Regex;
use serde::Deserialize;
use serde_json::Value;
use std::sync::LazyLock;

fn pattern(s: &str) -> Regex {
    // JS \s excludes NEL, and includes the byte order mark.
    Regex::new(&s.replace(
        r"\s",
        r"[\t-\r \u{A0}\u{1680}\u{2000}-\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}]",
    ))
    .expect("fixed summary pattern")
}

static BANNER: LazyLock<Regex> = LazyLock::new(|| {
    pattern(
        r"^(?:http(?:/[0-9.]+)?\s+)?(?:401|403|429|50[0234])(?:\s*[:：-]?\s*(?:unauthorized|forbidden|too many requests|internal server error|bad gateway|service unavailable|gateway timeout))?[\s.!。]*$",
    )
});
static ERROR: LazyLock<Regex> = LazyLock::new(|| {
    pattern(
        r"^(?:api|upstream|http|request)\s+(?:error|failed)\s*[:：]|^(?:resource_exhausted|rate_limit_exceeded|unavailable|quota_exhausted|deadline_exceeded|permission_denied|internal|unauthenticated)\s*[:(]",
    )
});
static FIRST_ERROR: LazyLock<Regex> = LazyLock::new(|| {
    pattern(
        r"^(?:error|failed)\s*[:：]|^(?:too many requests|quota exceeded|you have (?:hit|exhausted)|not signed in|authentication required|请求失败|服务不可用|额度已耗尽)",
    )
});
static RATE_LIMIT: LazyLock<Regex> = LazyLock::new(|| {
    pattern(r"429|quota|rate[^\n\r\u{2028}\u{2029}]limit|exhausted|too many requests|额度")
});
static PROGRESS: LazyLock<Regex> = LazyLock::new(|| {
    pattern(
        r"^(?:我(?:先|来|将|正在)|正在|稍等|请稍候|let me |i(?:'ll| will) |working on it)([^。\n.!?]{0,42})[。.!…]*$",
    )
});
static MARKER: LazyLock<Regex> = LazyLock::new(|| pattern(r"</?compacted-summary>"));
static START_FENCE: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"^(?i-u:\x60{3}(json)?)[ \t]*\r?\n"));
static END_FENCE: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?m)^\x60{3}[ \t]*\r?$"));
static JSON: LazyLock<Regex> =
    LazyLock::new(|| pattern(r#"^\{\s*(?:"|\}|$)|^\[\s*["{]|^null$|^"\s*"$"#));

#[derive(Debug, PartialEq)]
enum Rejection {
    Invalid(&'static str),
    Service(bool),
    HostJson,
}

use Rejection::{HostJson, Invalid, Service};

fn section(value: &str) -> Result<&str, Rejection> {
    let text = js_trim(value);
    let lower = text.to_ascii_lowercase();
    for (i, line) in lower.split('\n').enumerate() {
        let line = line.trim_start_matches(|c: char| {
            c == '\u{feff}' || c != '\u{85}' && c.is_whitespace() || "#>*⚠️❌✖-".contains(c)
        });
        if BANNER.is_match(line) || ERROR.is_match(line) || (i == 0 && FIRST_ERROR.is_match(line)) {
            return Err(Service(RATE_LIMIT.is_match(line)));
        }
    }
    if PROGRESS
        .captures(&lower)
        .is_some_and(|c| c[1].trim_end_matches('…').encode_utf16().count() <= 42)
    {
        return Err(Invalid("只收到进度说明。"));
    }
    if MARKER.is_match(&lower) {
        return Err(Invalid("摘要含有嵌套的历史标记。"));
    }
    Ok(text)
}

fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

fn structured(text: &str) -> Result<(), Rejection> {
    let mut body = text;
    let mut fenced = false;
    if let Some(fence) = START_FENCE.captures(text) {
        fenced = fence.get(1).is_some();
        let rest = &text[fence[0].len()..];
        if rest.contains(['\u{2028}', '\u{2029}']) || rest.replace("\r\n", "").contains('\r') {
            // ECMAScript multiline anchors also match around these separators.
            return Err(HostJson);
        }
        let Some(end) = END_FENCE.find(rest) else {
            return if fenced {
                Err(Invalid("JSON 摘要未完整结束。"))
            } else {
                Ok(())
            };
        };
        if end.end() != rest.len() {
            return Ok(());
        }
        body = js_trim(&rest[..end.start()]);
    }
    if !fenced && !JSON.is_match(body) && !(body.starts_with('[') && body.ends_with(']')) {
        return Ok(());
    }
    // JSON.parse accepts unpaired UTF-16 surrogates, very deep objects and
    // large exponents. Delegate parse errors to the original host validator.
    let parsed = serde_json::from_str::<Value>(body).map_err(|_| HostJson)?;
    let mut pending = vec![&parsed];
    let mut content = false;
    while let Some(v) = pending.pop() {
        match v {
            Value::String(s) => content |= !section(s)?.is_empty(),
            Value::Object(obj) => {
                if obj.get("error").is_some_and(truthy)
                    && obj.keys().all(|k| {
                        matches!(
                            k.as_str(),
                            "error" | "status" | "code" | "message" | "request_id"
                        )
                    })
                {
                    return Err(Invalid("收到服务错误。"));
                }
                // JSON.parse enumerates integer-index keys in ascending
                // order. Keep its exact error precedence for mixed keys.
                if obj
                    .keys()
                    .any(|key| super::project::index_key(key).is_some())
                {
                    return Err(HostJson);
                }
                pending.extend(obj.values());
            }
            Value::Array(a) => pending.extend(a),
            _ => (),
        }
    }
    if content {
        Ok(())
    } else {
        Err(Invalid("未收到摘要内容。"))
    }
}

#[derive(Deserialize)]
struct Completed {
    phase: Option<String>,
    text: Option<String>,
}

fn validate(items: &[Completed]) -> Result<String, Rejection> {
    let items = items
        .iter()
        .filter(|i| i.phase.as_deref() != Some("commentary"))
        .collect::<Vec<_>>();
    if items
        .last()
        .is_none_or(|i| i.phase.as_deref() == Some("partial_answer"))
    {
        return Err(Invalid("未收到最终摘要。"));
    }
    let mut result = String::new();
    for item in items {
        if !matches!(
            item.phase.as_deref(),
            None | Some("final_answer" | "partial_answer")
        ) {
            return Err(Invalid("未收到最终摘要。"));
        }
        let text = section(item.text.as_deref().ok_or(HostJson)?)?;
        if text.is_empty() {
            return Err(Invalid("未收到摘要内容。"));
        }
        structured(text)?;
        if !result.is_empty() {
            result.push_str("\n\n");
        }
        result.push_str(text);
    }
    Ok(result)
}

#[napi(object)]
pub struct GptSummary {
    pub text: String,
    pub code: Option<String>,
}

// A completed single-part summary already has a JS string. Validate it
// without wrapping it in JSON or copying its full contents back into V8.
#[napi]
pub fn gpt_valid_summary(units: napi::bindgen_prelude::Utf16String) -> bool {
    String::from_utf16(&units)
        .is_ok_and(|text| section(&text).is_ok_and(|s| !s.is_empty() && structured(s).is_ok()))
}

#[napi]
pub fn gpt_summary(completed: String) -> Option<GptSummary> {
    let items = serde_json::from_str::<Vec<Completed>>(&completed).ok()?;
    let (text, code) = match validate(&items) {
        Ok(text) => (text, None),
        Err(Service(limited)) => (
            "摘要包含服务错误，已停止压缩并保留原上下文。".to_owned(),
            Some(
                if limited {
                    "RATE_LIMIT"
                } else {
                    "INVALID_REQUEST"
                }
                .to_owned(),
            ),
        ),
        Err(Invalid(reason)) => (
            format!("压缩已停止，保留原上下文。{reason}"),
            Some("INVALID_REQUEST".to_owned()),
        ),
        Err(HostJson) => return None,
    };
    Some(GptSummary { text, code })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn direct_and_multipart_entry_points_validate_before_publication() {
        assert!(gpt_valid_summary(
            "# Goal\nAll steps verified.".to_owned().into()
        ));
        assert!(!gpt_valid_summary("正在整理…".to_owned().into()));
        let valid = gpt_summary(r#"[{"phase":"commentary","text":"ignored"},{"phase":"partial_answer","text":" First "},{"phase":"final_answer","text":"Last"}]"#.into()).unwrap();
        assert!(valid.code.is_none());
        assert_eq!(valid.text, "First\n\nLast");
        let invalid = gpt_summary(r#"[{"phase":"final_answer","text":"Draft"},{"phase":"final_answer","text":"429 Too Many Requests"}]"#.into()).unwrap();
        assert_eq!(invalid.code.as_deref(), Some("RATE_LIMIT"));
        assert!(!invalid.text.contains("Draft"));
        let incomplete =
            gpt_summary(r#"[{"phase":"partial_answer","text":"First"}]"#.into()).unwrap();
        assert_eq!(incomplete.code.as_deref(), Some("INVALID_REQUEST"));
    }

    #[test]
    fn service_banner_is_not_a_discussion() {
        for s in [
            "# 429 Too Many Requests",
            "⚠️ API Error: quota",
            "HTTP/1.1 429",
        ] {
            assert_eq!(section(s), Err(Service(true)));
        }
        for s in [
            "HTTP 503 resolved.",
            "排查 HTTP 429 已完成。",
            "I will review the logs. Done.",
        ] {
            assert_eq!(section(s), Ok(s));
        }
    }

    #[test]
    fn structured_errors_are_atomic() {
        assert_eq!(
            structured(r#"{"summary":["First","429"]}"#),
            Err(Service(true))
        );
        assert_eq!(
            structured(r#"{"error":{"message":"X"}}"#),
            Err(Invalid("收到服务错误。"))
        );
        assert_eq!(structured("[[Project]]\nNext step"), Ok(()));
        assert_eq!(structured(r#"{"error":null,"summary":"Passed"}"#), Ok(()));
    }

    #[test]
    fn utf16_limits_apply_to_progress_only() {
        assert_eq!(
            section(&format!("我先{}", "🪶".repeat(21))),
            Err(Invalid("只收到进度说明。"))
        );
        assert!(section(&format!("我先{}", "🪶".repeat(22))).is_ok());
    }
}
