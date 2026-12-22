//! Local macOS portal execution bridge (`~/.local/state/herdr-pocket/desktop-portal.sock`).
//!
//! Spawns `hp-mac-portal-v3` directly from the signed `Herdr Pocket.app` bundle instead of the
//! background `node` LaunchAgent so macOS TCC attributes Screen Recording and Accessibility to
//! `Herdr Pocket.app`. Also keeps persistent warm `serve` helpers, binary `HPB2` local framing
//! (eliminating `stdoutBase64`), up to 120 FPS capture, and macOS VideoToolbox zero-copy
//! NV12 -> H.264/HEVC hardware encoding with automatic fallback to `PKF1` JPEG/PNG.

use tauri::AppHandle;

/// Minimum portal capture FPS supported by the local execution bridge.
#[allow(dead_code)]
pub const PORTAL_MIN_FPS: u32 = 1;
/// Maximum portal capture FPS unlocked for ProMotion / high-refresh displays (was 60).
#[allow(dead_code)]
pub const PORTAL_MAX_FPS: u32 = 120;
/// Number of low-QP static refinement P-frames emitted immediately after an IDR keyframe.
#[allow(dead_code)]
pub const PORTAL_POST_IDR_SHARPEN_FRAMES: u8 = 2;
/// Number of low-QP static refinement P-frames emitted immediately after motion stops.
#[allow(dead_code)]
pub const PORTAL_POST_MOTION_SHARPEN_FRAMES: u8 = 1;
/// Maximum frame QP during Post-IDR / Post-Motion text sharpening passes (<= 22 for crisp text).
#[allow(dead_code)]
pub const PORTAL_SHARPEN_MAX_QP: u8 = 22;
/// Default motion-frame QP ceiling under normal streaming load.
#[allow(dead_code)]
pub const PORTAL_NORMAL_MAX_QP: u8 = 34;
/// Binary local bridge frame magic `"HPB2"` (eliminates `stdoutBase64` on `desktop-portal.sock`).
#[allow(dead_code)]
pub const PORTAL_BRIDGE_BIN_MAGIC: [u8; 4] = *b"HPB2";
/// Fixed header size of an `"HPB2"` binary local bridge frame (bytes).
#[allow(dead_code)]
pub const PORTAL_BRIDGE_BIN_HEADER_LEN: usize = 34;
/// Maximum metadata length permitted inside an `"HPB2"` packet (1 MiB).
#[allow(dead_code)]
pub const PORTAL_BRIDGE_MAX_META_LEN: usize = 1024 * 1024;
/// Maximum media payload length permitted inside an `"HPB2"` packet (64 MiB).
#[allow(dead_code)]
pub const PORTAL_BRIDGE_MAX_PAYLOAD_LEN: usize = 64 * 1024 * 1024;

#[allow(dead_code)]
pub const PORTAL_LOCAL_FLAG_KEYFRAME: u8 = 0x01;
#[allow(dead_code)]
pub const PORTAL_LOCAL_FLAG_UNCHANGED: u8 = 0x02;
#[allow(dead_code)]
pub const PORTAL_LOCAL_FLAG_SRGB: u8 = 0x04;
#[allow(dead_code)]
pub const PORTAL_LOCAL_FLAG_REFINEMENT: u8 = 0x08;

/// Clamps requested capture FPS into the unlocked `[PORTAL_MIN_FPS, PORTAL_MAX_FPS]` (`1..=120`) range.
#[allow(dead_code)]
pub fn clamp_portal_fps(fps: u32) -> u32 {
    fps.clamp(PORTAL_MIN_FPS, PORTAL_MAX_FPS)
}

#[allow(dead_code)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum PortalLocalCodec {
    Jpeg = 0,
    Png = 1,
    Webp = 2,
    H264 = 3,
    Hevc = 4,
}

#[allow(dead_code)]
impl PortalLocalCodec {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Jpeg),
            1 => Some(Self::Png),
            2 => Some(Self::Webp),
            3 => Some(Self::H264),
            4 => Some(Self::Hevc),
            _ => None,
        }
    }

    pub fn from_meta_str(meta: &str) -> Self {
        for line in meta.lines() {
            if let Some(val) = line.strip_prefix("codec:") {
                match val.trim().to_ascii_lowercase().as_str() {
                    "h264" | "avc" => return Self::H264,
                    "hevc" | "h265" => return Self::Hevc,
                    "png" => return Self::Png,
                    "webp" => return Self::Webp,
                    _ => return Self::Jpeg,
                }
            }
        }
        Self::Jpeg
    }
}

#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BridgeBinaryFrame {
    pub code: i32,
    pub codec: PortalLocalCodec,
    pub flags: u8,
    pub width: u16,
    pub height: u16,
    pub seq: u32,
    pub timestamp_us: u64,
    pub meta: String,
    pub payload: Vec<u8>,
}

/// Encodes a zero-Base64 `"HPB2"` binary local bridge response frame:
/// `[4B "HPB2"][4B code i32BE][1B codec][1B flags][2B width][2B height][4B seq][8B timestamp_us][4B meta_len][4B payload_len][meta][payload]`.
#[allow(dead_code)]
pub fn encode_bridge_binary_frame(
    code: i32,
    codec: PortalLocalCodec,
    flags: u8,
    width: u16,
    height: u16,
    seq: u32,
    timestamp_us: u64,
    meta: &str,
    payload: &[u8],
) -> Vec<u8> {
    let meta_bytes = meta.as_bytes();
    let meta_len = meta_bytes.len().min(PORTAL_BRIDGE_MAX_META_LEN);
    let payload_len = payload.len().min(PORTAL_BRIDGE_MAX_PAYLOAD_LEN);
    let mut out = Vec::with_capacity(PORTAL_BRIDGE_BIN_HEADER_LEN + meta_len + payload_len);
    out.extend_from_slice(&PORTAL_BRIDGE_BIN_MAGIC);
    out.extend_from_slice(&code.to_be_bytes());
    out.push(codec as u8);
    out.push(flags);
    out.extend_from_slice(&width.to_be_bytes());
    out.extend_from_slice(&height.to_be_bytes());
    out.extend_from_slice(&seq.to_be_bytes());
    out.extend_from_slice(&timestamp_us.to_be_bytes());
    out.extend_from_slice(&(meta_len as u32).to_be_bytes());
    out.extend_from_slice(&(payload_len as u32).to_be_bytes());
    out.extend_from_slice(&meta_bytes[..meta_len]);
    out.extend_from_slice(&payload[..payload_len]);
    out
}

/// Decodes an `"HPB2"` binary local bridge response frame.
#[allow(dead_code)]
pub fn decode_bridge_binary_frame(buf: &[u8]) -> Option<BridgeBinaryFrame> {
    if buf.len() < PORTAL_BRIDGE_BIN_HEADER_LEN || buf[..4] != PORTAL_BRIDGE_BIN_MAGIC {
        return None;
    }
    let code = i32::from_be_bytes([buf[4], buf[5], buf[6], buf[7]]);
    let codec = PortalLocalCodec::from_u8(buf[8])?;
    let flags = buf[9];
    let width = u16::from_be_bytes([buf[10], buf[11]]);
    let height = u16::from_be_bytes([buf[12], buf[13]]);
    let seq = u32::from_be_bytes([buf[14], buf[15], buf[16], buf[17]]);
    let timestamp_us = u64::from_be_bytes([
        buf[18], buf[19], buf[20], buf[21], buf[22], buf[23], buf[24], buf[25],
    ]);
    let meta_len = u32::from_be_bytes([buf[26], buf[27], buf[28], buf[29]]) as usize;
    let payload_len = u32::from_be_bytes([buf[30], buf[31], buf[32], buf[33]]) as usize;
    if meta_len > PORTAL_BRIDGE_MAX_META_LEN || payload_len > PORTAL_BRIDGE_MAX_PAYLOAD_LEN {
        return None;
    }
    let total = PORTAL_BRIDGE_BIN_HEADER_LEN
        .checked_add(meta_len)?
        .checked_add(payload_len)?;
    if buf.len() != total {
        return None;
    }
    let meta_start = PORTAL_BRIDGE_BIN_HEADER_LEN;
    let payload_start = meta_start + meta_len;
    let meta = String::from_utf8_lossy(&buf[meta_start..payload_start]).into_owned();
    let payload = buf[payload_start..].to_vec();
    Some(BridgeBinaryFrame {
        code,
        codec,
        flags,
        width,
        height,
        seq,
        timestamp_us,
        meta,
        payload,
    })
}

/// Decision produced by `PortalEncoderCadenceState` for each capture tick.
#[allow(dead_code)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PortalEncodeDecision {
    /// Encode and emit a frame with the given keyframe flag, max QP ceiling, and refinement pass index.
    Emit {
        force_keyframe: bool,
        max_qp: u8,
        refinement_pass: u8,
    },
    /// Frame pixels are unchanged and all Post-IDR / Post-Motion sharpening passes finished: emit 0 B/s.
    SkipIdle,
}

/// Deterministic Post-IDR (2-frame) + Post-Motion (1-frame) low-QP (`<= 22`) text sharpening
/// and `0 B/s` idle-silence cadence controller.
#[allow(dead_code)]
#[derive(Debug, Clone)]
pub struct PortalEncoderCadenceState {
    post_idr_refine_left: u8,
    post_motion_refine_left: u8,
    has_emitted_first: bool,
    idle_silence: bool,
    frames_emitted: u64,
    idle_frames_suppressed: u64,
}

impl Default for PortalEncoderCadenceState {
    fn default() -> Self {
        Self::new()
    }
}

#[allow(dead_code)]
impl PortalEncoderCadenceState {
    pub fn new() -> Self {
        Self {
            post_idr_refine_left: 0,
            post_motion_refine_left: 0,
            has_emitted_first: false,
            idle_silence: false,
            frames_emitted: 0,
            idle_frames_suppressed: 0,
        }
    }

    pub fn is_idle_silent(&self) -> bool {
        self.idle_silence
    }

    pub fn frames_emitted(&self) -> u64 {
        self.frames_emitted
    }

    pub fn idle_frames_suppressed(&self) -> u64 {
        self.idle_frames_suppressed
    }

    pub fn decide_next(&mut self, has_dirty_pixels: bool, force_idr: bool) -> PortalEncodeDecision {
        if force_idr || !self.has_emitted_first {
            self.has_emitted_first = true;
            self.post_idr_refine_left = PORTAL_POST_IDR_SHARPEN_FRAMES;
            self.post_motion_refine_left = 0;
            self.idle_silence = false;
            self.frames_emitted += 1;
            return PortalEncodeDecision::Emit {
                force_keyframe: true,
                max_qp: PORTAL_NORMAL_MAX_QP,
                refinement_pass: 0,
            };
        }

        if has_dirty_pixels {
            self.post_motion_refine_left = PORTAL_POST_MOTION_SHARPEN_FRAMES;
            self.idle_silence = false;
            self.frames_emitted += 1;
            return PortalEncodeDecision::Emit {
                force_keyframe: false,
                max_qp: PORTAL_NORMAL_MAX_QP,
                refinement_pass: 0,
            };
        }

        if self.post_idr_refine_left > 0 {
            let pass = PORTAL_POST_IDR_SHARPEN_FRAMES - self.post_idr_refine_left + 1;
            self.post_idr_refine_left -= 1;
            self.idle_silence = false;
            self.frames_emitted += 1;
            return PortalEncodeDecision::Emit {
                force_keyframe: false,
                max_qp: PORTAL_SHARPEN_MAX_QP,
                refinement_pass: pass,
            };
        }

        if self.post_motion_refine_left > 0 {
            let pass = PORTAL_POST_MOTION_SHARPEN_FRAMES - self.post_motion_refine_left + 1;
            self.post_motion_refine_left -= 1;
            self.idle_silence = false;
            self.frames_emitted += 1;
            return PortalEncodeDecision::Emit {
                force_keyframe: false,
                max_qp: PORTAL_SHARPEN_MAX_QP,
                refinement_pass: pass,
            };
        }

        self.idle_silence = true;
        self.idle_frames_suppressed += 1;
        PortalEncodeDecision::SkipIdle
    }
}

/// Output produced by the hardware video encoder for one encoded frame.
#[allow(dead_code)]
#[derive(Debug, Clone)]
pub struct VtEncodedAccessUnit {
    pub codec: PortalLocalCodec,
    pub annex_b: Vec<u8>,
    pub is_keyframe: bool,
    pub width: u32,
    pub height: u32,
    pub pts_us: i64,
    pub max_qp: u8,
    pub refinement_pass: u8,
}

#[cfg(target_os = "macos")]
#[allow(dead_code)]
pub mod mac_vt {
    use super::{
        clamp_portal_fps, PortalEncodeDecision, PortalEncoderCadenceState, PortalLocalCodec,
        VtEncodedAccessUnit,
    };
    use std::ffi::{c_char, c_void};
    use std::ptr::{null, null_mut};
    use std::sync::Mutex;

    const K_CM_VIDEO_CODEC_H264: u32 = 0x6176_6331; // 'avc1'
    const K_CM_VIDEO_CODEC_HEVC: u32 = 0x6876_6331; // 'hvc1'
    const K_CV_PIXEL_FORMAT_420V: u32 = 0x3432_3076; // '420v' (NV12 video range)
    const K_CF_NUMBER_SINT32_TYPE: isize = 3;
    const K_CM_TIME_FLAGS_VALID: u32 = 1;
    const K_CV_PIXEL_BUFFER_LOCK_NONE: u64 = 0;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct CMTime {
        value: i64,
        timescale: i32,
        flags: u32,
        epoch: i64,
    }

    const K_CM_TIME_INVALID: CMTime = CMTime {
        value: 0,
        timescale: 0,
        flags: 0,
        epoch: 0,
    };

    type CFTypeRef = *const c_void;
    type CFStringRef = *const c_void;
    type CFDictionaryRef = *const c_void;
    type CFArrayRef = *const c_void;
    type CFBooleanRef = *const c_void;
    type CFAllocatorRef = *const c_void;
    type CVPixelBufferRef = *mut c_void;
    type CMSampleBufferRef = *mut c_void;
    type CMFormatDescriptionRef = *const c_void;
    type CMBlockBufferRef = *mut c_void;
    type VTCompressionSessionRef = *mut c_void;

    type VTCompressionOutputCallback = extern "C" fn(
        output_callback_ref_con: *mut c_void,
        source_frame_ref_con: *mut c_void,
        status: i32,
        info_flags: u32,
        sample_buffer: CMSampleBufferRef,
    );

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFBooleanTrue: CFBooleanRef;
        static kCFBooleanFalse: CFBooleanRef;
        static kCFTypeDictionaryKeyCallBacks: c_void;
        static kCFTypeDictionaryValueCallBacks: c_void;
        fn CFRelease(cf: CFTypeRef);
        fn CFNumberCreate(
            allocator: CFAllocatorRef,
            the_type: isize,
            value_ptr: *const c_void,
        ) -> CFTypeRef;
        fn CFDictionaryCreate(
            allocator: CFAllocatorRef,
            keys: *const *const c_void,
            values: *const *const c_void,
            num_values: isize,
            key_callbacks: *const c_void,
            value_callbacks: *const c_void,
        ) -> CFDictionaryRef;
        fn CFArrayGetCount(the_array: CFArrayRef) -> isize;
        fn CFArrayGetValueAtIndex(the_array: CFArrayRef, idx: isize) -> *const c_void;
        fn CFDictionaryContainsKey(the_dict: CFDictionaryRef, key: *const c_void) -> u8;
        fn CFDictionaryGetValue(the_dict: CFDictionaryRef, key: *const c_void) -> *const c_void;
        fn CFBooleanGetValue(boolean: CFBooleanRef) -> u8;
    }

    #[link(name = "CoreVideo", kind = "framework")]
    extern "C" {
        static kCVImageBufferColorPrimaries_ITU_R_709_2: CFStringRef;
        static kCVImageBufferTransferFunction_sRGB: CFStringRef;
        static kCVImageBufferYCbCrMatrix_ITU_R_709_2: CFStringRef;
        fn CVPixelBufferCreate(
            allocator: CFAllocatorRef,
            width: usize,
            height: usize,
            pixel_format_type: u32,
            pixel_buffer_attributes: CFDictionaryRef,
            pixel_buffer_out: *mut CVPixelBufferRef,
        ) -> i32;
        fn CVPixelBufferLockBaseAddress(pixel_buffer: CVPixelBufferRef, lock_flags: u64) -> i32;
        fn CVPixelBufferUnlockBaseAddress(pixel_buffer: CVPixelBufferRef, unlock_flags: u64) -> i32;
        fn CVPixelBufferGetBaseAddressOfPlane(
            pixel_buffer: CVPixelBufferRef,
            plane_index: usize,
        ) -> *mut u8;
        fn CVPixelBufferGetBytesPerRowOfPlane(
            pixel_buffer: CVPixelBufferRef,
            plane_index: usize,
        ) -> usize;
        fn CVPixelBufferGetHeightOfPlane(
            pixel_buffer: CVPixelBufferRef,
            plane_index: usize,
        ) -> usize;
        fn CVPixelBufferRelease(texture: CVPixelBufferRef);
    }

    #[link(name = "CoreMedia", kind = "framework")]
    extern "C" {
        static kCMSampleAttachmentKey_NotSync: CFStringRef;
        fn CMSampleBufferGetSampleAttachmentsArray(
            sbuf: CMSampleBufferRef,
            create_if_necessary: u8,
        ) -> CFArrayRef;
        fn CMSampleBufferGetFormatDescription(sbuf: CMSampleBufferRef) -> CMFormatDescriptionRef;
        fn CMSampleBufferGetDataBuffer(sbuf: CMSampleBufferRef) -> CMBlockBufferRef;
        fn CMBlockBufferGetDataLength(the_buffer: CMBlockBufferRef) -> usize;
        fn CMBlockBufferCopyDataBytes(
            the_source_buffer: CMBlockBufferRef,
            offset_to_data: usize,
            data_length: usize,
            destination: *mut c_void,
        ) -> i32;
        fn CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
            video_desc: CMFormatDescriptionRef,
            parameter_set_index: usize,
            parameter_set_pointer_out: *mut *const u8,
            parameter_set_size_out: *mut usize,
            parameter_set_count_out: *mut usize,
            nal_unit_header_length_out: *mut i32,
        ) -> i32;
        fn CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(
            video_desc: CMFormatDescriptionRef,
            parameter_set_index: usize,
            parameter_set_pointer_out: *mut *const u8,
            parameter_set_size_out: *mut usize,
            parameter_set_count_out: *mut usize,
            nal_unit_header_length_out: *mut i32,
        ) -> i32;
    }

    #[link(name = "VideoToolbox", kind = "framework")]
    extern "C" {
        static kVTCompressionPropertyKey_RealTime: CFStringRef;
        static kVTCompressionPropertyKey_AllowFrameReordering: CFStringRef;
        static kVTCompressionPropertyKey_AllowOpenGOP: CFStringRef;
        static kVTCompressionPropertyKey_MaxFrameDelayCount: CFStringRef;
        static kVTCompressionPropertyKey_ExpectedFrameRate: CFStringRef;
        static kVTCompressionPropertyKey_AverageBitRate: CFStringRef;
        static kVTCompressionPropertyKey_ColorPrimaries: CFStringRef;
        static kVTCompressionPropertyKey_TransferFunction: CFStringRef;
        static kVTCompressionPropertyKey_YCbCrMatrix: CFStringRef;
        static kVTEncodeFrameOptionKey_ForceKeyFrame: CFStringRef;

        fn VTCompressionSessionCreate(
            allocator: CFAllocatorRef,
            width: i32,
            height: i32,
            codec_type: u32,
            encoder_specification: CFDictionaryRef,
            source_image_buffer_attributes: CFDictionaryRef,
            compressed_data_allocator: CFAllocatorRef,
            output_callback: Option<VTCompressionOutputCallback>,
            output_callback_ref_con: *mut c_void,
            compression_session_out: *mut VTCompressionSessionRef,
        ) -> i32;
        fn VTSessionSetProperty(
            session: VTCompressionSessionRef,
            property_key: CFStringRef,
            property_value: CFTypeRef,
        ) -> i32;
        fn VTCompressionSessionPrepareToEncodeFrames(session: VTCompressionSessionRef) -> i32;
        fn VTCompressionSessionEncodeFrame(
            session: VTCompressionSessionRef,
            image_buffer: CVPixelBufferRef,
            presentation_timestamp: CMTime,
            duration: CMTime,
            frame_properties: CFDictionaryRef,
            source_frame_ref_con: *mut c_void,
            info_flags_out: *mut u32,
        ) -> i32;
        fn VTCompressionSessionCompleteFrames(
            session: VTCompressionSessionRef,
            complete_until_pts: CMTime,
        ) -> i32;
        fn VTCompressionSessionInvalidate(session: VTCompressionSessionRef);
    }

    struct VtCallbackSink {
        codec: PortalLocalCodec,
        last_unit: Option<(Vec<u8>, bool)>,
        last_status: i32,
    }

    fn set_vt_int_prop(session: VTCompressionSessionRef, key: CFStringRef, value: i32) {
        unsafe {
            let num = CFNumberCreate(
                null(),
                K_CF_NUMBER_SINT32_TYPE,
                (&value as *const i32).cast::<c_void>(),
            );
            if !num.is_null() {
                let _ = VTSessionSetProperty(session, key, num);
                CFRelease(num);
            }
        }
    }

    fn lookup_max_allowed_qp_key() -> Option<CFStringRef> {
        unsafe {
            let sym = libc::dlsym(
                libc::RTLD_DEFAULT,
                b"kVTCompressionPropertyKey_MaxAllowedFrameQP\0".as_ptr().cast::<c_char>(),
            );
            if sym.is_null() {
                None
            } else {
                let cf = *(sym as *const CFStringRef);
                if cf.is_null() { None } else { Some(cf) }
            }
        }
    }

    extern "C" fn vt_output_callback(
        output_callback_ref_con: *mut c_void,
        _source_frame_ref_con: *mut c_void,
        status: i32,
        _info_flags: u32,
        sample_buffer: CMSampleBufferRef,
    ) {
        if output_callback_ref_con.is_null() {
            return;
        }
        let sink_mutex = unsafe { &*(output_callback_ref_con as *const Mutex<VtCallbackSink>) };
        let Ok(mut sink) = sink_mutex.lock() else {
            return;
        };
        sink.last_status = status;
        if status != 0 || sample_buffer.is_null() {
            return;
        }
        unsafe {
            let mut is_keyframe = true;
            let attachments = CMSampleBufferGetSampleAttachmentsArray(sample_buffer, 0);
            if !attachments.is_null() && CFArrayGetCount(attachments) > 0 {
                let dict = CFArrayGetValueAtIndex(attachments, 0) as CFDictionaryRef;
                if !dict.is_null() && CFDictionaryContainsKey(dict, kCMSampleAttachmentKey_NotSync) != 0 {
                    let val = CFDictionaryGetValue(dict, kCMSampleAttachmentKey_NotSync) as CFBooleanRef;
                    if !val.is_null() && CFBooleanGetValue(val) != 0 {
                        is_keyframe = false;
                    }
                }
            }

            let mut annex_b = Vec::new();
            let mut nal_len_size: usize = 4;
            let fmt = CMSampleBufferGetFormatDescription(sample_buffer);
            if !fmt.is_null() {
                let mut param_count: usize = 0;
                let mut hdr_len: i32 = 4;
                if sink.codec == PortalLocalCodec::Hevc {
                    let _ = CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(
                        fmt,
                        0,
                        null_mut(),
                        null_mut(),
                        &mut param_count,
                        &mut hdr_len,
                    );
                    if hdr_len == 1 || hdr_len == 2 || hdr_len == 4 {
                        nal_len_size = hdr_len as usize;
                    }
                    if is_keyframe {
                        for idx in 0..param_count {
                            let mut ptr: *const u8 = null();
                            let mut size: usize = 0;
                            if CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(
                                fmt,
                                idx,
                                &mut ptr,
                                &mut size,
                                null_mut(),
                                null_mut(),
                            ) == 0
                                && !ptr.is_null()
                                && size > 0
                            {
                                annex_b.extend_from_slice(&[0, 0, 0, 1]);
                                annex_b.extend_from_slice(std::slice::from_raw_parts(ptr, size));
                            }
                        }
                    }
                } else {
                    let _ = CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                        fmt,
                        0,
                        null_mut(),
                        null_mut(),
                        &mut param_count,
                        &mut hdr_len,
                    );
                    if hdr_len == 1 || hdr_len == 2 || hdr_len == 4 {
                        nal_len_size = hdr_len as usize;
                    }
                    if is_keyframe {
                        for idx in 0..param_count {
                            let mut ptr: *const u8 = null();
                            let mut size: usize = 0;
                            if CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                                fmt,
                                idx,
                                &mut ptr,
                                &mut size,
                                null_mut(),
                                null_mut(),
                            ) == 0
                                && !ptr.is_null()
                                && size > 0
                            {
                                annex_b.extend_from_slice(&[0, 0, 0, 1]);
                                annex_b.extend_from_slice(std::slice::from_raw_parts(ptr, size));
                            }
                        }
                    }
                }
            }

            let data_buf = CMSampleBufferGetDataBuffer(sample_buffer);
            if data_buf.is_null() {
                return;
            }
            let total_len = CMBlockBufferGetDataLength(data_buf);
            if total_len == 0 {
                return;
            }
            let mut raw = vec![0u8; total_len];
            if CMBlockBufferCopyDataBytes(data_buf, 0, total_len, raw.as_mut_ptr().cast::<c_void>())
                != 0
            {
                return;
            }

            let mut off = 0usize;
            while off + nal_len_size <= raw.len() {
                let nal_len = match nal_len_size {
                    1 => raw[off] as usize,
                    2 => u16::from_be_bytes([raw[off], raw[off + 1]]) as usize,
                    _ => u32::from_be_bytes([raw[off], raw[off + 1], raw[off + 2], raw[off + 3]])
                        as usize,
                };
                off += nal_len_size;
                if nal_len == 0 || off + nal_len > raw.len() {
                    break;
                }
                annex_b.extend_from_slice(&[0, 0, 0, 1]);
                annex_b.extend_from_slice(&raw[off..off + nal_len]);
                off += nal_len;
            }

            if !annex_b.is_empty() {
                sink.last_unit = Some((annex_b, is_keyframe));
            }
        }
    }

    /// Zero-copy macOS VideoToolbox NV12 (`420v`) -> H.264/HEVC hardware encoder.
    pub struct VtHardwareEncoder {
        session: VTCompressionSessionRef,
        sink: Box<Mutex<VtCallbackSink>>,
        codec: PortalLocalCodec,
        width: u32,
        height: u32,
        last_max_qp: u8,
        cadence: PortalEncoderCadenceState,
    }

    impl VtHardwareEncoder {
        pub fn new(
            codec: PortalLocalCodec,
            width: u32,
            height: u32,
            fps: u32,
            bitrate_bps: u32,
        ) -> Result<Self, String> {
            let codec_fourcc = match codec {
                PortalLocalCodec::H264 => K_CM_VIDEO_CODEC_H264,
                PortalLocalCodec::Hevc => K_CM_VIDEO_CODEC_HEVC,
                _ => return Err("unsupported_vt_codec".into()),
            };
            let w = (width.max(16) & !1) as i32;
            let h = (height.max(16) & !1) as i32;
            let clamped_fps = clamp_portal_fps(fps) as i32;
            let sink = Box::new(Mutex::new(VtCallbackSink {
                codec,
                last_unit: None,
                last_status: 0,
            }));
            let sink_ptr = (&*sink as *const Mutex<VtCallbackSink>) as *mut c_void;
            let mut session: VTCompressionSessionRef = null_mut();
            let status = unsafe {
                VTCompressionSessionCreate(
                    null(),
                    w,
                    h,
                    codec_fourcc,
                    null(),
                    null(),
                    null(),
                    Some(vt_output_callback),
                    sink_ptr,
                    &mut session,
                )
            };
            if status != 0 || session.is_null() {
                return Err(format!("vt_create_failed:{status}"));
            }
            unsafe {
                let _ = VTSessionSetProperty(
                    session,
                    kVTCompressionPropertyKey_RealTime,
                    kCFBooleanTrue,
                );
                let _ = VTSessionSetProperty(
                    session,
                    kVTCompressionPropertyKey_AllowFrameReordering,
                    kCFBooleanFalse,
                );
                let _ = VTSessionSetProperty(
                    session,
                    kVTCompressionPropertyKey_AllowOpenGOP,
                    kCFBooleanFalse,
                );
                set_vt_int_prop(session, kVTCompressionPropertyKey_MaxFrameDelayCount, 0);
                set_vt_int_prop(session, kVTCompressionPropertyKey_ExpectedFrameRate, clamped_fps);
                set_vt_int_prop(
                    session,
                    kVTCompressionPropertyKey_AverageBitRate,
                    bitrate_bps.clamp(500_000, 60_000_000) as i32,
                );
                let _ = VTSessionSetProperty(
                    session,
                    kVTCompressionPropertyKey_ColorPrimaries,
                    kCVImageBufferColorPrimaries_ITU_R_709_2,
                );
                let _ = VTSessionSetProperty(
                    session,
                    kVTCompressionPropertyKey_TransferFunction,
                    kCVImageBufferTransferFunction_sRGB,
                );
                let _ = VTSessionSetProperty(
                    session,
                    kVTCompressionPropertyKey_YCbCrMatrix,
                    kCVImageBufferYCbCrMatrix_ITU_R_709_2,
                );
                let _ = VTCompressionSessionPrepareToEncodeFrames(session);
            }
            Ok(Self {
                session,
                sink,
                codec,
                width: w as u32,
                height: h as u32,
                last_max_qp: 0,
                cadence: PortalEncoderCadenceState::new(),
            })
        }

        pub fn cadence(&self) -> &PortalEncoderCadenceState {
            &self.cadence
        }

        /// Encodes an NV12 (`420v`) `CVPixelBufferRef` zero-copy with immediate `CompleteFrames` flush.
        /// Returns `Ok(None)` when static idle silence (`0 B/s`) suppresses encoding.
        pub unsafe fn encode_nv12_pixel_buffer(
            &mut self,
            pixel_buffer: *mut c_void,
            pts_us: i64,
            has_dirty_pixels: bool,
            force_idr: bool,
        ) -> Result<Option<VtEncodedAccessUnit>, String> {
            let decision = self.cadence.decide_next(has_dirty_pixels, force_idr);
            let (want_keyframe, max_qp, refinement_pass) = match decision {
                PortalEncodeDecision::SkipIdle => return Ok(None),
                PortalEncodeDecision::Emit {
                    force_keyframe,
                    max_qp,
                    refinement_pass,
                } => (force_keyframe, max_qp, refinement_pass),
            };

            if max_qp != self.last_max_qp {
                if let Some(qp_key) = lookup_max_allowed_qp_key() {
                    set_vt_int_prop(self.session, qp_key, max_qp as i32);
                }
                self.last_max_qp = max_qp;
            }

            if let Ok(mut guard) = self.sink.lock() {
                guard.last_unit = None;
                guard.last_status = 0;
            }

            let frame_props: CFDictionaryRef = if want_keyframe {
                let keys = [kVTEncodeFrameOptionKey_ForceKeyFrame as *const c_void];
                let vals = [kCFBooleanTrue as *const c_void];
                CFDictionaryCreate(
                    null(),
                    keys.as_ptr(),
                    vals.as_ptr(),
                    1,
                    &kCFTypeDictionaryKeyCallBacks,
                    &kCFTypeDictionaryValueCallBacks,
                )
            } else {
                null()
            };

            let pts = CMTime {
                value: pts_us,
                timescale: 1_000_000,
                flags: K_CM_TIME_FLAGS_VALID,
                epoch: 0,
            };
            let enc_status = VTCompressionSessionEncodeFrame(
                self.session,
                pixel_buffer,
                pts,
                K_CM_TIME_INVALID,
                frame_props,
                null_mut(),
                null_mut(),
            );
            if !frame_props.is_null() {
                CFRelease(frame_props);
            }
            if enc_status != 0 {
                return Err(format!("vt_encode_failed:{enc_status}"));
            }
            let flush_status = VTCompressionSessionCompleteFrames(self.session, K_CM_TIME_INVALID);
            if flush_status != 0 {
                return Err(format!("vt_flush_failed:{flush_status}"));
            }

            let Ok(mut guard) = self.sink.lock() else {
                return Err("vt_sink_poisoned".into());
            };
            if guard.last_status != 0 {
                return Err(format!("vt_callback_failed:{}", guard.last_status));
            }
            let Some((annex_b, is_keyframe)) = guard.last_unit.take() else {
                return Err("vt_empty_output".into());
            };
            Ok(Some(VtEncodedAccessUnit {
                codec: self.codec,
                annex_b,
                is_keyframe,
                width: self.width,
                height: self.height,
                pts_us,
                max_qp,
                refinement_pass,
            }))
        }

        /// Allocates an NV12 (`420v`) `CVPixelBuffer` filled with synthetic luma/chroma planes
        /// and encodes it via real macOS VideoToolbox hardware acceleration (used by tests & diagnostics).
        pub fn encode_synthetic_nv12(
            &mut self,
            luma_seed: u8,
            chroma_val: u8,
            pts_us: i64,
            has_dirty_pixels: bool,
            force_idr: bool,
        ) -> Result<Option<VtEncodedAccessUnit>, String> {
            unsafe {
                let mut pb: CVPixelBufferRef = null_mut();
                let rc = CVPixelBufferCreate(
                    null(),
                    self.width as usize,
                    self.height as usize,
                    K_CV_PIXEL_FORMAT_420V,
                    null(),
                    &mut pb,
                );
                if rc != 0 || pb.is_null() {
                    return Err(format!("cv_pixel_buffer_create_failed:{rc}"));
                }
                CVPixelBufferLockBaseAddress(pb, K_CV_PIXEL_BUFFER_LOCK_NONE);
                let y_ptr = CVPixelBufferGetBaseAddressOfPlane(pb, 0);
                let y_stride = CVPixelBufferGetBytesPerRowOfPlane(pb, 0);
                let y_rows = CVPixelBufferGetHeightOfPlane(pb, 0);
                if !y_ptr.is_null() {
                    for row in 0..y_rows {
                        let dst = std::slice::from_raw_parts_mut(y_ptr.add(row * y_stride), y_stride);
                        let val = luma_seed.wrapping_add((row & 0x3f) as u8);
                        dst.fill(val);
                    }
                }
                let uv_ptr = CVPixelBufferGetBaseAddressOfPlane(pb, 1);
                let uv_stride = CVPixelBufferGetBytesPerRowOfPlane(pb, 1);
                let uv_rows = CVPixelBufferGetHeightOfPlane(pb, 1);
                if !uv_ptr.is_null() {
                    let dst = std::slice::from_raw_parts_mut(uv_ptr, uv_stride * uv_rows);
                    dst.fill(chroma_val);
                }
                CVPixelBufferUnlockBaseAddress(pb, K_CV_PIXEL_BUFFER_LOCK_NONE);
                let res = self.encode_nv12_pixel_buffer(pb, pts_us, has_dirty_pixels, force_idr);
                CVPixelBufferRelease(pb);
                res
            }
        }
    }

    impl Drop for VtHardwareEncoder {
        fn drop(&mut self) {
            unsafe {
                if !self.session.is_null() {
                    VTCompressionSessionInvalidate(self.session);
                    CFRelease(self.session.cast::<c_void>());
                    self.session = null_mut();
                }
            }
        }
    }
}

#[cfg(not(target_os = "macos"))]
#[allow(dead_code)]
pub mod mac_vt {
    use super::{PortalLocalCodec, VtEncodedAccessUnit};

    /// Cross-platform stub on Linux / Windows; callers fall back transparently to `PKF1`.
    pub struct VtHardwareEncoder;

    impl VtHardwareEncoder {
        pub fn new(
            _codec: PortalLocalCodec,
            _width: u32,
            _height: u32,
            _fps: u32,
            _bitrate_bps: u32,
        ) -> Result<Self, String> {
            Err("videotoolbox_unavailable_on_platform".into())
        }

        pub fn encode_synthetic_nv12(
            &mut self,
            _luma_seed: u8,
            _chroma_val: u8,
            _pts_us: i64,
            _has_dirty_pixels: bool,
            _force_idr: bool,
        ) -> Result<Option<VtEncodedAccessUnit>, String> {
            Err("videotoolbox_unavailable_on_platform".into())
        }
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use crate::local_term::{base64_decode, base64_encode};
    use crate::logging;
    use crate::perm_companion;
    use crate::perms::{self, State};
    use serde::{Deserialize, Serialize};
    use serde_json::json;
    use std::fs::{self, Permissions};
    use std::io::{BufRead, BufReader, Read, Write};
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    use std::os::unix::net::{UnixListener, UnixStream};
    use std::path::{Path, PathBuf};
    use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
    use std::sync::{Mutex, OnceLock};
    use std::time::{Duration, Instant, SystemTime};
    use tauri::AppHandle;

    const SOCKET_NAME: &str = "desktop-portal.sock";
    const MAX_REQ_BYTES: usize = 256 * 1024;
    const MAX_ARGS: usize = 16;
    const MAX_TIMEOUT_MS: u64 = 8000;
    const DEFAULT_TIMEOUT_MS: u64 = 4800;

    static RUNNING: AtomicBool = AtomicBool::new(false);
    static SOCK_PATH: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();
    static APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();
    static CAPTURE_WORKER: OnceLock<Mutex<WorkerSlot>> = OnceLock::new();
    static INPUT_WORKER: OnceLock<Mutex<WorkerSlot>> = OnceLock::new();
    static CAPTURE_WORKER_PID: AtomicU32 = AtomicU32::new(0);
    static INPUT_WORKER_PID: AtomicU32 = AtomicU32::new(0);
    static REAPER_HANDOFF: crate::energy::ReaperHandoff = crate::energy::ReaperHandoff::new();

    #[derive(Debug, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct BridgeRequest {
        #[serde(default)]
        args: Vec<String>,
        #[serde(default)]
        timeout_ms: Option<u64>,
        #[serde(default)]
        binary_response: bool,
    }

    #[derive(Debug, Default, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct BridgeResponse {
        code: i32,
        stdout_base64: String,
        stderr: String,
        #[serde(default)]
        keep_alive: bool,
    }

    type HelperSignature = (PathBuf, Option<SystemTime>, u64);

    struct PersistentWorker {
        sig: HelperSignature,
        bin_mode: bool,
        child: Child,
        stdin: ChildStdin,
        stdout: BufReader<ChildStdout>,
        last_used: Instant,
    }

    impl PersistentWorker {
        fn stop(mut self) {
            drop(self.stdin);
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }

    #[derive(Default)]
    struct WorkerSlot {
        worker: Option<PersistentWorker>,
        serve_unsupported_for: Option<HelperSignature>,
        bin_serve_unsupported_for: Option<HelperSignature>,
    }

    pub fn set_app_handle(app: &AppHandle) {
        let _ = APP_HANDLE.set(app.clone());
    }

    pub(super) fn hostd_state_dir() -> Option<PathBuf> {
        if let Some(dir) = std::env::var_os("HERDR_POCKET_STATE").filter(|v| !v.is_empty()) {
            return Some(PathBuf::from(dir));
        }
        let home = std::env::var_os("HOME").filter(|v| !v.is_empty())?;
        Some(PathBuf::from(home).join(".local/state/herdr-pocket"))
    }

    fn default_helper_path() -> Option<PathBuf> {
        Some(hostd_state_dir()?.join("bin").join("hp-mac-portal-v3"))
    }

    /// Minimum idle grace (seconds) before force-reaping an active portal worker while the main
    /// window is visible, preventing telemetry pressure sweeps from killing in-use workers at 0..1s.
    const FORCE_REAP_VISIBLE_ACTIVE_GRACE_SECS: u64 = 10;

    pub(super) fn is_allowed_subcommand(cmd: &str) -> bool {
        matches!(
            cmd,
            "check"
                | "list"
                | "display-bounds"
                | "capture"
                | "click"
                | "scroll"
                | "text"
                | "key"
                | "clipboard"
                | "open_accessibility"
                | "open_screen_recording"
        )
    }

    fn verify_owned_helper(path: &Path) -> Result<HelperSignature, String> {
        let meta = fs::symlink_metadata(path).map_err(|e| format!("helper_missing:{e}"))?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err("helper_invalid_type".into());
        }
        let current_uid = unsafe { libc::geteuid() } as u32;
        if meta.uid() != current_uid {
            return Err("helper_uid_mismatch".into());
        }
        Ok((path.to_path_buf(), meta.modified().ok(), meta.len()))
    }

    fn spawn_worker(
        helper: &Path,
        sig: HelperSignature,
        bin_mode: bool,
    ) -> Result<PersistentWorker, String> {
        let mut child = Command::new(helper)
            .arg(if bin_mode { "serve-bin" } else { "serve" })
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("spawn_failed:{e}"))?;
        let stdin = child.stdin.take().ok_or("worker_stdin_missing")?;
        let stdout = child.stdout.take().ok_or("worker_stdout_missing")?;
        Ok(PersistentWorker {
            sig,
            bin_mode,
            child,
            stdin,
            stdout: BufReader::new(stdout),
            last_used: Instant::now(),
        })
    }

    fn has_live_workers() -> bool {
        CAPTURE_WORKER_PID.load(Ordering::SeqCst) != 0
            || INPUT_WORKER_PID.load(Ordering::SeqCst) != 0
    }

    fn ensure_idle_reaper_started() {
        if !RUNNING.load(Ordering::SeqCst) {
            return;
        }
        if !REAPER_HANDOFF.try_claim_start() {
            return;
        }
        let check_every = Duration::from_secs(crate::energy::PORTAL_REAPER_CHECK_SECS);
        let spawned = std::thread::Builder::new()
            .name("pocket-portal-reaper".into())
            .spawn(move || {
                let _ = crate::qos::set_current_thread_qos(crate::qos::QosClass::Background);
                loop {
                    std::thread::sleep(check_every);
                    if !RUNNING.load(Ordering::SeqCst) {
                        REAPER_HANDOFF.force_release();
                        return;
                    }
                    let _ = reap_idle_workers(false);
                    if !has_live_workers()
                        && REAPER_HANDOFF
                            .try_release_if_idle(|| RUNNING.load(Ordering::SeqCst) && has_live_workers())
                    {
                        return;
                    }
                }
            });
        if spawned.is_err() {
            REAPER_HANDOFF.force_release();
        }
    }

    /// Reaps persistent `hp-mac-portal-v3` workers that have been idle longer than the visibility
    /// TTL (or immediately when `force` is true, e.g. under hard memory pressure).
    /// Returns the number of worker processes stopped.
    pub fn reap_idle_workers(force: bool) -> usize {
        let now = Instant::now();
        let window_visible = crate::resources::window_visible();
        let mut reaped = 0usize;
        for (cell, pid_slot, label) in [
            (&CAPTURE_WORKER, &CAPTURE_WORKER_PID, "capture"),
            (&INPUT_WORKER, &INPUT_WORKER_PID, "input"),
        ] {
            let Some(m) = cell.get() else {
                continue;
            };
            let Ok(mut slot) = m.try_lock() else {
                continue;
            };
            let should_reap = slot.worker.as_ref().is_some_and(|w| {
                let idle_for = now.saturating_duration_since(w.last_used);
                if force
                    && window_visible
                    && idle_for < Duration::from_secs(FORCE_REAP_VISIBLE_ACTIVE_GRACE_SECS)
                {
                    return false;
                }
                crate::energy::should_reap_portal_worker(idle_for, force, window_visible)
            });
            if should_reap {
                if let Some(old) = slot.worker.take() {
                    let idle_secs = now.saturating_duration_since(old.last_used).as_secs();
                    pid_slot.store(0, Ordering::SeqCst);
                    old.stop();
                    reaped += 1;
                    logging::info(
                        "portal_bridge",
                        "reaped idle portal worker",
                        json!({
                            "slot": label,
                            "idleSecs": idle_secs,
                            "force": force,
                            "windowVisible": window_visible,
                        }),
                    );
                }
            }
        }
        reaped
    }

    fn read_bin_packet(stdout: &mut BufReader<ChildStdout>) -> Option<(i32, Vec<u8>, String)> {
        let mut hdr = [0u8; 16];
        stdout.read_exact(&mut hdr).ok()?;
        if &hdr[..4] != b"HPB1" {
            return None;
        }
        let code = i32::from_be_bytes([hdr[4], hdr[5], hdr[6], hdr[7]]);
        let meta_len = u32::from_be_bytes([hdr[8], hdr[9], hdr[10], hdr[11]]) as usize;
        let out_len = u32::from_be_bytes([hdr[12], hdr[13], hdr[14], hdr[15]]) as usize;
        if meta_len > 1024 * 1024 || out_len > 64 * 1024 * 1024 {
            return None;
        }
        let mut meta_bytes = vec![0u8; meta_len];
        if meta_len > 0 && stdout.read_exact(&mut meta_bytes).is_err() {
            return None;
        }
        let mut out_bytes = vec![0u8; out_len];
        if out_len > 0 && stdout.read_exact(&mut out_bytes).is_err() {
            return None;
        }
        let meta = String::from_utf8_lossy(&meta_bytes).into_owned();
        Some((code, out_bytes, meta))
    }

    fn worker_pid_slot(slot_cell: &OnceLock<Mutex<WorkerSlot>>) -> &'static AtomicU32 {
        if std::ptr::eq(slot_cell, &CAPTURE_WORKER) {
            &CAPTURE_WORKER_PID
        } else {
            &INPUT_WORKER_PID
        }
    }

    fn try_persistent_raw(
        slot_cell: &OnceLock<Mutex<WorkerSlot>>,
        helper: &Path,
        args: &[String],
        prefer_bin: bool,
    ) -> Result<Option<(i32, Vec<u8>, String)>, String> {
        let sig = verify_owned_helper(helper)?;
        let pid_slot = worker_pid_slot(slot_cell);
        let cell = slot_cell.get_or_init(|| Mutex::new(WorkerSlot::default()));
        let Ok(mut slot) = cell.lock() else {
            return Ok(None);
        };
        if slot.serve_unsupported_for.as_ref() == Some(&sig) {
            return Ok(None);
        }

        let try_modes: &[bool] =
            if prefer_bin && slot.bin_serve_unsupported_for.as_ref() != Some(&sig) {
                &[true, false]
            } else {
                &[false]
            };

        for &want_bin in try_modes {
            let need_respawn = match slot.worker.as_mut() {
                Some(w) if w.sig == sig && w.bin_mode == want_bin => {
                    matches!(w.child.try_wait(), Ok(Some(_)) | Err(_))
                }
                _ => true,
            };
            if need_respawn {
                if let Some(old) = slot.worker.take() {
                    pid_slot.store(0, Ordering::SeqCst);
                    old.stop();
                }
                match spawn_worker(helper, sig.clone(), want_bin) {
                    Ok(w) => {
                        // Publish worker PID with SeqCst BEFORE claiming reaper ownership so the
                        // Dekker handoff in `REAPER_HANDOFF` can never strand a live worker.
                        pid_slot.store(w.child.id(), Ordering::SeqCst);
                        slot.worker = Some(w);
                        ensure_idle_reaper_started();
                    }
                    Err(_) => {
                        if want_bin {
                            slot.bin_serve_unsupported_for = Some(sig.clone());
                            continue;
                        }
                        return Ok(None);
                    }
                }
            }

            let Some(w) = slot.worker.as_mut() else {
                return Ok(None);
            };
            w.last_used = Instant::now();
            let req_line = match serde_json::to_string(&json!({ "args": args })) {
                Ok(s) => s,
                Err(_) => return Ok(None),
            };
            if w.stdin.write_all(req_line.as_bytes()).is_err()
                || w.stdin.write_all(b"\n").is_err()
                || w.stdin.flush().is_err()
            {
                if let Some(old) = slot.worker.take() {
                    pid_slot.store(0, Ordering::SeqCst);
                    old.stop();
                }
                continue;
            }

            if w.bin_mode {
                if let Some((code, out_bytes, stderr)) = read_bin_packet(&mut w.stdout) {
                    if stderr != "unsupported_serve" {
                        return Ok(Some((code, out_bytes, stderr)));
                    }
                }
                if let Some(old) = slot.worker.take() {
                    pid_slot.store(0, Ordering::Release);
                    old.stop();
                }
                slot.bin_serve_unsupported_for = Some(sig.clone());
                continue;
            }

            let mut resp_line = String::new();
            match w.stdout.read_line(&mut resp_line) {
                Ok(0) | Err(_) => {
                    if let Some(old) = slot.worker.take() {
                        pid_slot.store(0, Ordering::Release);
                        old.stop();
                    }
                    slot.serve_unsupported_for = Some(sig);
                    return Ok(None);
                }
                Ok(_) => match serde_json::from_str::<BridgeResponse>(resp_line.trim()) {
                    Ok(resp) if resp.stderr != "unsupported_serve" => {
                        let raw = base64_decode(resp.stdout_base64.as_bytes()).unwrap_or_default();
                        return Ok(Some((resp.code, raw, resp.stderr)));
                    }
                    _ => {
                        if let Some(old) = slot.worker.take() {
                            pid_slot.store(0, Ordering::Release);
                            old.stop();
                        }
                        slot.serve_unsupported_for = Some(sig);
                        return Ok(None);
                    }
                },
            }
        }
        Ok(None)
    }

    fn try_persistent_worker(
        slot_cell: &OnceLock<Mutex<WorkerSlot>>,
        helper: &Path,
        args: &[String],
    ) -> Result<Option<BridgeResponse>, String> {
        let prefer_bin = args.first().map(|s| s.as_str()) == Some("capture");
        match try_persistent_raw(slot_cell, helper, args, prefer_bin)? {
            Some((code, raw, stderr)) => Ok(Some(BridgeResponse {
                code,
                stdout_base64: base64_encode(&raw),
                stderr,
                keep_alive: false,
            })),
            None => Ok(None),
        }
    }

    fn run_helper_raw_with_timeout(
        helper: &Path,
        args: &[String],
        timeout: Duration,
    ) -> Result<(i32, Vec<u8>, String), String> {
        let _ = verify_owned_helper(helper)?;
        let mut child = Command::new(helper)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("spawn_failed:{e}"))?;

        let mut stdout_pipe = child.stdout.take();
        let mut stderr_pipe = child.stderr.take();
        let out_handle = std::thread::spawn(move || {
            let mut buf = Vec::new();
            if let Some(ref mut r) = stdout_pipe {
                let _ = r.read_to_end(&mut buf);
            }
            buf
        });
        let err_handle = std::thread::spawn(move || {
            let mut buf = Vec::new();
            if let Some(ref mut r) = stderr_pipe {
                let _ = r.read_to_end(&mut buf);
            }
            String::from_utf8_lossy(&buf).into_owned()
        });

        let deadline = Instant::now() + timeout;
        let code = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status.code().unwrap_or(-1),
                Ok(None) => {
                    if Instant::now() >= deadline {
                        let _ = child.kill();
                        let _ = child.wait();
                        let _ = out_handle.join();
                        let _ = err_handle.join();
                        return Ok((-1, Vec::new(), "helper_timeout".into()));
                    }
                    std::thread::sleep(Duration::from_millis(8));
                }
                Err(e) => {
                    let _ = child.kill();
                    let _ = out_handle.join();
                    let _ = err_handle.join();
                    return Err(format!("wait_failed:{e}"));
                }
            }
        };
        let stdout = out_handle.join().unwrap_or_default();
        let stderr = err_handle.join().unwrap_or_default();
        Ok((code, stdout, stderr))
    }

    fn run_helper_with_timeout(
        helper: &Path,
        args: &[String],
        timeout: Duration,
    ) -> Result<BridgeResponse, String> {
        let (code, stdout, stderr) = run_helper_raw_with_timeout(helper, args, timeout)?;
        Ok(BridgeResponse {
            code,
            stdout_base64: base64_encode(&stdout),
            stderr,
            keep_alive: false,
        })
    }

    pub(super) fn is_valid_window_target(target: &str) -> bool {
        if let Some(idx) = target.strip_prefix("screen:") {
            return !idx.is_empty() && idx.bytes().all(|b| b.is_ascii_digit());
        }
        if let Some(did) = target.strip_prefix("display:") {
            return !did.is_empty() && did.bytes().all(|b| b.is_ascii_digit());
        }
        !target.is_empty() && target.bytes().all(|b| b.is_ascii_digit())
    }

    pub(super) fn pack_local_capture_packet(code: i32, raw_out: &[u8], stderr: &str) -> Vec<u8> {
        let status: u8 = if code == 2 {
            2
        } else if code != 0 {
            3
        } else if raw_out.is_empty() {
            1
        } else {
            0
        };
        let meta = stderr.as_bytes();
        let meta_len = (meta.len().min(u32::MAX as usize)) as u32;
        let mut pkt = Vec::with_capacity(5 + meta_len as usize + raw_out.len());
        pkt.push(status);
        pkt.extend_from_slice(&meta_len.to_be_bytes());
        pkt.extend_from_slice(&meta[..meta_len as usize]);
        pkt.extend_from_slice(raw_out);
        pkt
    }

    pub fn capture_local_binary_packet(
        window_id: &str,
        max_width: u32,
        quality: u32,
        show_cursor: bool,
        fps: u32,
        since_seq: Option<&str>,
    ) -> Result<Vec<u8>, String> {
        if !is_valid_window_target(window_id) {
            return Err("invalid_window_target".into());
        }
        let helper = default_helper_path().ok_or_else(|| "helper_path_unavailable".to_string())?;
        let mut args = vec![
            "capture".to_string(),
            window_id.to_string(),
            max_width.clamp(480, 2560).to_string(),
            quality.clamp(35, 95).to_string(),
            if show_cursor { "1" } else { "0" }.to_string(),
            super::clamp_portal_fps(fps).to_string(),
        ];
        if let Some(seq) = since_seq.filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())) {
            args.push(seq.to_string());
        }
        if let Ok(Some((code, out, stderr))) = try_persistent_raw(&CAPTURE_WORKER, &helper, &args, true) {
            return Ok(pack_local_capture_packet(code, &out, &stderr));
        }
        let (code, out, stderr) =
            run_helper_raw_with_timeout(&helper, &args, Duration::from_millis(DEFAULT_TIMEOUT_MS))?;
        Ok(pack_local_capture_packet(code, &out, &stderr))
    }

    pub(super) fn handle_request_line(line: &str, helper_override: Option<&Path>) -> String {
        let respond = |mut res: BridgeResponse| {
            res.keep_alive = true;
            serde_json::to_string(&res).unwrap_or_else(|_| {
                "{\"code\":-1,\"stdoutBase64\":\"\",\"stderr\":\"encode_error\",\"keepAlive\":true}".into()
            })
        };

        let Ok(req) = serde_json::from_str::<BridgeRequest>(line) else {
            return respond(BridgeResponse {
                code: -1,
                stderr: "invalid_request".into(),
                ..Default::default()
            });
        };
        if req.args.is_empty() || req.args.len() > MAX_ARGS {
            return respond(BridgeResponse {
                code: -1,
                stderr: "invalid_args".into(),
                ..Default::default()
            });
        }
        let cmd = req.args[0].as_str();
        if !is_allowed_subcommand(cmd) {
            return respond(BridgeResponse {
                code: -1,
                stderr: "disallowed_command".into(),
                ..Default::default()
            });
        }

        if cmd == "check" {
            let st = perms::status();
            let payload = serde_json::to_string(&json!({
                "screenCapture": st.screen_recording == State::Granted,
                "accessibility": st.accessibility == State::Granted,
                "bridgeVersion": 3,
                "binaryBridge": true,
                "maxFps": super::PORTAL_MAX_FPS,
                "videoCodecs": ["h264", "hevc"]
            }))
            .unwrap_or_else(|_| "{\"screenCapture\":false,\"accessibility\":false,\"bridgeVersion\":3}".into());
            return respond(BridgeResponse {
                code: 0,
                stdout_base64: base64_encode(payload.as_bytes()),
                ..Default::default()
            });
        }

        if cmd == "open_accessibility" || cmd == "open_screen_recording" {
            let kind = if cmd == "open_accessibility" {
                "accessibility"
            } else {
                "screenRecording"
            };
            let _ = perms::request(kind);
            let _ = perms::open_settings(kind);
            if let Some(app) = APP_HANDLE.get() {
                perm_companion::show(app, kind);
            }
            let payload = format!("{{\"opened\":true,\"kind\":\"{kind}\"}}");
            return respond(BridgeResponse {
                code: 0,
                stdout_base64: base64_encode(payload.as_bytes()),
                ..Default::default()
            });
        }

        let Some(helper) = helper_override
            .map(PathBuf::from)
            .or_else(default_helper_path)
        else {
            return respond(BridgeResponse {
                code: -1,
                stderr: "helper_path_unavailable".into(),
                ..Default::default()
            });
        };

        // Bypass shared persistent worker slots when running unit tests with a custom override
        // unless using normal helper lifecycle; wait: using worker slots works with helper_override
        // too because sig includes helper PathBuf! Still keep dedicated capture vs input slots so
        // frame capture never stalls mouse/keyboard injection.
        let slot = if cmd == "capture" {
            &CAPTURE_WORKER
        } else {
            &INPUT_WORKER
        };
        if let Ok(Some(resp)) = try_persistent_worker(slot, &helper, &req.args) {
            return respond(resp);
        }

        let timeout_ms = req
            .timeout_ms
            .unwrap_or(DEFAULT_TIMEOUT_MS)
            .clamp(400, MAX_TIMEOUT_MS);
        match run_helper_with_timeout(&helper, &req.args, Duration::from_millis(timeout_ms)) {
            Ok(resp) => respond(resp),
            Err(err) => respond(BridgeResponse {
                code: -1,
                stderr: err,
                ..Default::default()
            }),
        }
    }

    fn parse_meta_dims_and_flags(meta: &str) -> (u16, u16, u32, u8) {
        let mut width = 0u16;
        let mut height = 0u16;
        let mut seq = 0u32;
        let mut flags = super::PORTAL_LOCAL_FLAG_SRGB;
        for line in meta.lines() {
            if let Some(d) = line.strip_prefix("dims:") {
                if let Some((w, h)) = d.split_once('x') {
                    width = w.trim().parse::<u16>().unwrap_or(0);
                    height = h.trim().parse::<u16>().unwrap_or(0);
                }
            } else if let Some(s) = line.strip_prefix("seq:") {
                seq = s.trim().parse::<u32>().unwrap_or(0);
            } else if line.trim() == "unchanged" {
                flags |= super::PORTAL_LOCAL_FLAG_UNCHANGED;
            } else if line.trim() == "keyframe:1" {
                flags |= super::PORTAL_LOCAL_FLAG_KEYFRAME;
            } else if line.trim() == "refinement:1" || line.trim() == "refinement:2" {
                flags |= super::PORTAL_LOCAL_FLAG_REFINEMENT;
            }
        }
        (width, height, seq, flags)
    }

    fn handle_binary_request(req: &BridgeRequest, helper_override: Option<&Path>) -> Vec<u8> {
        let err_frame = |msg: &str| {
            super::encode_bridge_binary_frame(
                -1,
                super::PortalLocalCodec::Jpeg,
                0,
                0,
                0,
                0,
                0,
                msg,
                &[],
            )
        };
        if req.args.is_empty() || req.args.len() > MAX_ARGS {
            return err_frame("invalid_args");
        }
        let cmd = req.args[0].as_str();
        if !is_allowed_subcommand(cmd) {
            return err_frame("disallowed_command");
        }
        let Some(helper) = helper_override
            .map(PathBuf::from)
            .or_else(default_helper_path)
        else {
            return err_frame("helper_path_unavailable");
        };
        let slot = if cmd == "capture" {
            &CAPTURE_WORKER
        } else {
            &INPUT_WORKER
        };
        let raw_result = if let Ok(Some(res)) = try_persistent_raw(slot, &helper, &req.args, cmd == "capture") {
            Ok(res)
        } else {
            let timeout_ms = req
                .timeout_ms
                .unwrap_or(DEFAULT_TIMEOUT_MS)
                .clamp(400, MAX_TIMEOUT_MS);
            run_helper_raw_with_timeout(&helper, &req.args, Duration::from_millis(timeout_ms))
        };
        match raw_result {
            Ok((code, out_bytes, stderr)) => {
                let codec = super::PortalLocalCodec::from_meta_str(&stderr);
                let (width, height, seq, mut flags) = parse_meta_dims_and_flags(&stderr);
                if matches!(
                    codec,
                    super::PortalLocalCodec::Jpeg
                        | super::PortalLocalCodec::Png
                        | super::PortalLocalCodec::Webp
                ) {
                    flags |= super::PORTAL_LOCAL_FLAG_KEYFRAME;
                }
                let ts_us = SystemTime::now()
                    .duration_since(SystemTime::UNIX_EPOCH)
                    .map(|d| d.as_micros() as u64)
                    .unwrap_or(0);
                super::encode_bridge_binary_frame(
                    code, codec, flags, width, height, seq, ts_us, &stderr, &out_bytes,
                )
            }
            Err(e) => err_frame(&e),
        }
    }

    fn handle_connection(stream: UnixStream) {
        let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
        let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
        let Ok(mut writer) = stream.try_clone() else {
            return;
        };
        let mut reader = BufReader::new(stream);
        while RUNNING.load(Ordering::SeqCst) {
            let mut raw = Vec::new();
            let mut limited = (&mut reader).take((MAX_REQ_BYTES + 1) as u64);
            match limited.read_until(b'\n', &mut raw) {
                Ok(0) => break,
                Ok(_) if raw.len() > MAX_REQ_BYTES => break,
                Ok(_) => {
                    let line = String::from_utf8_lossy(&raw);
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    if let Ok(req) = serde_json::from_str::<BridgeRequest>(trimmed) {
                        if req.binary_response {
                            let bin_resp = handle_binary_request(&req, None);
                            if writer.write_all(&bin_resp).is_err() || writer.flush().is_err() {
                                break;
                            }
                            continue;
                        }
                    }
                    let resp = handle_request_line(trimmed, None);
                    if writer.write_all(resp.as_bytes()).is_err()
                        || writer.write_all(b"\n").is_err()
                        || writer.flush().is_err()
                    {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    }

    pub fn start(app: &AppHandle) {
        set_app_handle(app);
        if RUNNING.swap(true, Ordering::SeqCst) {
            return;
        }
        let Some(dir) = hostd_state_dir() else {
            RUNNING.store(false, Ordering::SeqCst);
            return;
        };
        if let Err(e) = fs::create_dir_all(&dir) {
            logging::warn(
                "portal_bridge",
                "failed to create state dir",
                json!({ "error": e.to_string() }),
            );
            RUNNING.store(false, Ordering::SeqCst);
            return;
        }
        let _ = fs::set_permissions(&dir, Permissions::from_mode(0o700));
        let sock_path = dir.join(SOCKET_NAME);
        let _ = fs::remove_file(&sock_path);
        let listener = match UnixListener::bind(&sock_path) {
            Ok(l) => l,
            Err(e) => {
                logging::warn(
                    "portal_bridge",
                    "failed to bind portal bridge socket",
                    json!({ "error": e.to_string() }),
                );
                RUNNING.store(false, Ordering::SeqCst);
                return;
            }
        };
        let _ = fs::set_permissions(&sock_path, Permissions::from_mode(0o600));
        if let Ok(mut slot) = SOCK_PATH.get_or_init(|| Mutex::new(None)).lock() {
            *slot = Some(sock_path.clone());
        }
        logging::info(
            "portal_bridge",
            "portal bridge started",
            json!({ "socket": sock_path.to_string_lossy() }),
        );

        let _ = std::thread::Builder::new()
            .name("pocket-portal-bridge".into())
            .spawn(move || {
                for conn in listener.incoming() {
                    if !RUNNING.load(Ordering::SeqCst) {
                        break;
                    }
                    match conn {
                        Ok(stream) => {
                            let _ = std::thread::Builder::new()
                                .name("pocket-portal-req".into())
                                .spawn(move || handle_connection(stream));
                        }
                        Err(_) => {
                            if !RUNNING.load(Ordering::SeqCst) {
                                break;
                            }
                            std::thread::sleep(Duration::from_millis(50));
                        }
                    }
                }
            });
    }

    pub fn shutdown() {
        if !RUNNING.swap(false, Ordering::SeqCst) {
            return;
        }
        // Kill active worker children BEFORE acquiring worker mutexes so an in-flight
        // `read_line` / `read_bin_packet` gets EOF immediately and cannot deadlock `on_quit()`.
        for (cell, pid_slot) in [
            (&CAPTURE_WORKER, &CAPTURE_WORKER_PID),
            (&INPUT_WORKER, &INPUT_WORKER_PID),
        ] {
            let pid = pid_slot.swap(0, Ordering::AcqRel);
            if pid > 1 {
                unsafe {
                    let _ = libc::kill(pid as libc::pid_t, libc::SIGKILL);
                }
            }
            if let Some(m) = cell.get() {
                for _ in 0..15 {
                    match m.try_lock() {
                        Ok(mut slot) => {
                            if let Some(w) = slot.worker.take() {
                                w.stop();
                            }
                            break;
                        }
                        Err(std::sync::TryLockError::WouldBlock) => {
                            std::thread::sleep(Duration::from_millis(10));
                        }
                        Err(std::sync::TryLockError::Poisoned(_)) => break,
                    }
                }
            }
        }
        if let Some(cell) = SOCK_PATH.get() {
            if let Ok(mut slot) = cell.try_lock() {
                if let Some(path) = slot.take() {
                    let wake_path = path.clone();
                    let _ = std::thread::Builder::new()
                        .name("pocket-portal-wake".into())
                        .spawn(move || {
                            let _ = UnixStream::connect(&wake_path);
                        });
                    let _ = fs::remove_file(path);
                }
            }
        }
    }
}

pub fn start(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    mac::start(app);
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

pub fn shutdown() {
    #[cfg(target_os = "macos")]
    mac::shutdown();
}

pub fn reap_idle_workers(force: bool) -> usize {
    #[cfg(target_os = "macos")]
    {
        mac::reap_idle_workers(force)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = force;
        0
    }
}

#[tauri::command]
pub async fn local_portal_capture_frame(
    window_id: String,
    max_width: Option<u32>,
    quality: Option<u32>,
    show_cursor: Option<bool>,
    fps: Option<u32>,
    since_seq: Option<String>,
) -> Result<tauri::ipc::Response, String> {
    #[cfg(target_os = "macos")]
    {
        let pkt = tauri::async_runtime::spawn_blocking(move || {
            mac::capture_local_binary_packet(
                &window_id,
                max_width.unwrap_or(1600),
                quality.unwrap_or(68),
                show_cursor.unwrap_or(true),
                fps.unwrap_or(30),
                since_seq.as_deref(),
            )
        })
        .await
        .map_err(|e| e.to_string())??;
        Ok(tauri::ipc::Response::new(pkt))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (window_id, max_width, quality, show_cursor, fps, since_seq);
        Err("local binary capture is only supported on macOS".into())
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::mac::{
        handle_request_line, is_allowed_subcommand, is_valid_window_target,
        pack_local_capture_packet,
    };
    use crate::local_term::base64_decode;
    use serde_json::Value;
    use std::fs::{self, Permissions};
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn subcommand_allowlist_blocks_arbitrary_binaries() {
        for ok in [
            "check",
            "list",
            "capture",
            "click",
            "scroll",
            "text",
            "key",
            "clipboard",
            "open_accessibility",
            "open_screen_recording",
        ] {
            assert!(is_allowed_subcommand(ok), "{ok} should be allowed");
        }
        for bad in ["", "rm", "/bin/sh", "eval", "../check", "CHECK", "serve"] {
            assert!(!is_allowed_subcommand(bad), "{bad} must be rejected");
        }
    }

    #[test]
    fn bridge_handles_check_and_rejects_disallowed_commands() {
        let bad: Value =
            serde_json::from_str(&handle_request_line(r#"{"args":["rm","-rf","/"]}"#, None))
                .unwrap();
        assert_eq!(bad["code"], -1);
        assert_eq!(bad["stderr"], "disallowed_command");

        let empty: Value =
            serde_json::from_str(&handle_request_line(r#"{"args":[]}"#, None)).unwrap();
        assert_eq!(empty["code"], -1);
        assert_eq!(empty["stderr"], "invalid_args");

        let chk: Value =
            serde_json::from_str(&handle_request_line(r#"{"args":["check"]}"#, None)).unwrap();
        assert_eq!(chk["code"], 0);
        let decoded = base64_decode(chk["stdoutBase64"].as_str().unwrap().as_bytes()).unwrap();
        let parsed: Value = serde_json::from_slice(&decoded).unwrap();
        assert!(parsed["screenCapture"].is_boolean());
        assert!(parsed["accessibility"].is_boolean());
        assert_eq!(parsed["bridgeVersion"], 3);
    }

    #[test]
    fn local_capture_packet_encodes_status_meta_and_payload() {
        assert!(is_valid_window_target("screen:0"));
        assert!(is_valid_window_target("12345"));
        assert!(!is_valid_window_target("../bad"));
        assert!(!is_valid_window_target(""));

        let frame_pkt = pack_local_capture_packet(0, b"JPEGDATA", "dims:800x600\nseq:7\n");
        assert_eq!(frame_pkt[0], 0);
        let meta_len = u32::from_be_bytes([frame_pkt[1], frame_pkt[2], frame_pkt[3], frame_pkt[4]]) as usize;
        assert_eq!(&frame_pkt[5..5 + meta_len], b"dims:800x600\nseq:7\n");
        assert_eq!(&frame_pkt[5 + meta_len..], b"JPEGDATA");

        let idle_pkt = pack_local_capture_packet(0, b"", "unchanged\nseq:7\n");
        assert_eq!(idle_pkt[0], 1);

        let denied_pkt = pack_local_capture_packet(2, b"", "screen_recording_denied\n");
        assert_eq!(denied_pkt[0], 2);
    }

    #[test]
    fn bridge_supports_persistent_serve_worker_and_fallback() {
        let dir = std::env::temp_dir().join(format!("hp-bridge-test-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let serve_script = dir.join("mock-serve-helper.sh");
        fs::write(
            &serve_script,
            "#!/bin/sh\nif [ \"$1\" = \"serve\" ]; then\n  while IFS= read -r line; do\n    echo '{\"code\":0,\"stdoutBase64\":\"W10=\",\"stderr\":\"warm\"}'\n  done\n  exit 0\nfi\necho '[]'\n",
        )
        .unwrap();
        fs::set_permissions(&serve_script, Permissions::from_mode(0o755)).unwrap();

        let r1: Value = serde_json::from_str(&handle_request_line(
            r#"{"args":["list"]}"#,
            Some(&serve_script),
        ))
        .unwrap();
        assert_eq!(r1["code"], 0);
        assert_eq!(r1["stderr"], "warm");

        let one_shot = dir.join("mock-oneshot-helper.sh");
        fs::write(
            &one_shot,
            "#!/bin/sh\nif [ \"$1\" = \"serve\" ]; then\n  exit 0\nfi\nprintf '[]'\n",
        )
        .unwrap();
        fs::set_permissions(&one_shot, Permissions::from_mode(0o755)).unwrap();

        let r2: Value = serde_json::from_str(&handle_request_line(
            r#"{"args":["list"]}"#,
            Some(&one_shot),
        ))
        .unwrap();
        assert_eq!(r2["code"], 0);
        let decoded = base64_decode(r2["stdoutBase64"].as_str().unwrap().as_bytes()).unwrap();
        assert_eq!(String::from_utf8_lossy(&decoded), "[]");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn macos_videotoolbox_hardware_encoder_emits_annex_b_idr_and_idle_silence() {
        use super::mac_vt::VtHardwareEncoder;
        use super::{
            PortalLocalCodec, PORTAL_NORMAL_MAX_QP, PORTAL_SHARPEN_MAX_QP,
        };

        let mut enc = match VtHardwareEncoder::new(PortalLocalCodec::H264, 320, 180, 120, 2_500_000)
        {
            Ok(e) => e,
            Err(_) => {
                // Headless CI VMs without Apple Media Engine fall back to PKF1 JPEG/PNG cleanly.
                return;
            }
        };

        // Frame 1: IDR keyframe with SPS + PPS + IDR start codes
        let idr = enc
            .encode_synthetic_nv12(0x40, 0x80, 0, true, true)
            .expect("VT IDR encode must succeed")
            .expect("IDR must emit payload");
        assert!(idr.is_keyframe);
        assert_eq!(idr.codec, PortalLocalCodec::H264);
        assert_eq!(idr.width, 320);
        assert_eq!(idr.height, 180);
        assert_eq!(idr.pts_us, 0);
        assert_eq!(idr.max_qp, PORTAL_NORMAL_MAX_QP);
        assert_eq!(idr.refinement_pass, 0);
        assert_eq!(enc.cadence().frames_emitted(), 1);
        assert!(idr.annex_b.starts_with(&[0, 0, 0, 1]));
        assert!(idr.annex_b.len() > 16);

        // Parse Annex-B NAL units and prove real VideoToolbox emitted SPS (7), PPS (8), and IDR (5).
        let mut nal_types = Vec::new();
        let bytes = &idr.annex_b;
        let mut i = 0usize;
        while i + 4 <= bytes.len() {
            let sc_len = if bytes[i] == 0 && bytes[i + 1] == 0 && bytes[i + 2] == 0 && bytes[i + 3] == 1 {
                4
            } else if bytes[i] == 0 && bytes[i + 1] == 0 && bytes[i + 2] == 1 {
                3
            } else {
                0
            };
            if sc_len > 0 && i + sc_len < bytes.len() {
                nal_types.push(bytes[i + sc_len] & 0x1f);
                i += sc_len;
            } else {
                i += 1;
            }
        }
        assert!(nal_types.contains(&7), "VideoToolbox H.264 IDR must contain SPS (NAL 7), got {nal_types:?}");
        assert!(nal_types.contains(&8), "VideoToolbox H.264 IDR must contain PPS (NAL 8), got {nal_types:?}");
        assert!(nal_types.contains(&5), "VideoToolbox H.264 IDR must contain IDR slice (NAL 5), got {nal_types:?}");

        // Static frames 2 & 3: Post-IDR 2-frame low-QP (<= 22) text sharpening passes
        let ref1 = enc
            .encode_synthetic_nv12(0x40, 0x80, 8_333, false, false)
            .expect("VT refine 1")
            .expect("Post-IDR refine #1 must emit");
        assert!(!ref1.is_keyframe);
        assert!(ref1.max_qp <= PORTAL_SHARPEN_MAX_QP);
        assert_eq!(ref1.refinement_pass, 1);

        let ref2 = enc
            .encode_synthetic_nv12(0x40, 0x80, 16_666, false, false)
            .expect("VT refine 2")
            .expect("Post-IDR refine #2 must emit");
        assert!(ref2.max_qp <= PORTAL_SHARPEN_MAX_QP);
        assert_eq!(ref2.refinement_pass, 2);

        // Static frame 4+: 0 B/s idle silence
        let silent = enc
            .encode_synthetic_nv12(0x40, 0x80, 25_000, false, false)
            .expect("VT idle check");
        assert!(silent.is_none(), "static screen after settle must emit 0 B/s");
        assert!(enc.cadence().is_idle_silent());
    }
}

#[cfg(test)]
mod lowlatency_cross_platform_tests {
    use super::{
        clamp_portal_fps, decode_bridge_binary_frame, encode_bridge_binary_frame,
        PortalEncodeDecision, PortalEncoderCadenceState, PortalLocalCodec, PORTAL_LOCAL_FLAG_KEYFRAME,
        PORTAL_LOCAL_FLAG_SRGB, PORTAL_MAX_FPS, PORTAL_MIN_FPS, PORTAL_NORMAL_MAX_QP,
        PORTAL_SHARPEN_MAX_QP,
    };

    #[test]
    fn fps_clamp_unlocks_120fps_while_preserving_lower_and_upper_bounds() {
        assert_eq!(PORTAL_MAX_FPS, 120);
        assert_eq!(clamp_portal_fps(0), PORTAL_MIN_FPS);
        assert_eq!(clamp_portal_fps(60), 60);
        assert_eq!(clamp_portal_fps(90), 90);
        assert_eq!(clamp_portal_fps(120), 120);
        assert_eq!(clamp_portal_fps(240), 120);
    }

    #[test]
    fn hpb2_binary_bridge_frame_roundtrips_without_base64() {
        let payload = vec![0x00, 0x00, 0x00, 0x01, 0x67, 0x64, 0x00, 0x2a, 0xde, 0xad, 0xbe, 0xef];
        let encoded = encode_bridge_binary_frame(
            0,
            PortalLocalCodec::H264,
            PORTAL_LOCAL_FLAG_KEYFRAME | PORTAL_LOCAL_FLAG_SRGB,
            1920,
            1080,
            42,
            123_456_789,
            "dims:1920x1080\ncodec:h264\nkeyframe:1\nseq:42\n",
            &payload,
        );
        assert_eq!(&encoded[..4], b"HPB2");
        let decoded = decode_bridge_binary_frame(&encoded).expect("HPB2 must decode");
        assert_eq!(decoded.code, 0);
        assert_eq!(decoded.codec, PortalLocalCodec::H264);
        assert_eq!(decoded.flags, PORTAL_LOCAL_FLAG_KEYFRAME | PORTAL_LOCAL_FLAG_SRGB);
        assert_eq!(decoded.width, 1920);
        assert_eq!(decoded.height, 1080);
        assert_eq!(decoded.seq, 42);
        assert_eq!(decoded.timestamp_us, 123_456_789);
        assert_eq!(decoded.payload, payload);
        assert!(decode_bridge_binary_frame(&encoded[..10]).is_none());
        assert!(decode_bridge_binary_frame(b"HPB1xxxxxxxx").is_none());
    }

    #[test]
    fn post_idr_and_post_motion_low_qp_sharpening_transitions_to_zero_bps_idle() {
        let mut cadence = PortalEncoderCadenceState::new();
        assert_eq!(
            cadence.decide_next(true, true),
            PortalEncodeDecision::Emit {
                force_keyframe: true,
                max_qp: PORTAL_NORMAL_MAX_QP,
                refinement_pass: 0,
            }
        );
        // Post-IDR 2-frame low-QP (<= 22) sharpening
        assert_eq!(
            cadence.decide_next(false, false),
            PortalEncodeDecision::Emit {
                force_keyframe: false,
                max_qp: PORTAL_SHARPEN_MAX_QP,
                refinement_pass: 1,
            }
        );
        assert_eq!(
            cadence.decide_next(false, false),
            PortalEncodeDecision::Emit {
                force_keyframe: false,
                max_qp: PORTAL_SHARPEN_MAX_QP,
                refinement_pass: 2,
            }
        );
        assert!(PORTAL_SHARPEN_MAX_QP <= 22);
        // Idle 0 B/s silence
        for _ in 0..10 {
            assert_eq!(cadence.decide_next(false, false), PortalEncodeDecision::SkipIdle);
        }
        assert!(cadence.is_idle_silent());
        assert_eq!(cadence.frames_emitted(), 3);
        assert_eq!(cadence.idle_frames_suppressed(), 10);

        // Motion resumes -> 1-frame Post-Motion sharpening -> back to 0 B/s silence
        assert_eq!(
            cadence.decide_next(true, false),
            PortalEncodeDecision::Emit {
                force_keyframe: false,
                max_qp: PORTAL_NORMAL_MAX_QP,
                refinement_pass: 0,
            }
        );
        assert_eq!(
            cadence.decide_next(false, false),
            PortalEncodeDecision::Emit {
                force_keyframe: false,
                max_qp: PORTAL_SHARPEN_MAX_QP,
                refinement_pass: 1,
            }
        );
        assert_eq!(cadence.decide_next(false, false), PortalEncodeDecision::SkipIdle);
        assert!(cadence.is_idle_silent());
    }
}
