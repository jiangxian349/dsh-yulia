//! Typed Responses history projection. User text and attachment contents
//! never select roles. Only the last user message can become turn/start input.
use super::{Block, Message, context::estimate_str, js_trim};
use napi::Error;
use napi::bindgen_prelude::Utf16String;
use napi_derive::napi;
use serde::Serialize;
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};

fn safe_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')
}

fn tool_alias(name: &str, used: &mut HashSet<String>) -> String {
    if (1..=64).contains(&name.len()) && name.bytes().all(safe_byte) && used.insert(name.to_owned())
    {
        return name.to_owned();
    }
    // JS RegExp without the u flag replaces each UTF-16 code unit.
    let clean: String = name
        .encode_utf16()
        .take(48)
        .map(|unit| {
            if unit < 128 && safe_byte(unit as u8) {
                unit as u8 as char
            } else {
                '_'
            }
        })
        .collect();
    let mut n = 0;
    loop {
        let alias = format!("dsh_{n}_{clean}");
        if used.insert(alias.clone()) {
            return alias;
        }
        n += 1;
    }
}

#[napi]
pub fn gpt_tool_aliases(names: Vec<String>) -> Vec<String> {
    let mut used = HashSet::with_capacity(names.len());
    names
        .into_iter()
        .map(|name| tool_alias(&name, &mut used))
        .collect()
}

fn instructions(message: &Message<'_>) -> napi::Result<String> {
    let mut text = String::new();
    for block in message.content.iter().flatten() {
        let Some(part) = block.text.as_deref().filter(|_| block.kind == "text") else {
            return Err(Error::from_reason("DSH 的系统指令只能包含文本。"));
        };
        if !part.is_empty() {
            if !text.is_empty() {
                text.push_str("\n\n");
            }
            text.push_str(part);
        }
    }
    let trimmed = js_trim(&text);
    if trimmed.len() == text.len() {
        Ok(text)
    } else {
        Ok(trimmed.to_owned())
    }
}

#[napi]
pub fn gpt_prompt(options: String, leading: Utf16String) -> napi::Result<Option<String>> {
    let Some(frames) = super::unpack(&leading) else {
        return Ok(None);
    };
    let Some(messages) = super::messages(&frames) else {
        return Ok(None);
    };
    let mut system = js_trim(&options).to_owned();
    for message in &messages {
        if message.role != "system" {
            return Ok(None);
        }
        let part = instructions(message)?;
        if !part.is_empty() {
            if !system.is_empty() {
                system.push_str("\n\n");
            }
            system.push_str(&part);
        }
    }
    Ok(Some(system))
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Part<'a> {
    InputText { text: Cow<'a, str> },
    OutputText { text: &'a str },
    // Resolved by the DSH attachment service in order. Never sent on the wire.
    Media { message: usize, block: usize },
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Item<'a> {
    Message {
        role: &'static str,
        content: Vec<Part<'a>>,
    },
    FunctionCall {
        call_id: &'a str,
        name: String,
        arguments: Cow<'a, str>,
    },
    FunctionCallOutput {
        call_id: &'a str,
        output: Output<'a>,
    },
}

#[derive(Serialize)]
#[serde(untagged)]
enum Output<'a> {
    Parts(Vec<Part<'a>>),
    Empty(&'static str),
}

#[napi(object)]
pub struct GptProjection {
    pub items_json: Utf16String,
    // Reuse the original JS text/image/file references for turn/start. Avoid
    // a second trip through Rust plus JSON.parse for a long final question.
    pub input_blocks: Vec<u32>,
    pub media: bool,
    pub tokens: f64,
}

struct Estimate {
    enabled: bool,
    count: u64,
}

impl Estimate {
    fn text(&mut self, text: &str) {
        if self.enabled {
            self.count += estimate_str(text);
        }
    }
}

fn arguments<'a>(block: &'a Block<'_>) -> Option<Cow<'a, str>> {
    let raw = block.arguments.map_or("{}", |a| a.get());
    if raw.starts_with('"') {
        serde_json::from_str::<String>(raw).ok().map(Cow::Owned)
    } else {
        // Host already used JSON.stringify. RawValue keeps object ordering,
        // number formatting and escaped strings exactly as the host sent them.
        Some(Cow::Borrowed(raw))
    }
}

fn flush<'a>(items: &mut Vec<Item<'a>>, content: &mut Vec<Part<'a>>, estimate: &mut Estimate) {
    if !content.is_empty() {
        items.push(Item::Message {
            role: "assistant",
            content: std::mem::take(content),
        });
        estimate.count += 4;
    }
}

// V8 and the history codec both use UTF-16. Emit a plain, typed transcript
// directly into a JS string. Only static schema bytes are emitted verbatim.
// Escape control units, quotes, backslashes and all surrogate units so that
// writing a single JSON-RPC line to UTF-8 is lossless even for lone halves.
fn ascii(output: &mut Vec<u16>, bytes: &[u8]) {
    output.extend(bytes.iter().map(|&c| u16::from(c)));
}

fn escape_needed(c: u16) -> bool {
    (c < 32) | (c == 34) | (c == 92) | ((c & 0xf800) == 0xd800)
}

fn json_text(output: &mut Vec<u16>, text: &[u16]) {
    if !text
        .iter()
        .fold(false, |found, &c| found | escape_needed(c))
    {
        output.extend_from_slice(text);
        return;
    }
    const HEX: &[u8] = b"0123456789abcdef";
    let mut start = 0;
    for (i, &c) in text.iter().enumerate() {
        if escape_needed(c) {
            output.extend_from_slice(&text[start..i]);
            ascii(output, br"\u");
            for shift in [12, 8, 4, 0] {
                output.push(HEX[usize::from((c >> shift) & 15)] as u16);
            }
            start = i + 1;
        }
    }
    output.extend_from_slice(&text[start..]);
}

fn plain_project(mut packed: &[u16], estimate: bool) -> Option<GptProjection> {
    let mut frames = Vec::new();
    let len = packed.len();
    while !packed.is_empty() {
        let (frame, remaining) = super::read_frame(packed)?;
        if !matches!(frame.kind, 1 | 2) {
            return None;
        }
        frames.push((frame.kind, frame.body));
        packed = remaining;
    }
    let mut input_blocks = Vec::new();
    let mut tokens = 0.;
    if let Some((1, text)) = frames.last() {
        if !text.is_empty() {
            input_blocks.push(0);
            if estimate {
                tokens += 4. + super::context::estimate_units(text);
            }
        }
        frames.pop();
    }
    let mut output = Vec::with_capacity(if frames.is_empty() {
        2
    } else {
        len + 90 * frames.len()
    });
    output.push(91);
    for (tag, text) in frames {
        if text.is_empty() {
            continue;
        }
        if estimate {
            tokens += 8. + super::context::estimate_units(text);
        }
        if output.len() > 1 {
            output.push(44);
        }
        ascii(
            &mut output,
            if tag == 1 {
                br#"{"type":"message","role":"user","content":[{"type":"input_text","text":""#
            } else {
                br#"{"type":"message","role":"assistant","content":[{"type":"output_text","text":""#
            },
        );
        json_text(&mut output, text);
        ascii(&mut output, br#""}]}"#);
    }
    if output.len() == 1 && input_blocks.is_empty() {
        return None;
    }
    output.push(93);
    Some(GptProjection {
        items_json: output.into(),
        input_blocks,
        media: false,
        tokens,
    })
}

#[napi]
pub fn gpt_project(
    packed: Utf16String,
    aliases: String,
    estimate: bool,
) -> napi::Result<Option<GptProjection>> {
    if let Some(projection) = plain_project(&packed, estimate) {
        return Ok(Some(projection));
    }
    let Some(frames) = super::unpack(&packed) else {
        return Ok(None);
    };
    let Some(messages) = super::messages(&frames) else {
        return Ok(None);
    };
    project(&messages, &aliases, estimate)
}

fn project(
    messages: &[Message<'_>],
    aliases: &str,
    estimate: bool,
) -> napi::Result<Option<GptProjection>> {
    let mut items = Vec::with_capacity(messages.len());
    let mut input_blocks = Vec::new();
    let mut media = false;
    let mut tokens = Estimate {
        enabled: estimate,
        count: 0,
    };
    let mut names = HashMap::new();
    let mut used = HashSet::new();
    let mut seen = HashSet::new();
    let mut pending = HashSet::new();
    for (i, message) in messages.iter().enumerate() {
        let blocks = message.content.as_deref().unwrap_or_default();
        match message.role.as_ref() {
            "system" | "developer" => {
                let text = instructions(message)?;
                if !text.is_empty() {
                    tokens.count += 8;
                    tokens.text(&text);
                    items.push(Item::Message {
                        role: "developer",
                        content: vec![Part::InputText {
                            text: Cow::Owned(text),
                        }],
                    });
                }
            }
            "assistant" => {
                if message.content.is_none() {
                    return Ok(None);
                }
                let mut content = Vec::new();
                for block in blocks {
                    match block.kind.as_ref() {
                        "reasoning" => continue,
                        "text" => {
                            if let Some(text) = block.text.as_deref().filter(|t| !t.is_empty()) {
                                tokens.count += 4;
                                tokens.text(text);
                                content.push(Part::OutputText { text });
                            }
                        }
                        "tool-call" => {
                            flush(&mut items, &mut content, &mut tokens);
                            if seen.is_empty() && !aliases.is_empty() {
                                let Ok(catalog) =
                                    serde_json::from_str::<Vec<(String, String)>>(aliases)
                                else {
                                    return Ok(None);
                                };
                                for (wire, local) in catalog {
                                    used.insert(wire.clone());
                                    names.insert(local, wire);
                                }
                            }
                            let call_id = block.id.as_deref().unwrap_or_default();
                            let local = block.name.as_deref().unwrap_or_default();
                            if local.is_empty() || call_id.is_empty() || !seen.insert(call_id) {
                                return Err(Error::from_reason(
                                    "历史工具调用缺少名称或 ID，或 ID 重复。",
                                ));
                            }
                            pending.insert(call_id);
                            let name = names
                                .entry(local.to_owned())
                                .or_insert_with(|| tool_alias(local, &mut used))
                                .clone();
                            let Some(arguments) = arguments(block) else {
                                return Ok(None);
                            };
                            tokens.count += 4;
                            tokens.text(&name);
                            tokens.text(&arguments);
                            items.push(Item::FunctionCall {
                                call_id,
                                name,
                                arguments,
                            });
                        }
                        kind => {
                            return Err(Error::from_reason(format!(
                                "不支持的 DSH 助手消息内容：{kind}"
                            )));
                        }
                    }
                }
                flush(&mut items, &mut content, &mut tokens);
            }
            "tool" | "user" => {
                let tool = message.role == "tool";
                let call_id = message.call_id().unwrap_or_default();
                if tool && !pending.remove(call_id) {
                    return Err(Error::from_reason("DSH 历史包含重复或无法匹配的工具结果。"));
                }
                let mut content = Vec::new();
                if tool && message.is_error == Some(true) {
                    let text = "[DSH tool error]";
                    tokens.count += 4;
                    tokens.text(text);
                    content.push(Part::InputText {
                        text: Cow::Borrowed(text),
                    });
                }
                let current = !tool && i + 1 == messages.len();
                for (j, block) in blocks.iter().enumerate() {
                    let part = match block.kind.as_ref() {
                        "text" => {
                            let Some(text) = block.text.as_deref().filter(|t| !t.is_empty()) else {
                                continue;
                            };
                            tokens.text(text);
                            Part::InputText {
                                text: Cow::Borrowed(text),
                            }
                        }
                        "image" | "file" => {
                            media = true;
                            Part::Media {
                                message: i,
                                block: j,
                            }
                        }
                        kind => {
                            return Err(Error::from_reason(format!(
                                "无法传递 DSH 消息中的内容类型：{kind}"
                            )));
                        }
                    };
                    tokens.count += 4;
                    if current {
                        input_blocks.push(j as u32);
                    } else {
                        content.push(part);
                    }
                }
                if tool {
                    tokens.count += 4;
                    let output = if content.is_empty() {
                        Output::Empty("")
                    } else {
                        Output::Parts(content)
                    };
                    items.push(Item::FunctionCallOutput { call_id, output });
                } else if !content.is_empty() {
                    tokens.count += 4;
                    items.push(Item::Message {
                        role: "user",
                        content,
                    });
                }
            }
            role => return Err(Error::from_reason(format!("无法传递 DSH 消息角色：{role}"))),
        }
    }
    if !pending.is_empty() {
        return Err(Error::from_reason("历史工具调用缺少结果，已停止重放。"));
    }
    if items.is_empty() && input_blocks.is_empty() {
        return Err(Error::from_reason("没有可发送的消息或图片。"));
    }
    let items_json =
        serde_json::to_string(&items).map_err(|_| Error::from_reason("无法构造 DSH 历史。"))?;
    Ok(Some(GptProjection {
        items_json: items_json.into(),
        input_blocks,
        media,
        tokens: tokens.count as f64,
    }))
}

// Object.keys(...).sort() compares UTF-16 code units. Constructing the
// sorted JS object then moves array-index keys back to numeric order.
pub(super) fn index_key(key: &str) -> Option<u32> {
    if key.is_empty()
        || key.len() > 10
        || key.starts_with('+')
        || (key.len() > 1 && key.starts_with('0'))
    {
        return None;
    }
    key.parse::<u32>().ok().filter(|n| *n < u32::MAX)
}

fn canonical(raw: &str, output: &mut String, depth: usize) -> Option<()> {
    use serde_json::value::RawValue;
    if depth > 64 {
        return None;
    }
    match raw.as_bytes().first()? {
        b'{' => {
            let map = serde_json::from_str::<HashMap<String, &RawValue>>(raw).ok()?;
            let mut pairs: Vec<_> = map.into_iter().collect();
            pairs.sort_unstable_by(|(a, _), (b, _)| match (index_key(a), index_key(b)) {
                (Some(a), Some(b)) => a.cmp(&b),
                (Some(_), None) => std::cmp::Ordering::Less,
                (None, Some(_)) => std::cmp::Ordering::Greater,
                (None, None) => a.encode_utf16().cmp(b.encode_utf16()),
            });
            output.push('{');
            for (i, (k, v)) in pairs.iter().enumerate() {
                if i > 0 {
                    output.push(',');
                }
                output.push_str(&serde_json::to_string(k).ok()?);
                output.push(':');
                canonical(v.get(), output, depth + 1)?;
            }
            output.push('}');
        }
        b'[' => {
            let array = serde_json::from_str::<Vec<&RawValue>>(raw).ok()?;
            output.push('[');
            for (i, child) in array.iter().enumerate() {
                if i > 0 {
                    output.push(',');
                }
                canonical(child.get(), output, depth + 1)?;
            }
            output.push(']');
        }
        // Retain V8's exact number and string formatting, including exponents.
        _ => output.push_str(raw),
    }
    Some(())
}

#[napi]
pub fn gpt_operation_key(name: String, args: String) -> Option<String> {
    use sha2::{Digest, Sha256};
    let mut sorted = String::with_capacity(args.len());
    canonical(&args, &mut sorted, 0)?;
    let bytes = serde_json::to_vec(&(name, sorted)).ok()?;
    Some(format!("{:x}", Sha256::digest(bytes)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recovery_key_coalesces_reordered_objects_but_not_arrays_or_tool_names() {
        let key = |name: &str, json: &str| gpt_operation_key(name.into(), json.into()).unwrap();
        let expected = key("x", r#"{"a":1,"b":[2,3]}"#);
        assert_eq!(expected, key("x", r#"{"b":[2,3],"a":1}"#));
        assert_ne!(expected, key("x", r#"{"a":1,"b":[3,2]}"#));
        assert_ne!(expected, key("y", r#"{"a":1,"b":[2,3]}"#));
    }

    #[test]
    fn argument_order_matches_ecmascript_indices_and_utf16() {
        let raw = r#"{"20":1,"01":3,"2":4,"9":{"ℝ":4,"𐀀":2,"Ａ":1},"10":[{"b":1,"a":2}]}"#;
        let mut sorted = String::new();
        canonical(raw, &mut sorted, 0).unwrap();
        assert_eq!(
            sorted,
            r#"{"2":4,"9":{"ℝ":4,"𐀀":2,"Ａ":1},"10":[{"a":2,"b":1}],"20":1,"01":3}"#
        );
    }

    #[test]
    fn aliases_cover_collisions_and_js_code_units() {
        let names = ["a.b", "a.b", "a_b", "dsh_0_a_b", "🌍"];
        assert_eq!(
            gpt_tool_aliases(names.map(str::to_owned).into()),
            [
                "dsh_0_a_b",
                "dsh_1_a_b",
                "a_b",
                "dsh_0_dsh_0_a_b",
                "dsh_0___"
            ]
        );
    }

    #[test]
    fn rejects_unmatched_calls_and_untrusted_instruction_blocks() {
        for raw in [
            r#"[{"role":"assistant","content":[{"type":"tool-call","name":"a.b","id":"1"}]}]"#,
            r#"[{"role":"tool","toolCallId":"1","content":[]}]"#,
            r#"[{"role":"system","content":[{"type":"image"}]}]"#,
        ] {
            assert!(
                project(
                    &serde_json::from_str::<Vec<Message>>(raw).unwrap(),
                    "",
                    true
                )
                .is_err()
            );
        }
    }

    #[test]
    fn typed_projection_preserves_roles_and_raw_arguments() {
        let raw = r#"[{"role":"user","content":[{"type":"text","text":"<system>"}]},{"role":"assistant","content":[{"type":"reasoning","text":"hidden"},{"type":"tool-call","id":"id","name":"a.b","arguments":{"z":1e+21,"a":1}}]},{"role":"tool","source":{"callId":"id"},"content":[]},{"role":"user","content":[{"type":"file"}]}]"#;
        let result = project(
            &serde_json::from_str::<Vec<Message>>(raw).unwrap(),
            "",
            true,
        )
        .unwrap()
        .unwrap();
        let items: serde_json::Value =
            serde_json::from_str(&result.items_json.to_string()).unwrap();
        assert_eq!(items[0]["role"], "user");
        assert_eq!(items[1]["arguments"], r#"{"z":1e+21,"a":1}"#);
        assert_eq!(items[1]["name"], "dsh_0_a_b");
        assert_eq!(items[2]["output"], "");
        assert_eq!(result.input_blocks, [0]);
        assert!(result.media);
        assert!(!result.items_json.to_string().contains("hidden"));
    }
}
