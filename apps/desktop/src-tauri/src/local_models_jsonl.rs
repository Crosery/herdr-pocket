//! Tail-first JSONL metadata scanner with bounded backward chunk + head fallback.
//! Mirrors `apps/hostd/src/jsonlMetaScan.ts` for long non-Codex sessions (e.g. OMP
//! sessions whose `thinking_level_change` lives near the start of the JSONL file)
//! and safely handles oversized (>128 KiB) final lines.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

/// 128 KiB tail window matching `local_models::SESSION_TAIL_BYTES`.
const SESSION_TAIL_BYTES: u64 = 128 * 1024;
/// 128 KiB backward read chunk stride.
const JSONL_BACKWARD_CHUNK_BYTES: u64 = 128 * 1024;
/// 4 MiB maximum backward scan budget so huge logs never stall local fallback.
const JSONL_BACKWARD_MAX_BYTES: u64 = 4 * 1024 * 1024;
/// 64 KiB head scan window when backward scan did not reach byte 0.
const JSONL_HEAD_SCAN_BYTES: u64 = 64 * 1024;
/// Per-line size ceiling matching `MAX_TRANSCRIPT_LINE_BYTES` (4 MiB).
const MAX_SCAN_LINE_BYTES: u64 = 4 * 1024 * 1024;

pub(super) type ParseLinesFn = fn(&str, bool) -> (Option<String>, Option<String>);

fn line_may_contain_meta(raw: &str) -> bool {
    raw.contains("\"model\"")
        || raw.contains("\"modelId\"")
        || raw.contains("\"requestedModel\"")
        || raw.contains("\"thinking")
        || raw.contains("\"effort\"")
        || raw.contains("\"perTurnEffort\"")
        || raw.contains("\"reasoning_effort\"")
}

/// Reads the trailing 128 KiB first; only when the file exceeds 128 KiB and either
/// `model` or `thinking` is still missing does it scan backward in bounded 128 KiB
/// chunks (up to 4 MiB) followed by a 64 KiB head pass so latest entries always win.
pub(super) fn read_jsonl_tail_with_fallback(
    path: &Path,
    parse_lines: ParseLinesFn,
) -> (Option<String>, Option<String>) {
    let Ok(mut file) = File::open(path) else {
        return (None, None);
    };
    let Ok(meta) = file.metadata() else {
        return (None, None);
    };
    let size = meta.len();
    if size == 0 {
        return (None, None);
    }

    let start = size.saturating_sub(SESSION_TAIL_BYTES);
    if file.seek(SeekFrom::Start(start)).is_err() {
        return (None, None);
    }
    let mut buf = Vec::with_capacity((size - start) as usize);
    if file.read_to_end(&mut buf).is_err() {
        return (None, None);
    }

    if start == 0 {
        return parse_lines(&String::from_utf8_lossy(&buf), false);
    }

    let (mut model, mut thinking, parsed_start_offset) = match buf.iter().position(|&b| b == b'\n') {
        Some(nl) => {
            let (m, t) = parse_lines(&String::from_utf8_lossy(&buf[nl + 1..]), false);
            (m, t, start + nl as u64 + 1)
        }
        // Oversized (>128 KiB) final line with no newline inside the tail window:
        // do NOT abort with (None, None); scan backward past it from `size`.
        None => (None, None, size),
    };

    if model.is_some() && thinking.is_some() {
        return (model, thinking);
    }

    let scan_floor = parsed_start_offset.saturating_sub(JSONL_BACKWARD_MAX_BYTES);
    let mut end = parsed_start_offset;
    let mut line_end = parsed_start_offset;
    let mut block = Vec::new();
    let mut split_line = Vec::new();

    while end > scan_floor {
        let chunk_start = end
            .saturating_sub(JSONL_BACKWARD_CHUNK_BYTES)
            .max(scan_floor);
        let chunk_len = (end - chunk_start) as usize;
        block.resize(chunk_len, 0);
        if file.seek(SeekFrom::Start(chunk_start)).is_err() || file.read_exact(&mut block).is_err() {
            break;
        }
        let starts = block
            .iter()
            .enumerate()
            .rev()
            .filter_map(|(i, &b)| (b == b'\n').then_some(chunk_start + i as u64 + 1))
            .chain((chunk_start == 0).then_some(0));

        for line_start in starts {
            let stop = line_end;
            line_end = line_start.saturating_sub(1);
            if stop <= line_start {
                continue;
            }
            let len = stop - line_start;
            if len > MAX_SCAN_LINE_BYTES {
                continue;
            }
            let line_bytes: &[u8] = if stop <= end {
                &block[(line_start - chunk_start) as usize..(stop - chunk_start) as usize]
            } else {
                split_line.resize(len as usize, 0);
                if file.seek(SeekFrom::Start(line_start)).is_err()
                    || file.read_exact(&mut split_line).is_err()
                {
                    continue;
                }
                &split_line[..]
            };
            let Ok(text) = std::str::from_utf8(line_bytes) else {
                continue;
            };
            if !line_may_contain_meta(text) {
                continue;
            }
            let (m, t) = parse_lines(text, false);
            if model.is_none() {
                model = m;
            }
            if thinking.is_none() {
                thinking = t;
            }
            if model.is_some() && thinking.is_some() {
                return (model, thinking);
            }
        }
        end = chunk_start;
    }

    if scan_floor > 0 && (model.is_none() || thinking.is_none()) {
        let head_len = size.min(JSONL_HEAD_SCAN_BYTES) as usize;
        let mut head_buf = vec![0u8; head_len];
        if file.seek(SeekFrom::Start(0)).is_ok() && file.read_exact(&mut head_buf).is_ok() {
            let slice = if (head_len as u64) < size {
                match head_buf.iter().rposition(|&b| b == b'\n') {
                    Some(last_nl) => &head_buf[..last_nl],
                    None => &[][..],
                }
            } else {
                &head_buf[..]
            };
            if !slice.is_empty() {
                let (m, t) = parse_lines(&String::from_utf8_lossy(slice), false);
                if model.is_none() {
                    model = m;
                }
                if thinking.is_none() {
                    thinking = t;
                }
            }
        }
    }

    (model, thinking)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local_models::parse_session_lines;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_jsonl(tag: &str) -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "hp-issue130-{tag}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir.join("session.jsonl")
    }

    #[test]
    fn issue130_omp_long_jsonl_recovers_head_only_thinking_and_latest_wins() {
        let path = temp_jsonl("long-head");
        let dir = path.parent().unwrap().to_path_buf();
        let pad = serde_json::json!({ "type": "message", "text": "x".repeat(4000) }).to_string();

        // Case 1: >256 KiB file with head-only `thinking_level_change`
        let mut lines = vec![
            r#"{"type":"model_change","model":"anthropic/claude-opus-5-6"}"#.to_string(),
            r#"{"type":"thinking_level_change","thinkingLevel":"xhigh"}"#.to_string(),
        ];
        for _ in 0..80 {
            lines.push(pad.clone());
        }
        lines.push(r#"{"type":"assistant","message":{"model":"anthropic/claude-opus-5-6"}}"#.into());
        fs::write(&path, lines.join("\n") + "\n").unwrap();
        assert!(fs::metadata(&path).unwrap().len() > 256 * 1024);

        let (m, t) = read_jsonl_tail_with_fallback(&path, parse_session_lines);
        assert_eq!(m.as_deref(), Some("anthropic/claude-opus-5-6"));
        assert_eq!(t.as_deref(), Some("xhigh"));

        // Case 2: mid-session thinking_level_change beats head entry even when >256 KiB from tail
        let mut lines2 = vec![
            r#"{"type":"model_change","model":"anthropic/claude-opus-5-6"}"#.to_string(),
            r#"{"type":"thinking_level_change","thinkingLevel":"low"}"#.to_string(),
            pad.clone(),
            r#"{"type":"thinking_level_change","thinkingLevel":"high"}"#.to_string(),
        ];
        for _ in 0..80 {
            lines2.push(pad.clone());
        }
        fs::write(&path, lines2.join("\n") + "\n").unwrap();
        let (m2, t2) = read_jsonl_tail_with_fallback(&path, parse_session_lines);
        assert_eq!(m2.as_deref(), Some("anthropic/claude-opus-5-6"));
        assert_eq!(t2.as_deref(), Some("high"));

        // Case 3: >4.5 MiB file recovers head-only thinking via 64 KiB head pass
        let big_pad = serde_json::json!({ "type": "message", "text": "y".repeat(60_000) }).to_string();
        let mut lines3 = vec![
            r#"{"type":"model_change","model":"anthropic/claude-opus-5-6"}"#.to_string(),
            r#"{"type":"thinking_level_change","thinkingLevel":"low"}"#.to_string(),
            r#"{"type":"thinking_level_change","thinkingLevel":"max"}"#.to_string(),
        ];
        for _ in 0..80 {
            lines3.push(big_pad.clone());
        }
        lines3.push(r#"{"type":"assistant","message":{"model":"anthropic/claude-opus-5-6"}}"#.into());
        fs::write(&path, lines3.join("\n") + "\n").unwrap();
        assert!(fs::metadata(&path).unwrap().len() > 4 * 1024 * 1024 + 256 * 1024);
        let (m3, t3) = read_jsonl_tail_with_fallback(&path, parse_session_lines);
        assert_eq!(m3.as_deref(), Some("anthropic/claude-opus-5-6"));
        assert_eq!(t3.as_deref(), Some("max"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn issue130_oversized_final_line_over_128kib_recovers_prior_model_and_thinking() {
        let path = temp_jsonl("oversized-tail");
        let dir = path.parent().unwrap().to_path_buf();
        let huge_final = serde_json::json!({
            "type": "tool_result",
            "content": "z".repeat(180 * 1024),
        })
        .to_string();
        let content = format!(
            "{}\n{}\n{}\n",
            r#"{"type":"model_change","model":"anthropic/claude-opus-5-6"}"#,
            r#"{"type":"thinking_level_change","thinkingLevel":"high"}"#,
            huge_final,
        );
        fs::write(&path, content).unwrap();
        let (m, t) = read_jsonl_tail_with_fallback(&path, parse_session_lines);
        assert_eq!(m.as_deref(), Some("anthropic/claude-opus-5-6"));
        assert_eq!(t.as_deref(), Some("high"));

        let _ = fs::remove_dir_all(&dir);
    }
}
