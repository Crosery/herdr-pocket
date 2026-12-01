//! Lock-free double-buffered BGRA shared-memory surface for uncompressed Retina OSR frames.
//!
//! Layout of each `<tabId>.bin` file:
//! - Bytes `0..64`: header (little-endian)
//!   - `0..4`:  magic (`0x48504346`, `"HPCF"`)
//!   - `4..8`:  version (`1`)
//!   - `8..16`: atomic `seq` (`u64`, monotonically increasing per completed frame)
//!   - `16..20`: `active_slot` (`u32`, `0` or `1`)
//!   - `20..24`: `pixel_width` (`u32`)
//!   - `24..28`: `pixel_height` (`u32`)
//!   - `28..32`: `dpr_x100` (`u32`, e.g. `200` for 2.0x Retina)
//!   - `32..36`: `stride` (`u32`, `pixel_width * 4`)
//!   - `36..40`: `slot_capacity` (`u32`, byte capacity per slot)
//!   - `40..44`: `generation` (`u32`, incremented whenever `slot_capacity` grows)
//!   - `44..48`: `ui_seq` (`u32`, bumped whenever the tab's UI state changes: a context menu,
//!     file chooser or JS dialog waiting for the person, the IME caret, or a download; the host
//!     then reads `GET /v1/tabs/{id}/ui`)
//!   - `48..52`: `cursor` (`u32`, `CefCursorKind` from `protocol.ts`; `0` = not set yet)
//!   - `52..64`: reserved zeros
//! - Bytes `64 .. 64 + slot_capacity`: slot 0 (BGRA8 premultiplied pixels)
//! - Bytes `64 + slot_capacity .. 64 + 2 * slot_capacity`: slot 1 (BGRA8 premultiplied pixels)

#[cfg(not(unix))]
use std::fs::File;
use std::fs::{self, OpenOptions};
#[cfg(not(unix))]
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};

pub const SHM_MAGIC: u32 = 0x4850_4346;
pub const SHM_VERSION: u32 = 1;
pub const SHM_HEADER_BYTES: usize = 64;
/// Up to 4096×2560 Retina (41.9 MB/slot -> ~84 MB max); easily covers 1920×1200@2x and 4K.
pub const MAX_PIXEL_WIDTH: u32 = 4096;
pub const MAX_PIXEL_HEIGHT: u32 = 2560;
pub const MAX_SLOT_BYTES: usize = (MAX_PIXEL_WIDTH as usize) * (MAX_PIXEL_HEIGHT as usize) * 4;
const INITIAL_SLOT_BYTES: usize = 2560 * 1600 * 4;

pub struct ShmSurface {
    path: PathBuf,
    #[cfg(unix)]
    ptr: *mut u8,
    #[cfg(unix)]
    mapped_len: usize,
    #[cfg(not(unix))]
    buf: Vec<u8>,
    slot_capacity: usize,
    generation: u32,
    seq: u64,
    active_slot: u32,
    last_width: u32,
    last_height: u32,
    last_dpr_x100: u32,
}

// SAFETY: `ShmSurface` is only accessed while holding the per-tab mutex.
unsafe impl Send for ShmSurface {}

impl ShmSurface {
    pub fn create(shm_dir: &Path, tab_id: &str) -> Result<Self, String> {
        fs::create_dir_all(shm_dir).map_err(|e| format!("create shm dir: {e}"))?;
        let safe_id: String = tab_id
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
            .take(48)
            .collect();
        let file_name = format!("{}.bin", if safe_id.is_empty() { "tab" } else { &safe_id });
        let path = shm_dir.join(file_name);
        let mut surface = Self {
            path,
            #[cfg(unix)]
            ptr: std::ptr::null_mut(),
            #[cfg(unix)]
            mapped_len: 0,
            #[cfg(not(unix))]
            buf: Vec::new(),
            slot_capacity: 0,
            generation: 0,
            seq: 0,
            active_slot: 0,
            last_width: 0,
            last_height: 0,
            last_dpr_x100: 100,
        };
        surface.ensure_capacity(INITIAL_SLOT_BYTES)?;
        Ok(surface)
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    fn ensure_capacity(&mut self, needed_slot_bytes: usize) -> Result<(), String> {
        if needed_slot_bytes <= self.slot_capacity {
            return Ok(());
        }
        if needed_slot_bytes > MAX_SLOT_BYTES {
            return Err(format!(
                "frame exceeds max shm slot size ({needed_slot_bytes} > {MAX_SLOT_BYTES} bytes)"
            ));
        }
        let target_slot = needed_slot_bytes.clamp(INITIAL_SLOT_BYTES, MAX_SLOT_BYTES);
        let total_len = SHM_HEADER_BYTES + target_slot * 2;
        let next_gen = self.generation.wrapping_add(1).max(1);

        #[cfg(unix)]
        {
            self.unmap();
            // IMPORTANT: NEVER `.truncate(true)` when growing an existing SHM file!
            // Growing in place via `set_len` guarantees concurrent `mmap` readers never hit SIGBUS.
            let file = OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .open(&self.path)
                .map_err(|e| format!("open shm file: {e}"))?;
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
            }
            let existing_len = file.metadata().map(|m| m.len() as usize).unwrap_or(0);
            if existing_len < total_len {
                file.set_len(total_len as u64)
                    .map_err(|e| format!("resize shm file: {e}"))?;
            }
            use std::os::unix::io::AsRawFd;
            let mapped = unsafe {
                libc::mmap(
                    std::ptr::null_mut(),
                    total_len,
                    libc::PROT_READ | libc::PROT_WRITE,
                    libc::MAP_SHARED,
                    file.as_raw_fd(),
                    0,
                )
            };
            if mapped == libc::MAP_FAILED {
                return Err("mmap shm surface failed".into());
            }
            self.ptr = mapped as *mut u8;
            self.mapped_len = total_len;
            self.slot_capacity = target_slot;
            self.generation = next_gen;
            unsafe {
                if existing_len == 0 {
                    std::ptr::write_bytes(self.ptr, 0, SHM_HEADER_BYTES);
                    self.write_header_u32(0, SHM_MAGIC);
                    self.write_header_u32(4, SHM_VERSION);
                    self.write_header_u32(36, target_slot as u32);
                    self.write_header_u32(40, next_gen);
                }
                // For growth (`existing_len > 0`), defer writing the new `slot_capacity`
                // and `generation` until `write_bgra` finishes writing the new frame pixels,
                // so concurrent readers never index an old frame with the new slot stride.
            }
        }

        #[cfg(not(unix))]
        {
            self.buf.resize(total_len, 0);
            self.slot_capacity = target_slot;
            self.generation = next_gen;
            self.buf[0..4].copy_from_slice(&SHM_MAGIC.to_le_bytes());
            self.buf[4..8].copy_from_slice(&SHM_VERSION.to_le_bytes());
            self.buf[36..40].copy_from_slice(&(target_slot as u32).to_le_bytes());
            self.buf[40..44].copy_from_slice(&next_gen.to_le_bytes());
            self.flush_file()?;
        }

        Ok(())
    }

    #[cfg(unix)]
    unsafe fn write_header_u32(&self, offset: usize, val: u32) {
        let slot = &*(self.ptr.add(offset) as *const AtomicU32);
        slot.store(val, Ordering::Release);
    }

    #[cfg(unix)]
    unsafe fn write_header_u64(&self, offset: usize, val: u64) {
        let slot = &*(self.ptr.add(offset) as *const AtomicU64);
        slot.store(val, Ordering::Release);
    }

    #[cfg(not(unix))]
    fn flush_file(&self) -> Result<(), String> {
        let mut f = File::create(&self.path).map_err(|e| format!("write shm file: {e}"))?;
        f.write_all(&self.buf)
            .map_err(|e| format!("flush shm file: {e}"))
    }

    /// Writes a complete BGRA frame into the back slot and atomically flips the active slot.
    pub fn write_bgra(
        &mut self,
        pixels: &[u8],
        pixel_width: u32,
        pixel_height: u32,
        dpr: f32,
    ) -> Result<u64, String> {
        let stride = pixel_width.saturating_mul(4);
        let needed = (stride as usize).saturating_mul(pixel_height as usize);
        if needed == 0 || pixels.len() < needed {
            return Err("invalid BGRA frame dimensions".into());
        }
        self.ensure_capacity(needed)?;

        let next_slot = 1 - self.active_slot;
        let slot_offset = SHM_HEADER_BYTES + (next_slot as usize) * self.slot_capacity;
        let dpr_x100 = (dpr.clamp(0.5, 4.0) * 100.0).round() as u32;
        let next_seq = self.seq + 1;

        #[cfg(unix)]
        unsafe {
            std::ptr::copy_nonoverlapping(pixels.as_ptr(), self.ptr.add(slot_offset), needed);
            self.write_header_u32(16, next_slot);
            self.write_header_u32(20, pixel_width);
            self.write_header_u32(24, pixel_height);
            self.write_header_u32(28, dpr_x100);
            self.write_header_u32(32, stride);
            self.write_header_u32(36, self.slot_capacity as u32);
            self.write_header_u32(40, self.generation);
            // Publish seq last with Release ordering so readers observe a coherent frame.
            self.write_header_u64(8, next_seq);
        }

        #[cfg(not(unix))]
        {
            self.buf[slot_offset..slot_offset + needed].copy_from_slice(&pixels[..needed]);
            self.buf[16..20].copy_from_slice(&next_slot.to_le_bytes());
            self.buf[20..24].copy_from_slice(&pixel_width.to_le_bytes());
            self.buf[24..28].copy_from_slice(&pixel_height.to_le_bytes());
            self.buf[28..32].copy_from_slice(&dpr_x100.to_le_bytes());
            self.buf[32..36].copy_from_slice(&stride.to_le_bytes());
            self.buf[36..40].copy_from_slice(&(self.slot_capacity as u32).to_le_bytes());
            self.buf[40..44].copy_from_slice(&self.generation.to_le_bytes());
            self.buf[8..16].copy_from_slice(&next_seq.to_le_bytes());
            self.flush_file()?;
        }

        self.active_slot = next_slot;
        self.seq = next_seq;
        self.last_width = pixel_width;
        self.last_height = pixel_height;
        self.last_dpr_x100 = dpr_x100;
        Ok(next_seq)
    }

    /// Publishes the tab's UI sequence and cursor in the header (read by the host every frame tick,
    /// whether or not a new frame was painted).
    pub fn set_ui(&mut self, ui_seq: u32, cursor: u32) {
        #[cfg(unix)]
        unsafe {
            if self.ptr.is_null() {
                return;
            }
            self.write_header_u32(48, cursor);
            self.write_header_u32(44, ui_seq);
        }
        #[cfg(not(unix))]
        {
            self.buf[48..52].copy_from_slice(&cursor.to_le_bytes());
            self.buf[44..48].copy_from_slice(&ui_seq.to_le_bytes());
        }
    }

    /// Fast raw BGRA copy so callers can release the tab lock BEFORE PNG encoding.
    pub fn snapshot_bgra(&self) -> Result<(u32, u32, Vec<u8>), String> {
        if self.seq == 0 || self.last_width == 0 || self.last_height == 0 {
            return Err("no frame rendered yet".into());
        }
        let w = self.last_width as usize;
        let h = self.last_height as usize;
        let byte_len = w * h * 4;
        let slot_offset = SHM_HEADER_BYTES + (self.active_slot as usize) * self.slot_capacity;

        let bgra: &[u8] = {
            #[cfg(unix)]
            unsafe {
                std::slice::from_raw_parts(self.ptr.add(slot_offset), byte_len)
            }
            #[cfg(not(unix))]
            {
                &self.buf[slot_offset..slot_offset + byte_len]
            }
        };
        Ok((self.last_width, self.last_height, bgra.to_vec()))
    }

    #[cfg(unix)]
    fn unmap(&mut self) {
        if !self.ptr.is_null() && self.mapped_len > 0 {
            unsafe {
                libc::munmap(self.ptr as *mut libc::c_void, self.mapped_len);
            }
            self.ptr = std::ptr::null_mut();
            self.mapped_len = 0;
        }
    }
}

/// Encodes BGRA8 pixels to lossless PNG off-lock.
pub fn encode_bgra_to_png(width: u32, height: u32, bgra: &[u8]) -> Result<Vec<u8>, String> {
    let byte_len = (width as usize) * (height as usize) * 4;
    if byte_len == 0 || bgra.len() < byte_len {
        return Err("invalid BGRA buffer".into());
    }
    let mut rgba = vec![0u8; byte_len];
    for (src, dst) in bgra[..byte_len]
        .chunks_exact(4)
        .zip(rgba.chunks_exact_mut(4))
    {
        dst[0] = src[2];
        dst[1] = src[1];
        dst[2] = src[0];
        dst[3] = src[3];
    }

    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        let mut writer = encoder
            .write_header()
            .map_err(|e| format!("png header: {e}"))?;
        writer
            .write_image_data(&rgba)
            .map_err(|e| format!("png write: {e}"))?;
    }
    Ok(out)
}

impl Drop for ShmSurface {
    fn drop(&mut self) {
        #[cfg(unix)]
        self.unmap();
        let _ = fs::remove_file(&self.path);
    }
}
