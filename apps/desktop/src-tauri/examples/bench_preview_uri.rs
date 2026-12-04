//! Same fixture and profile on both revisions. Times the thumbnail-to-data-URI operation.
use herdr_pocket_desktop_lib::local_term::prefixed_base64;
use std::{hint::black_box, time::Instant};
fn main() {
    let bytes = (0..262_144).map(|i| (i % 251) as u8).collect::<Vec<_>>();
    let mut samples = Vec::new();
    for r in 0..11 {
        let start = Instant::now();
        for _ in 0..128 {
            let uri = prefixed_base64("data:image/jpeg;base64,", black_box(&bytes));
            assert_eq!(black_box(uri).len(), 349551);
        }
        if r >= 4 {
            samples.push(start.elapsed().as_secs_f64() * 1000.0 / 128.0);
        }
    }
    samples.sort_by(f64::total_cmp);
    println!("thumbnail URI / 256 KiB: {:.6} ms/op", samples[3]);
}
