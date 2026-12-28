//! Only the worker can launch the external player. It must first rule out a
//! successful start on the UI thread, including one racing its queue deadline.
use std::sync::{Arc, OnceLock};

#[derive(Clone, Default)]
pub(super) struct SoundStart(Arc<OnceLock<bool>>);

impl SoundStart {
    pub(super) fn pending(&self) -> bool {
        self.0.get().is_none()
    }

    /// Run on the main thread, *after* loading the file and setting the volume.
    /// No parsing, queueing or playback duration is inside the critical section.
    pub(super) fn try_play(&self, play: impl FnOnce() -> bool) -> bool {
        let mut started_here = false;
        self.0.get_or_init(|| {
            started_here = play();
            started_here
        });
        started_here
    }

    /// Worker only. If the deadline won, seal the slot before spawning the
    /// fallback. If play() is already committing, observe its actual result.
    pub(super) fn needs_fallback(self) -> bool {
        !*self.0.get_or_init(|| false)
    }
}

#[cfg(test)]
mod tests {
    use super::SoundStart;
    use std::{sync::mpsc, thread};

    #[test]
    fn deadline_during_file_load_prevents_late_native_start() {
        let worker = SoundStart::default();
        let main = worker.clone();
        assert!(main.pending());
        // Initial check passed. File decoding has not yet reached play().
        assert!(worker.needs_fallback());
        assert!(!main.pending());
        assert!(!main.try_play(|| panic!("external player already owns the sound")));
    }

    #[test]
    fn deadline_during_play_uses_the_terminal_result_not_the_ack_channel() {
        for started in [false, true] {
            let worker = SoundStart::default();
            let main = worker.clone();
            let (entered, rx) = mpsc::sync_channel(0);
            let (release, signal) = mpsc::sync_channel(0);
            let ui = thread::spawn(move || {
                main.try_play(|| {
                    entered.send(()).unwrap();
                    signal.recv().unwrap();
                    started
                })
            });
            rx.recv().unwrap();
            let deciding = thread::spawn(move || worker.needs_fallback());
            release.send(()).unwrap();
            assert_eq!(ui.join().unwrap(), started);
            assert_eq!(deciding.join().unwrap(), !started);
        }
    }

    #[test]
    fn once_started_neither_a_second_native_start_nor_fallback_is_allowed() {
        let start = SoundStart::default();
        assert!(start.try_play(|| true));
        assert!(!start.try_play(|| panic!("already started")));
        assert!(!start.needs_fallback());
    }
}
