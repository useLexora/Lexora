//! The first four tests port Pi 1.10.0 packages/ai/test/sse.test.ts.
//! The remaining tests cover byte boundaries and Rust decoder resource limits.
use lexora_pi_ai::sse::{SseDecoder, SseEvent};

fn event(name: Option<&str>, data: &str, raw: &[&str]) -> SseEvent {
    SseEvent {
        event: name.map(str::to_owned),
        data: data.to_owned(),
        raw: raw.iter().map(|s| (*s).to_owned()).collect(),
    }
}

fn decode(mut decoder: SseDecoder, wire: &[u8], width: usize) -> Result<Vec<SseEvent>, String> {
    let mut events = Vec::new();
    for chunk in wire.chunks(width) {
        events.extend(decoder.push(chunk)?);
    }
    events.extend(decoder.end()?);
    Ok(events)
}

#[test]
fn gives_the_same_events_for_every_chunking_and_line_ending() {
    let raw = [
        ": keepalive",
        "event: delta",
        r#"data: {"a":"#,
        r#"data:  "é"}"#,
    ];
    let expected = [
        event(Some("delta"), "{\"a\":\n \"é\"}", &raw),
        event(None, "tail", &["data: tail"]),
    ];
    for eol in ["\n", "\r\n", "\r"] {
        let wire = format!("{}{eol}{eol}data: tail", raw.join(eol));
        for width in 1..=wire.len() {
            let events = decode(SseDecoder::default(), wire.as_bytes(), width).unwrap();
            assert_eq!(events, expected, "eol={eol:?}, width={width}");
        }
    }
}

#[test]
fn does_not_end_an_event_at_a_crlf_split_across_chunks() {
    let mut decoder = SseDecoder::default();
    assert!(decoder.push(b"data: a\r").unwrap().is_empty());
    assert_eq!(
        decoder.push(b"\ndata: b\r\n\r\n").unwrap(),
        [event(None, "a\nb", &["data: a", "data: b"])]
    );
}

#[test]
fn does_not_carry_an_empty_event_name_into_the_next_event() {
    let mut decoder = SseDecoder::default();
    assert_eq!(
        decoder.push(b"event:\n\ndata: x\n\n").unwrap(),
        [event(None, "x", &["data: x"])]
    );
}

#[test]
fn drops_comment_lines_of_events_without_data() {
    let mut decoder = SseDecoder::default();
    assert_eq!(
        decoder.push(b": ping\n\ndata: x\n\n").unwrap(),
        [event(None, "x", &["data: x"])]
    );
}

#[test]
fn strips_only_the_initial_bom_and_keeps_split_unicode_scalars() {
    let wire = "\u{feff}data: 你好🦀\r\n\r\ndata: \u{feff}second\n\n";
    let expected = [
        event(None, "你好🦀", &["data: 你好🦀"]),
        event(None, "\u{feff}second", &["data: \u{feff}second"]),
    ];
    for width in 1..=wire.len() {
        assert_eq!(
            decode(SseDecoder::default(), wire.as_bytes(), width).unwrap(),
            expected
        );
    }
}

#[test]
fn rejects_invalid_utf8_at_line_end_or_eof() {
    for wire in [b"data: \xff\n\n".as_slice(), b"data: \xe4\xb8"] {
        for width in 1..=wire.len() {
            let err = decode(SseDecoder::default(), wire, width).unwrap_err();
            assert!(err.contains("UTF-8"));
        }
    }
}

#[test]
fn bounds_the_whole_event_including_line_breaks_and_resets_between_events() {
    let wire = b"data: x\n\ndata: y\n\n";
    for width in 1..=wire.len() {
        assert!(decode(SseDecoder::new(7), wire, width).is_err());
        assert_eq!(
            decode(SseDecoder::new(8), wire, width).unwrap(),
            [
                event(None, "x", &["data: x"]),
                event(None, "y", &["data: y"]),
            ]
        );
    }
    let mut decoder = SseDecoder::new(8);
    assert!(decoder.push(b": 1\n: 2\n").unwrap().is_empty());
    assert!(decoder.push(b":").is_err());
    let mut decoder = SseDecoder::new(8);
    assert!(decoder.push(b"data: 12").unwrap().is_empty());
    assert!(decoder.push(b"3").is_err());
}

#[test]
fn eof_flushes_exactly_once_even_on_a_chunk_boundary() {
    for suffix in ["", "\r", "\n", "\r\n", "\n\n"] {
        let mut decoder = SseDecoder::default();
        let wire = format!("data: ok{suffix}");
        let mut events = decoder.push(wire.as_bytes()).unwrap();
        assert!(decoder.push(b"").unwrap().is_empty());
        events.extend(decoder.end().unwrap());
        assert_eq!(events, [event(None, "ok", &["data: ok"])]);
        assert!(decoder.end().unwrap().is_empty());
    }
}

#[test]
fn empty_data_counts_as_a_line_and_comments_do_not_add_data() {
    let wire = b"data:\n\ndata\n: ping\ndata: x\ndata:\n\n";
    assert_eq!(
        decode(SseDecoder::default(), wire, 1).unwrap(),
        [
            event(None, "", &["data:"]),
            event(None, "\nx\n", &["data", ": ping", "data: x", "data:"]),
        ]
    );
}
