//! The host owns messages and may edit any old block in place. Never treat
//! object identity, a turn count, or a sampled prefix as proof of equality.
//! A native session retains only digests, the UTF-16 boundary and active IDs.
mod context;
mod project;
mod summary;

use blake3::{Hash, Hasher};
use napi::bindgen_prelude::Utf16String;
use napi_derive::napi;
use serde::Deserialize;
use serde_json::value::RawValue;
use std::borrow::Cow;
use std::collections::HashSet;

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct Source<'a> {
    #[serde(borrow)]
    kind: Option<Cow<'a, str>>,
    #[serde(borrow)]
    provider: Option<Cow<'a, str>>,
    #[serde(borrow)]
    model: Option<Cow<'a, str>>,
    #[serde(borrow)]
    call_id: Option<Cow<'a, str>>,
}

#[derive(Deserialize)]
struct Block<'a> {
    #[serde(borrow, rename = "type")]
    kind: Cow<'a, str>,
    #[serde(borrow)]
    text: Option<Cow<'a, str>>,
    #[serde(borrow)]
    id: Option<Cow<'a, str>>,
    #[serde(borrow)]
    name: Option<Cow<'a, str>>,
    #[serde(borrow)]
    arguments: Option<&'a RawValue>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Message<'a> {
    #[serde(borrow)]
    role: Cow<'a, str>,
    #[serde(borrow)]
    content: Option<Vec<Block<'a>>>,
    #[serde(borrow)]
    source: Option<Source<'a>>,
    #[serde(borrow)]
    tool_call_id: Option<Cow<'a, str>>,
    is_error: Option<bool>,
}

impl Message<'_> {
    fn call_id(&self) -> Option<&str> {
        self.tool_call_id
            .as_deref()
            .filter(|id| !id.is_empty())
            .or_else(|| self.source.as_ref()?.call_id.as_deref())
            .filter(|id| !id.is_empty())
    }

    fn checkpoint(&self) -> bool {
        if self.role != "user" {
            return false;
        }
        if let Some(tag) = self
            .source
            .as_ref()
            .and_then(|s| s.kind.as_deref())
            .filter(|tag| !tag.is_empty())
        {
            return tag == "compact-checkpoint";
        }
        let mut texts = self
            .content
            .iter()
            .flatten()
            .filter(|b| b.kind == "text")
            .filter_map(|b| b.text.as_deref());
        let Some(first) = texts.next() else {
            return false;
        };
        if let Some(second) = texts.next() {
            let mut all = String::with_capacity(first.len() + second.len());
            all.push_str(first);
            all.push_str(second);
            all.extend(texts);
            checkpoint(&all)
        } else {
            checkpoint(first)
        }
    }
}

fn checkpoint(s: &str) -> bool {
    s.contains("<compacted-summary>") && s.contains("</compacted-summary>")
}

// ECMAScript WhiteSpace + LineTerminator. Rust's trim() also removes NEL
// (U+0085) and omits the BOM (U+FEFF).
fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| c == '\u{feff}' || c != '\u{85}' && c.is_whitespace())
}

#[napi]
pub fn gpt_user_kind(text: String) -> u32 {
    if checkpoint(&text) {
        return 2;
    }
    let text = js_trim(&text);
    if text.is_empty() {
        return 3;
    }
    u32::from(
        [
            "Current runtime context.",
            "Time sampled while preparing turn",
            "<system-reminder>",
            "## Referenced sessions",
            "[model changed:",
            "This is an automatically generated checkpoint",
        ]
        .iter()
        .any(|s| text.starts_with(s)),
    )
}

#[derive(Default)]
#[napi]
pub struct GptHistory {
    prefix: Option<Hash>,
    end: usize,
    answer: Option<Hash>,
    call_ids: Vec<String>,
}

fn bytes(units: &[u16]) -> &[u8] {
    bytemuck::cast_slice(units)
}

struct Frame<T> {
    kind: u16,
    body: T,
    source: Option<T>,
}

// A frame's declared UTF-16 length delimits even lone surrogate code units.
// Tags 4..7 retain the exact source JSON and the host's property order.
// Decode only for a cold replay or for the new suffix of a live conversation.
fn read_frame(packed: &[u16]) -> Option<(Frame<&[u16]>, &[u16])> {
    let [tag, lo, hi, rest @ ..] = packed else {
        return None;
    };
    let len = usize::from(*lo) | (usize::from(*hi) << 16);
    let (body, remaining) = rest.split_at_checked(len)?;
    let frame = match tag {
        0..=2 => Frame {
            kind: *tag,
            body,
            source: None,
        },
        4..=7 => {
            let [lo, hi, data @ ..] = body else {
                return None;
            };
            let len = usize::from(*lo) | (usize::from(*hi) << 16);
            let (source, text) = data.split_at_checked(len)?;
            Frame {
                kind: 1 + (tag & 1),
                body: text,
                source: Some(source),
            }
        }
        _ => return None,
    };
    Some((frame, remaining))
}

fn unpack(mut packed: &[u16]) -> Option<Vec<Frame<String>>> {
    let mut frames = Vec::new();
    while !packed.is_empty() {
        let (row, rest) = read_frame(packed)?;
        frames.push(Frame {
            kind: row.kind,
            body: String::from_utf16(row.body).ok()?,
            source: row.source.map(String::from_utf16).transpose().ok()?,
        });
        packed = rest;
    }
    Some(frames)
}

fn messages(frames: &[Frame<String>]) -> Option<Vec<Message<'_>>> {
    frames
        .iter()
        .map(|row| match row.kind {
            0 => serde_json::from_str(&row.body).ok(),
            1 | 2 => Some(Message {
                role: Cow::Borrowed(if row.kind == 1 { "user" } else { "assistant" }),
                content: Some(vec![Block {
                    kind: Cow::Borrowed("text"),
                    text: Some(Cow::Borrowed(&row.body)),
                    name: None,
                    id: None,
                    arguments: None,
                }]),
                source: row
                    .source
                    .as_deref()
                    .map(serde_json::from_str)
                    .transpose()
                    .ok()?,
                tool_call_id: None,
                is_error: None,
            }),
            _ => None,
        })
        .collect()
}

impl GptHistory {
    fn reset(&mut self, packed: &[u16]) {
        self.end = packed.len();
        self.prefix = Some(blake3::hash(bytes(&packed[..self.end])));
        self.answer = None;
        self.call_ids.clear();
    }

    // None means a representation outside the normal DSH schema (e.g.
    // JS permits lone surrogates in strings). Let JS check the *same*
    // suffix in that case. Never bypass the prefix comparison.
    fn verify_suffix(
        &self,
        suffix: &[u16],
        provider: &str,
        model: Option<&str>,
        plain_tokens: &mut i32,
    ) -> Option<bool> {
        let frames = unpack(suffix)?;
        let list = messages(&frames)?;
        let Some((reply, rest)) = list.split_first() else {
            return Some(false);
        };
        if reply.role != "assistant" || rest.is_empty() {
            return Some(false);
        }
        if let Some(source) = &reply.source
            && (source
                .provider
                .as_deref()
                .is_some_and(|s| !s.is_empty() && s != provider)
                || source
                    .model
                    .as_deref()
                    .is_some_and(|s| !s.is_empty() && Some(s) != model))
        {
            return Some(false);
        }
        let mut answer = Vec::new();
        let mut ids = self.call_ids.iter();
        for block in reply.content.as_ref()? {
            match block.kind.as_ref() {
                "text" => answer.extend(block.text.as_deref()?.encode_utf16()),
                "tool-call" if ids.next().map(String::as_str) == Some(block.id.as_deref()?) => (),
                "reasoning" => (),
                _ => return Some(false),
            }
        }
        if ids.next().is_some() || self.answer != Some(blake3::hash(bytes(&answer))) {
            return Some(false);
        }
        if self.call_ids.is_empty() {
            // The common follow-up is exactly one non-empty user text.
            // Its original V8 string can be passed straight to turn/start.
            if let [
                _,
                Frame {
                    kind: 1,
                    body: text,
                    source: None,
                },
            ] = frames.as_slice()
                && !text.is_empty()
            {
                if checkpoint(text) {
                    return Some(false);
                }
                *plain_tokens = i32::try_from(context::estimate_str(text) + 4).ok()?;
                return Some(true);
            }
            return Some(rest.iter().all(|m| {
                matches!(m.role.as_ref(), "user" | "system" | "developer") && !m.checkpoint()
            }));
        }
        if rest.len() != self.call_ids.len() {
            return Some(false);
        }
        let mut outstanding: HashSet<_> = self.call_ids.iter().map(String::as_str).collect();
        Some(
            rest.iter()
                .all(|m| m.role == "tool" && m.call_id().is_some_and(|id| outstanding.remove(id))),
        )
    }
}

#[napi]
impl GptHistory {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    #[napi]
    pub fn snapshot(&mut self, packed: Utf16String) {
        self.reset(&packed);
    }

    #[napi]
    pub fn record_answer(&mut self, text: Utf16String, ids: Vec<String>) {
        self.answer = Some(blake3::hash(bytes(&text)));
        self.call_ids = ids;
    }

    #[napi]
    pub fn matches_answer(&self, text: Utf16String, ids: Vec<String>) -> bool {
        self.answer == Some(blake3::hash(bytes(&text))) && self.call_ids == ids
    }

    #[napi]
    pub fn matches(&self, packed: Utf16String) -> bool {
        packed.len() == self.end && self.prefix == Some(blake3::hash(bytes(&packed[..self.end])))
    }

    // Null delegates a non-standard suffix to the host, -1 rejects reuse,
    // 0 needs the general projector, >0 is a ready plain-input token count.
    #[napi]
    pub fn extend(
        &mut self,
        packed: Utf16String,
        provider: String,
        model: Option<String>,
        json_suffix: Option<Utf16String>,
    ) -> Option<i32> {
        // A dense tool transcript uses the host JSON array without its
        // closing bracket as its stamp. Validate the delimiter as well.
        if packed.len() <= self.end || json_suffix.is_some() && packed[self.end] != u16::from(b',')
        {
            return Some(-1);
        }
        let mut hasher = Hasher::new();
        hasher.update(bytes(&packed[..self.end]));
        let suffix = json_suffix.as_deref().unwrap_or(&packed[self.end..]);
        let mut plain_tokens = 0;
        if self.prefix != Some(hasher.finalize())
            || !self.verify_suffix(suffix, &provider, model.as_deref(), &mut plain_tokens)?
        {
            return Some(-1);
        }
        // Commit only after all edit, authority, checkpoint and ID guards.
        let end = packed.len();
        hasher.update(bytes(&packed[self.end..end]));
        self.prefix = Some(hasher.finalize());
        self.end = end;
        self.answer = None;
        self.call_ids.clear();
        Some(plain_tokens)
    }

    // A cold replay needs both a fresh stamp and a typed projection. Cross
    // the Node-API boundary once for the transcript, even for large prompts.
    #[napi]
    pub fn open(
        &mut self,
        packed: Utf16String,
        aliases: String,
        estimate: bool,
    ) -> napi::Result<Option<project::GptProjection>> {
        self.reset(&packed);
        project::gpt_project(packed, aliases, estimate)
    }
}

#[napi]
pub fn gpt_signature(json: Utf16String) -> String {
    blake3::hash(bytes(&json)).to_hex().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn packed(frames: &[(u16, &str)]) -> Utf16String {
        let mut out = Vec::new();
        for (tag, body) in frames {
            let n = body.encode_utf16().count();
            out.extend([*tag, n as u16, (n >> 16) as u16]);
            out.extend(body.encode_utf16());
        }
        out.into()
    }

    #[test]
    fn notices_and_checkpoints_are_distinct_from_real_requests() {
        assert_eq!(gpt_user_kind("User entered text".into()), 0);
        assert_eq!(gpt_user_kind("\u{feff}  <system-reminder>host".into()), 1);
        assert_eq!(
            gpt_user_kind("<compacted-summary>X</compacted-summary>".into()),
            2
        );
        assert_eq!(gpt_user_kind(" \t\n\u{3000}".into()), 3);
        assert_eq!(gpt_user_kind("\u{85}".into()), 0);
    }

    #[test]
    fn signature_retains_model_and_utf16_distinctions() {
        let key = |v: &str| gpt_signature(v.to_owned().into());
        assert_eq!(key("same"), key("same"));
        assert_ne!(key("model-1"), key("model-2"));
        assert_ne!(gpt_signature(vec![0xd800].into()), key("\u{fffd}"));
    }

    #[test]
    fn leading_system_instructions_keep_paragraphs_and_reject_non_text() {
        let leading = r#"{"role":"system","content":[{"type":"text","text":" A"},{"type":"text","text":""},{"type":"text","text":"B "}]}"#;
        assert_eq!(
            project::gpt_prompt(" C ".into(), packed(&[(0, leading)]))
                .unwrap()
                .as_deref(),
            Some("C\n\nA\n\nB")
        );
        let invalid = r#"{"role":"system","content":[{"type":"image"}]}"#;
        assert!(project::gpt_prompt(String::new(), packed(&[(0, invalid)])).is_err());
    }

    #[test]
    fn history_keeps_last_good_stamp_until_an_extension_is_accepted() {
        let mut state = GptHistory::new();
        state.snapshot(packed(&[(1, "old")]));
        state.record_answer("OK".to_owned().into(), vec![]);
        for bad in [
            [(1, "bad"), (2, "OK"), (1, "next")],
            [(1, "old"), (2, "no"), (1, "next")],
            [
                (1, "old"),
                (2, "OK"),
                (1, "<compacted-summary>X</compacted-summary>"),
            ],
        ] {
            assert_eq!(state.extend(packed(&bad), "p".into(), None, None), Some(-1));
            assert!(state.matches(packed(&[(1, "old")])));
        }
        let valid = [(1, "old"), (2, "OK"), (1, "next")];
        assert_eq!(
            state.extend(packed(&valid), "p".into(), None, None),
            Some(6)
        );
        assert!(state.matches(packed(&valid)));
        assert!(!state.matches_answer("OK".to_owned().into(), vec![]));
    }

    #[test]
    fn malformed_frames_and_isolated_surrogates_request_host_projection() {
        for body in [
            vec![1],
            vec![1, 90, 0],
            vec![3, 1, 0, 0],
            vec![2, 1, 0, 0xdc00],
        ] {
            assert!(unpack(&body).is_none());
        }
    }

    #[test]
    fn plain_wire_items_are_single_line_and_roundtrip_unicode_and_controls() {
        let payload = format!(
            "{}\n\"\\\\🪶\u{2028}测试",
            (0_u8..=127).map(char::from).collect::<String>()
        );
        let input = packed(&[(1, &payload), (2, "text"), (1, "question")]);
        let result = project::gpt_project(input, String::new(), true)
            .unwrap()
            .unwrap();
        let line = String::from_utf16(&result.items_json).unwrap();
        assert!(!line.contains(['\n', '\r']));
        let items: serde_json::Value = serde_json::from_str(&line).unwrap();
        assert_eq!(items[0]["content"][0]["text"], payload);
        assert_eq!(items[1]["content"][0]["type"], "output_text");
        assert_eq!(result.input_blocks, [0]);
    }
}
