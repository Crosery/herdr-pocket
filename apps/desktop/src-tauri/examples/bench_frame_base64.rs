//! Compare on both revisions with the same cargo profile (see the verification notes).
use herdr_pocket_desktop_lib::local_term::base64_encode;
use std::{hint::black_box, time::Instant};
fn main() {
    let bytes: Vec<u8> = (0..1_048_576).map(|i| (i % 251) as u8).collect();
    let mut samples = Vec::new();
    for round in 0..9 {
        let start = Instant::now();
        for _ in 0..32 {
            let out = base64_encode(black_box(&bytes));
            assert_eq!(black_box(out).len(), 1_398_104);
        }
        if round >= 2 {
            samples.push(start.elapsed().as_secs_f64() * 1000.0 / 32.0);
        }
    }
    samples.sort_by(f64::total_cmp);
    println!("frame base64 / 1 MiB: {:.6} ms/op", samples[3]);
}
