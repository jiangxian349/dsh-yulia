//! Per-step Codex output ledger. The host still emits DSH blocks. This ledger
//! checks order, edits, replay and completeness without keeping a second copy
//! of an entire long reply. Counts are UTF-16 offsets, matching JS slice().
use std::collections::HashMap;

use blake3::{Hash, Hasher};
use napi::bindgen_prelude::Utf16String;
use napi_derive::napi;

const MAX_ITEMS: usize = 16_384;
const MAX_ID: usize = 4_096;
const MAX_TEXT: usize = 64 * 1024 * 1024;
const MAX_OPEN: usize = 1024;

fn digest(text: &[u16]) -> Hash {
    blake3::hash(bytemuck::cast_slice(text))
}

// ECMAScript WhiteSpace and LineTerminator, including BOM but not NEL.
fn has_text(text: &[u16]) -> bool {
    text.iter().any(|c| {
        !matches!(c,
        9..=13 | 32 | 160 | 0x1680 | 0x2000..=0x200a | 0x2028 | 0x2029 |
        0x202f | 0x205f | 0x3000 | 0xfeff)
    })
}

#[derive(Default)]
struct Prefix {
    digest: Hasher,
    units: usize,
    visible: bool,
}

#[derive(PartialEq, Eq)]
struct Complete {
    phase: Option<String>,
    text: Option<Hash>,
    null_phase: bool,
    null_text: bool,
}

#[derive(Default)]
#[napi]
pub struct GptReply {
    open: HashMap<Vec<u16>, Prefix>,
    done: HashMap<Vec<u16>, Complete>,
    partial: bool,
    compact: bool,
    has_section: bool,
    units: usize,
}

impl GptReply {
    fn reserve(&mut self, units: usize) -> Result<(), &'static str> {
        if units > MAX_TEXT - self.units {
            return Err("REPLY_LIMIT");
        }
        self.units += units;
        Ok(())
    }

    fn append(&mut self, id: &[u16], text: &[u16], reasoning: bool) -> Result<bool, &'static str> {
        if self.done.contains_key(id) {
            return Ok(false);
        }
        if id.len() > MAX_ID
            || (!reasoning && self.open.len() >= MAX_OPEN && !self.open.contains_key(id))
        {
            return Err("REPLY_LIMIT");
        }
        self.reserve(text.len())?;
        if !reasoning {
            if !self.open.contains_key(id) {
                self.open.insert(id.to_owned(), Prefix::default());
            }
            let pending = self.open.get_mut(id).ok_or("REPLY_MISSING")?;
            pending.digest.update(bytemuck::cast_slice(text));
            pending.units += text.len();
            pending.visible |= has_text(text);
        }
        Ok(true)
    }

    fn complete(
        &mut self,
        id: &[u16],
        phase: Option<String>,
        text: Option<&[u16]>,
        null_phase: bool,
        null_text: bool,
    ) -> Result<Option<u32>, &'static str> {
        if id.is_empty()
            || id.len() > MAX_ID
            || phase.as_ref().is_some_and(|p| p.len() > MAX_ID)
            || text.is_some_and(|s| s.len() > MAX_TEXT)
        {
            return Err("REPLY_LIMIT");
        }
        let entry = Complete {
            phase,
            text: text.map(digest),
            null_phase,
            null_text,
        };
        if let Some(previous) = self.done.get(id) {
            return if previous == &entry {
                Ok(None)
            } else {
                Err("REPLY_CONFLICT")
            };
        }
        if self.done.len() >= MAX_ITEMS {
            return Err("REPLY_LIMIT");
        }
        let prefix = self.open.get(id);
        let len = prefix.map_or(0, |p| p.units);
        let visible = if let Some(full) = text {
            if let Some(pending) = prefix {
                let part = full.get(..len).ok_or("REPLY_MISMATCH")?;
                let prior = if full.len() == len {
                    entry.text
                } else {
                    Some(digest(part))
                };
                if Some(pending.digest.finalize()) != prior {
                    return Err("REPLY_MISMATCH");
                }
            }
            // Summary sections are joined with two newlines. Charge once,
            // after duplicate detection, and never recount streamed text.
            let section = self.compact && entry.phase.as_deref() != Some("commentary");
            let separator = if section && self.has_section { 2 } else { 0 };
            self.reserve(full.len() - len + separator)?;
            self.has_section |= section;
            has_text(full)
        } else {
            if self.compact {
                return Err("REPLY_MISMATCH");
            }
            prefix.is_some_and(|p| p.visible)
        };
        if matches!(
            entry.phase.as_deref(),
            Some("commentary" | "partial_answer")
        ) {
            self.partial = true;
        } else if visible {
            self.partial = false;
        }
        self.open.remove(id);
        self.done.insert(id.to_owned(), entry);
        Ok(Some(len as u32))
    }
}

#[napi]
impl GptReply {
    #[napi(constructor)]
    pub fn new(compact: bool) -> Self {
        Self {
            compact,
            ..Self::default()
        }
    }

    #[napi]
    pub fn charge(&mut self, units: f64) -> napi::Result<()> {
        // Tool arguments are already serialized by the host. Charge their
        // UTF-16 length without copying a potentially large JSON string.
        if !(0.0..=MAX_TEXT as f64).contains(&units) || units.fract() != 0.0 {
            return Err(napi::Error::from_reason("REPLY_LIMIT"));
        }
        self.reserve(units as usize)
            .map_err(napi::Error::from_reason)
    }

    #[napi]
    pub fn delta(
        &mut self,
        id: Utf16String,
        text: Utf16String,
        reasoning: bool,
    ) -> napi::Result<bool> {
        self.append(&id, &text, reasoning)
            .map_err(napi::Error::from_reason)
    }

    #[napi]
    pub fn seal(
        &mut self,
        id: Utf16String,
        phase: Option<String>,
        text: Option<Utf16String>,
        null_phase: bool,
        null_text: bool,
    ) -> napi::Result<Option<u32>> {
        self.complete(
            &id,
            phase,
            text.as_ref().map(|s| &s[..]),
            null_phase,
            null_text,
        )
        .map_err(napi::Error::from_reason)
    }

    #[napi(getter)]
    pub fn incomplete(&self) -> bool {
        !self.open.is_empty() || (!self.compact && self.partial)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn active_reader_shares_one_limit_across_tools_reasoning_text_and_summary() {
        let mut r = GptReply::new(false);
        for invalid in [-1.0, 0.1, f64::NAN, f64::INFINITY, 4294967296.0] {
            assert!(r.charge(invalid).is_err());
        }
        r.charge((MAX_TEXT - 4) as f64).unwrap();
        assert!(r.append(&[1], &[0xd83d, 0xde00], true).unwrap());
        assert!(r.append(&[2], &[43], false).unwrap());
        assert_eq!(
            r.complete(&[2], None, Some(&[43, 44]), false, false),
            Ok(Some(1))
        );
        assert_eq!(
            r.complete(&[2], None, Some(&[43, 44]), false, false),
            Ok(None)
        );
        assert!(r.charge(1.0).is_err());
        assert_eq!(r.append(&[3], &[45], true), Err("REPLY_LIMIT"));
        assert_eq!(
            r.complete(&[3], None, Some(&[45]), false, false),
            Err("REPLY_LIMIT")
        );
        assert_eq!(r.units, MAX_TEXT);

        let mut compact = GptReply::new(true);
        compact.units = MAX_TEXT - 4;
        for id in [1, 2] {
            assert_eq!(
                compact.complete(&[id], None, Some(&[43]), false, false),
                Ok(Some(0))
            );
        }
        assert_eq!(compact.units, MAX_TEXT);
        assert_eq!(
            compact.complete(&[3], None, Some(&[43]), false, false),
            Err("REPLY_LIMIT")
        );
    }

    #[test]
    fn split_surrogates_and_duplicate_finals() {
        let mut r = GptReply::new(false);
        let id = [98];
        assert!(r.append(&id, &[0xd83d], false).unwrap());
        assert!(r.append(&id, &[0xde00], false).unwrap());
        let full = Some(&[0xd83d, 0xde00, 99][..]);
        assert_eq!(r.complete(&id, None, full, false, false), Ok(Some(2)));
        assert_eq!(r.complete(&id, None, full, false, false), Ok(None));
        assert_eq!(
            r.complete(&id, None, full, true, false),
            Err("REPLY_CONFLICT")
        );
        assert_eq!(
            r.complete(&id, None, Some(&[98]), false, false),
            Err("REPLY_CONFLICT")
        );
        assert!(!r.append(&id, &[97], false).unwrap());
        assert!(!r.incomplete());
    }

    #[test]
    fn interleaved_progress_does_not_count_as_an_answer() {
        let mut r = GptReply::new(false);
        r.append(&[1], &[42], false).unwrap();
        r.append(&[2], &[121], false).unwrap();
        r.complete(&[1], Some("commentary".into()), None, false, false)
            .unwrap();
        assert!(r.incomplete());
        assert_eq!(
            r.complete(&[2], None, Some(&[]), false, false),
            Err("REPLY_MISMATCH")
        );
        assert_eq!(
            r.complete(&[2], None, Some(&[122]), false, false),
            Err("REPLY_MISMATCH")
        );
        r.complete(&[2], None, Some(&[121]), false, false).unwrap();
        assert!(!r.incomplete());
        r.complete(
            &[3],
            Some("partial_answer".into()),
            Some(&[90]),
            false,
            false,
        )
        .unwrap();
        r.complete(&[4], None, Some(&[9, 32, 0xfeff]), false, false)
            .unwrap();
        assert!(r.incomplete());
    }

    #[test]
    fn require_explicit_complete_summary_and_bound_the_live_state() {
        let mut r = GptReply::new(true);
        for _ in 0..2048 {
            r.append(&[4], &[111; 512], false).unwrap();
        }
        assert_eq!(
            r.complete(&[4], None, None, false, false),
            Err("REPLY_MISMATCH")
        );
        assert_eq!(
            r.complete(&[4], None, Some(&vec![111; 1 << 20]), false, false),
            Ok(Some(1 << 20))
        );
        assert!(r.open.is_empty());
        assert_eq!(r.append(&[0; MAX_ID + 1], &[0], false), Err("REPLY_LIMIT"));
        r.units = MAX_TEXT;
        assert_eq!(r.append(&[3], &[33], false), Err("REPLY_LIMIT"));
    }
}
