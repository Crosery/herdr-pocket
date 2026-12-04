use herdr_pocket_desktop_lib::local_term::{
    base64_decode, base64_encode, coalesce_early_frames, KIND_CLOSE, KIND_DATA,
};
#[test]
fn early_ipc_chunks_are_bounded_even_when_one_input_frame_exceeds_the_cap() {
    let mut seed = 29u32;
    let mut pick = |limit| {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        (seed >> 8) as usize % limit
    };
    for case in 0..400 {
        let cap = 1 + pick(64);
        let mut frames = Vec::new();
        let mut stream = Vec::new();
        for _ in 0..pick(20) {
            let data: Vec<u8> = (0..pick(180)).map(|_| pick(256) as u8).collect();
            stream.extend_from_slice(&data);
            frames.push((KIND_DATA, data));
        }
        let closed = pick(2) == 1;
        if closed {
            frames.push((KIND_CLOSE, vec![]));
        }
        let (chunks, seen_close) = coalesce_early_frames(frames, cap);
        assert_eq!(seen_close, closed);
        assert!(
            chunks.iter().all(|c| !c.is_empty() && c.len() <= cap),
            "case {case}, cap {cap}"
        );
        assert_eq!(chunks.concat(), stream);
        let encoded = base64_encode(&stream);
        assert_eq!(encoded.len(), stream.len().div_ceil(3) * 4);
        assert_eq!(base64_decode(encoded.as_bytes()).unwrap(), stream);
    }
}
