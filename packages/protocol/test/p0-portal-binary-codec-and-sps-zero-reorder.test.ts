/**
 * Permanent P0 Regression & Property Suite (Wave 0 + Wave 1):
 * - Binary portal video frame (`PKV2`) & micro-batch (`PKB2`) round-trip + O(1) Relay header inspect / zero-copy streamId rewrite
 * - Pure bit-level H.264 SPS zero-reorder rewriter (`max_num_reorder_frames = 0`, sRGB VUI `transfer=13`, `log2_max_mv_length <= 15`, HRD zeroing) + 200-seed fuzz
 * - Pure bit-level HEVC VPS (32) / SPS (33) structural normalizer (tier-flip & dynamic HRD stability vs true resolution change)
 * - Deterministic weak-network discrete-event simulator (`PortalWeakNetSimulator`) & G2G latency / FPS jitter benchmark collector
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  BitstreamReader,
  BitstreamWriter,
  H264_MAX_SAFE_LOG2_MV_LENGTH,
  PORTAL_G1_BUDGETS,
  PORTAL_VIDEO_HEADER_BYTES,
  PortalLatencyBenchmarkCollector,
  PortalWeakNetSimulator,
  VUI_COLOUR_PRIMARIES_BT709,
  VUI_MATRIX_BT709,
  VUI_TRANSFER_SRGB,
  addEmulationPrevention,
  buildAvcCDescription,
  buildHvcCDescription,
  createPortalSimRng,
  decodeBinaryPortalBatch,
  decodePortalVideoFrame,
  encodeBinaryPortalBatch,
  encodeBinaryPortalStreamFrame,
  encodePortalVideoFrame,
  inspectBinaryPortalPacket,
  normalizeHevcStructuralParamSet,
  parseAnnexBToAvcc,
  parseAnnexBToHvcc,
  parseH264SpsSummary,
  rewriteBinaryPortalStreamId,
  rewriteH264SpsForZeroReorder,
  uint8ArraysEqual,
} from "../src/index.ts";

/** Builds a realistic H.264 SPS NALU with configurable profile, dimensions, reorder depth, MV limit, VUI & HRD. */
function buildSyntheticH264Sps(opts: {
  profileIdc?: number;
  levelIdc?: number;
  widthMbs?: number;
  heightMbs?: number;
  maxRefFrames?: number;
  pocType?: 0 | 1 | 2;
  includeVui?: boolean;
  origReorderFrames?: number;
  origMaxDecBuf?: number;
  origLog2MvH?: number;
  origLog2MvV?: number;
  includeHrd?: boolean;
  hrdBitrateMinus1?: number;
  hrdCpbSizeMinus1?: number;
  includeScalingMatrix?: boolean;
  cropRight?: number;
  cropBottom?: number;
}): Uint8Array {
  const profileIdc = opts.profileIdc ?? 100; // High profile
  const levelIdc = opts.levelIdc ?? 42;
  const widthMbs = opts.widthMbs ?? 120; // 1920
  const heightMbs = opts.heightMbs ?? 68; // 1088 -> crop bottom 4 => 1080
  const maxRefFrames = opts.maxRefFrames ?? 2;
  const pocType = opts.pocType ?? 0;

  const w = new BitstreamWriter();
  w.writeBits(profileIdc, 8);
  w.writeBits(0x00, 8); // constraints
  w.writeBits(levelIdc, 8);
  w.writeUE(0); // seq_parameter_set_id

  if (profileIdc === 100 || profileIdc === 110 || profileIdc === 122 || profileIdc === 244) {
    w.writeUE(1); // chroma_format_idc = 4:2:0
    w.writeUE(0); // bit_depth_luma_minus8
    w.writeUE(0); // bit_depth_chroma_minus8
    w.writeBit(0); // qpprime_y_zero_transform_bypass_flag
    if (opts.includeScalingMatrix) {
      w.writeBit(1);
      for (let i = 0; i < 8; i++) {
        w.writeBit(i === 0 ? 1 : 0);
        if (i === 0) {
          for (let j = 0; j < 16; j++) w.writeSE(j === 0 ? 8 : 0);
        }
      }
    } else {
      w.writeBit(0);
    }
  }

  w.writeUE(4); // log2_max_frame_num_minus4
  w.writeUE(pocType);
  if (pocType === 0) {
    w.writeUE(4);
  } else if (pocType === 1) {
    w.writeBit(0);
    w.writeSE(0);
    w.writeSE(0);
    w.writeUE(1);
    w.writeSE(2);
  }
  w.writeUE(maxRefFrames);
  w.writeBit(0); // gaps_in_frame_num_value_allowed_flag
  w.writeUE(widthMbs - 1);
  w.writeUE(heightMbs - 1);
  w.writeBit(1); // frame_mbs_only_flag
  w.writeBit(1); // direct_8x8_inference_flag

  const cropR = opts.cropRight ?? 0;
  const cropB = opts.cropBottom ?? 4;
  if (cropR > 0 || cropB > 0) {
    w.writeBit(1);
    w.writeUE(0);
    w.writeUE(cropR);
    w.writeUE(0);
    w.writeUE(cropB);
  } else {
    w.writeBit(0);
  }

  if (opts.includeVui) {
    w.writeBit(1); // vui_parameters_present_flag
    w.writeBit(0); // aspect_ratio_info_present_flag
    w.writeBit(0); // overscan_info_present_flag
    w.writeBit(1); // video_signal_type_present_flag
    w.writeBits(5, 3); // video_format
    w.writeBit(0); // video_full_range_flag
    w.writeBit(1); // colour_description_present_flag
    w.writeBits(1, 8); // BT.709 primaries
    w.writeBits(1, 8); // BT.709 transfer (NOT sRGB yet!)
    w.writeBits(1, 8); // BT.709 matrix
    w.writeBit(0); // chroma_loc_info_present_flag
    w.writeBit(0); // timing_info_present_flag
    if (opts.includeHrd) {
      w.writeBit(1); // nal_hrd_parameters_present_flag
      w.writeUE(0); // cpb_cnt_minus1
      w.writeBits(4, 4); // bit_rate_scale
      w.writeBits(3, 4); // cpb_size_scale
      w.writeUE(opts.hrdBitrateMinus1 ?? 5000);
      w.writeUE(opts.hrdCpbSizeMinus1 ?? 2500);
      w.writeBit(0); // cbr_flag
      w.writeBits(23, 5);
      w.writeBits(23, 5);
      w.writeBits(23, 5);
      w.writeBits(5, 5);
      w.writeBit(0); // vcl_hrd_parameters_present_flag
      w.writeBit(1); // low_delay_hrd_flag
    } else {
      w.writeBit(0);
      w.writeBit(0);
    }
    w.writeBit(0); // pic_struct_present_flag
    w.writeBit(1); // bitstream_restriction_flag
    w.writeBit(1); // motion_vectors_over_pic_boundaries
    w.writeUE(0);
    w.writeUE(0);
    w.writeUE(opts.origLog2MvH ?? 16);
    w.writeUE(opts.origLog2MvV ?? 16);
    w.writeUE(opts.origReorderFrames ?? 4);
    w.writeUE(opts.origMaxDecBuf ?? 16);
  } else {
    w.writeBit(0);
  }

  const rbsp = w.finishRbsp();
  const escaped = addEmulationPrevention(rbsp);
  const nal = new Uint8Array(1 + escaped.byteLength);
  nal[0] = 0x67; // NAL type 7 (SPS)
  nal.set(escaped, 1);
  return nal;
}

/** Builds a synthetic HEVC VPS (NAL 32) with configurable tier flag & timing/HRD info. */
function buildSyntheticHevcVps(opts: { generalTierFlag: 0 | 1; includeTiming: boolean; timeScale?: number }): Uint8Array {
  const w = new BitstreamWriter();
  w.writeBits(0, 4); // vps_id
  w.writeBits(3, 2); // base layer flags
  w.writeBits(0, 6); // max_layers_minus1
  w.writeBits(0, 3); // max_sub_layers_minus1
  w.writeBit(1); // temporal_id_nesting
  w.writeBits(0xffff, 16);
  // profile_tier_level (maxSubLayersMinus1 = 0)
  w.writeBits(0, 2); // profile_space
  w.writeBit(opts.generalTierFlag);
  w.writeBits(1, 5); // Main profile
  w.writeBits(0x60000000, 32);
  w.writeBits(0b1000, 4);
  w.writeBits(0, 32);
  w.writeBits(0, 12);
  w.writeBits(120, 8); // Level 4.0
  w.writeBit(1); // sub_layer_ordering
  w.writeUE(1);
  w.writeUE(0);
  w.writeUE(0);
  w.writeBits(0, 6); // max_layer_id
  w.writeUE(0); // num_layer_sets_minus1
  if (opts.includeTiming) {
    w.writeBit(1);
    w.writeBits(1, 32);
    w.writeBits(opts.timeScale ?? 60, 32);
    w.writeBit(0);
    w.writeUE(0);
  } else {
    w.writeBit(0);
  }
  w.writeBit(0); // extension_flag
  const escaped = addEmulationPrevention(w.finishRbsp());
  const nal = new Uint8Array(2 + escaped.byteLength);
  nal[0] = (32 << 1) & 0x7e;
  nal[1] = 0x01;
  nal.set(escaped, 2);
  return nal;
}

/** Builds a synthetic HEVC SPS (NAL 33) with configurable tier flag, resolution, and VUI HRD bitrate. */
function buildSyntheticHevcSps(opts: {
  generalTierFlag: 0 | 1;
  width: number;
  height: number;
  hrdBitrateMinus1?: number;
}): Uint8Array {
  const w = new BitstreamWriter();
  w.writeBits(0, 4); // vps_id
  w.writeBits(0, 3); // max_sub_layers_minus1
  w.writeBit(1); // temporal_id_nesting
  // profile_tier_level
  w.writeBits(0, 2);
  w.writeBit(opts.generalTierFlag);
  w.writeBits(1, 5);
  w.writeBits(0x60000000, 32);
  w.writeBits(0b1000, 4);
  w.writeBits(0, 32);
  w.writeBits(0, 12);
  w.writeBits(120, 8);
  w.writeUE(0); // sps_id
  w.writeUE(1); // chroma 4:2:0
  w.writeUE(opts.width);
  w.writeUE(opts.height);
  w.writeBit(0); // conformance_window_flag
  w.writeUE(0); // bit_depth_luma_minus8
  w.writeUE(0); // bit_depth_chroma_minus8
  w.writeUE(4); // log2_max_pic_order_cnt_lsb_minus4
  w.writeBit(1); // sub_layer_ordering
  w.writeUE(1);
  w.writeUE(0);
  w.writeUE(0);
  w.writeUE(0); // log2_min_luma_cb
  w.writeUE(3); // diff_max_min_cb
  w.writeUE(0); // log2_min_tb
  w.writeUE(3); // diff_max_min_tb
  w.writeUE(0); // max_transform_hierarchy_inter
  w.writeUE(0); // max_transform_hierarchy_intra
  w.writeBit(0); // scaling_list_enabled
  w.writeBit(1); // amp
  w.writeBit(1); // sao
  w.writeBit(0); // pcm
  w.writeUE(0); // num_short_term_rps
  w.writeBit(0); // long_term_ref_pics
  w.writeBit(1); // temporal_mvp
  w.writeBit(1); // strong_intra_smoothing
  w.writeBit(1); // vui_parameters_present_flag
  w.writeBit(0); // aspect_ratio
  w.writeBit(0); // overscan
  w.writeBit(1); // video_signal_type
  w.writeBits(5, 3);
  w.writeBit(0);
  w.writeBit(1); // colour_description
  w.writeBits(VUI_COLOUR_PRIMARIES_BT709, 8);
  w.writeBits(VUI_TRANSFER_SRGB, 8);
  w.writeBits(VUI_MATRIX_BT709, 8);
  w.writeBit(0); // chroma_loc
  w.writeBit(0); // neutral_chroma
  w.writeBit(0); // field_seq
  w.writeBit(0); // frame_field_info
  w.writeBit(0); // default_display_window
  if (opts.hrdBitrateMinus1 !== undefined) {
    w.writeBit(1); // vui_timing_info_present_flag
    w.writeBits(1, 32);
    w.writeBits(120, 32);
    w.writeBit(0); // poc_proportional
    w.writeBit(1); // vui_hrd_parameters_present_flag
    w.writeBit(1); // nal_hrd_parameters_present_flag
    w.writeBit(0); // vcl_hrd_parameters_present_flag
    w.writeBit(0); // sub_pic_hrd_params_present_flag
    w.writeBits(4, 4); // bit_rate_scale
    w.writeBits(3, 4); // cpb_size_scale
    w.writeBits(23, 5);
    w.writeBits(23, 5);
    w.writeBits(23, 5);
    // sub-layer 0
    w.writeBit(0); // fixed_pic_rate_general
    w.writeBit(0); // fixed_pic_rate_within_cvs
    w.writeBit(1); // low_delay_hrd_flag
    w.writeUE(opts.hrdBitrateMinus1);
    w.writeUE(2048);
    w.writeBit(0); // cbr_flag
  } else {
    w.writeBit(0);
  }
  w.writeBit(1); // bitstream_restriction_flag
  w.writeBit(1);
  w.writeBit(1);
  w.writeBit(1);
  w.writeUE(0);
  w.writeUE(0);
  w.writeUE(0);
  w.writeUE(15);
  w.writeUE(15);
  w.writeBit(0); // sps_extension_present_flag

  const escaped = addEmulationPrevention(w.finishRbsp());
  const nal = new Uint8Array(2 + escaped.byteLength);
  nal[0] = (33 << 1) & 0x7e;
  nal[1] = 0x01;
  nal.set(escaped, 2);
  return nal;
}

describe("P0 Wave 0+1: Binary Portal Video Codec (`PKV2`/`PKB2`), SPS Zero-Reorder, HEVC Normalization & Weak-Net Simulator", () => {
  test("PKV2 binary frame and PKB2 micro-batch round-trip cleanly with O(1) header inspect and zero-copy streamId rewrite", () => {
    const payload = Uint8Array.from([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x2a, 0, 0, 0, 1, 0x65, 0x88, 0x99]);
    const tsUs = 1_760_000_000_123_456;
    const pkt = encodePortalVideoFrame({
      streamId: "vs42:portal-1",
      portalId: "win-1001",
      codec: "h264",
      keyframe: true,
      lengthPrefixed: false,
      srgb: true,
      refinement: true,
      qpHint: 22,
      seq: 9001,
      width: 2560,
      height: 1440,
      logicalWidth: 1280,
      logicalHeight: 720,
      timestampUs: tsUs,
      payload,
    });
    assert.equal(pkt.byteLength, PORTAL_VIDEO_HEADER_BYTES + "vs42:portal-1".length + "win-1001".length + payload.byteLength);

    const decoded = decodePortalVideoFrame(pkt);
    assert.ok(decoded);
    assert.equal(decoded.streamId, "vs42:portal-1");
    assert.equal(decoded.portalId, "win-1001");
    assert.equal(decoded.codec, "h264");
    assert.equal(decoded.keyframe, true);
    assert.equal(decoded.lengthPrefixed, false);
    assert.equal(decoded.srgb, true);
    assert.equal(decoded.refinement, true);
    assert.equal(decoded.qpHint, 22);
    assert.equal(decoded.seq, 9001);
    assert.equal(decoded.width, 2560);
    assert.equal(decoded.height, 1440);
    assert.equal(decoded.logicalWidth, 1280);
    assert.equal(decoded.logicalHeight, 720);
    assert.equal(decoded.timestampUs, tsUs);
    assert.deepEqual(decoded.payload, payload);

    // O(1) Relay header inspection & zero-copy identity rewrite
    const summary = inspectBinaryPortalPacket(pkt);
    assert.deepEqual(summary, {
      magic: "PKV2",
      streamId: "vs42:portal-1",
      codec: "h264",
      keyframe: true,
      seq: 9001,
      payloadBytes: payload.byteLength,
    });
    assert.equal(rewriteBinaryPortalStreamId(pkt, "vs42:portal-1"), pkt, "same streamId must be zero-copy");

    const rewritten = rewriteBinaryPortalStreamId(pkt, "caller-portal-1");
    assert.ok(rewritten);
    const decodedRewritten = decodePortalVideoFrame(rewritten);
    assert.ok(decodedRewritten);
    assert.equal(decodedRewritten.streamId, "caller-portal-1");
    assert.equal(decodedRewritten.portalId, "win-1001");
    assert.deepEqual(decodedRewritten.payload, payload);

    // Legacy PKF1 compatibility in inspect & rewrite
    const legacyPkt = encodeBinaryPortalStreamFrame(
      "vs1:legacy",
      { portalId: "p-legacy", seq: 7, mime: "image/jpeg", width: 800, height: 600, at: 1000 },
      Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]),
    );
    const legacySummary = inspectBinaryPortalPacket(legacyPkt);
    assert.deepEqual(legacySummary, {
      magic: "PKF1",
      streamId: "vs1:legacy",
      codec: "jpeg",
      keyframe: true,
      seq: 7,
      payloadBytes: 4,
    });
    const legacyRewritten = rewriteBinaryPortalStreamId(legacyPkt, "caller-legacy");
    assert.ok(legacyRewritten);
    assert.equal(inspectBinaryPortalPacket(legacyRewritten)?.streamId, "caller-legacy");

    // PKB2 micro-batch round-trip
    const batch = encodeBinaryPortalBatch([pkt, rewritten, legacyPkt]);
    const unpacked = decodeBinaryPortalBatch(batch);
    assert.ok(unpacked);
    assert.equal(unpacked.length, 3);
    assert.deepEqual(unpacked[0], pkt);
    assert.deepEqual(unpacked[1], rewritten);
    assert.deepEqual(unpacked[2], legacyPkt);

    // Corrupt / truncated rejection
    assert.equal(decodePortalVideoFrame(pkt.subarray(0, 12)), null);
    assert.equal(decodeBinaryPortalBatch(batch.subarray(0, batch.byteLength - 3)), null);
  });

  test("H.264 SPS bit-level rewriter enforces max_num_reorder_frames=0, sRGB VUI, safe MV length, HRD fingerprint equality, and survives 200-seed fuzz", () => {
    // 1. SPS with VUI + bad reorder (4) + unsafe MV (16) + BT.709 transfer (1) + High profile scaling matrix
    const orig = buildSyntheticH264Sps({
      profileIdc: 100,
      widthMbs: 120,
      heightMbs: 68,
      cropBottom: 4,
      maxRefFrames: 2,
      includeVui: true,
      origReorderFrames: 4,
      origMaxDecBuf: 16,
      origLog2MvH: 16,
      origLog2MvV: 16,
      includeHrd: true,
      hrdBitrateMinus1: 8_000,
      includeScalingMatrix: true,
    });
    const before = parseH264SpsSummary(orig);
    assert.ok(before);
    assert.equal(before.maxNumReorderFrames, 4);
    assert.equal(before.vuiTransferCharacteristics, 1);
    assert.equal(before.log2MaxMvLengthH, 16);
    assert.equal(before.width, 1920);
    assert.equal(before.height, 1080);

    const rewritten = rewriteH264SpsForZeroReorder(orig, { forceSrgbVui: true });
    const after = parseH264SpsSummary(rewritten);
    assert.ok(after);
    assert.equal(after.width, 1920);
    assert.equal(after.height, 1080);
    assert.equal(after.vuiPresent, true);
    assert.equal(after.bitstreamRestrictionPresent, true);
    assert.equal(after.maxNumReorderFrames, 0, "must force max_num_reorder_frames = 0");
    assert.equal(after.maxDecFrameBuffering, 2, "must bound DPB to max(1, max_num_ref_frames)");
    assert.equal(after.vuiTransferCharacteristics, VUI_TRANSFER_SRGB);
    assert.ok((after.log2MaxMvLengthH ?? 99) <= H264_MAX_SAFE_LOG2_MV_LENGTH);
    assert.ok((after.log2MaxMvLengthV ?? 99) <= H264_MAX_SAFE_LOG2_MV_LENGTH);

    // Idempotency
    const twice = rewriteH264SpsForZeroReorder(rewritten, { forceSrgbVui: true });
    assert.equal(uint8ArraysEqual(rewritten, twice), true, "SPS rewrite must be idempotent");

    // HRD bitrate zeroing produces identical structural fingerprint across ABR bitrate updates
    const abrBitrateChanged = buildSyntheticH264Sps({
      profileIdc: 100,
      widthMbs: 120,
      heightMbs: 68,
      cropBottom: 4,
      maxRefFrames: 2,
      includeVui: true,
      origReorderFrames: 2,
      includeHrd: true,
      hrdBitrateMinus1: 42_000,
      hrdCpbSizeMinus1: 19_000,
      includeScalingMatrix: true,
    });
    const fpA = rewriteH264SpsForZeroReorder(orig, { forceSrgbVui: true, zeroHrdBitrates: true });
    const fpB = rewriteH264SpsForZeroReorder(abrBitrateChanged, { forceSrgbVui: true, zeroHrdBitrates: true });
    assert.equal(uint8ArraysEqual(fpA, fpB), true, "HRD bitrate updates must not alter structural SPS fingerprint");

    // Annex-B -> AVCC + avcC builder integration
    const pps = Uint8Array.from([0x68, 0xce, 0x3c, 0x80]);
    const idr = Uint8Array.from([0x65, 0x88, 0x84, 0x21, 0xa0]);
    const annexB = new Uint8Array(4 + orig.length + 4 + pps.length + 4 + idr.length);
    annexB.set([0, 0, 0, 1], 0);
    annexB.set(orig, 4);
    annexB.set([0, 0, 0, 1], 4 + orig.length);
    annexB.set(pps, 8 + orig.length);
    annexB.set([0, 0, 0, 1], 8 + orig.length + pps.length);
    annexB.set(idr, 12 + orig.length + pps.length);

    const parsedAu = parseAnnexBToAvcc(annexB, { forceSrgbVui: true });
    assert.equal(parsedAu.isKeyframe, true);
    assert.ok(parsedAu.sps && parsedAu.pps);
    assert.equal(parseH264SpsSummary(parsedAu.sps)?.maxNumReorderFrames, 0);
    const avcc = buildAvcCDescription(parsedAu.sps, parsedAu.pps);
    assert.equal(avcc[0], 1);
    assert.equal(avcc[4], 0xff);

    // 200-seed randomized valid + malformed SPS fuzz test
    const rng = createPortalSimRng(0x504b5632);
    const profiles = [66, 77, 100, 122];
    for (let i = 0; i < 150; i++) {
      const sps = buildSyntheticH264Sps({
        profileIdc: profiles[Math.floor(rng() * profiles.length)]!,
        widthMbs: 16 + Math.floor(rng() * 200),
        heightMbs: 12 + Math.floor(rng() * 120),
        maxRefFrames: 1 + Math.floor(rng() * 4),
        pocType: (Math.floor(rng() * 3) as 0 | 1 | 2),
        includeVui: rng() > 0.35,
        origReorderFrames: Math.floor(rng() * 8),
        origLog2MvH: 10 + Math.floor(rng() * 8),
        origLog2MvV: 10 + Math.floor(rng() * 8),
        includeHrd: rng() > 0.5,
        includeScalingMatrix: rng() > 0.7,
        cropRight: Math.floor(rng() * 4),
        cropBottom: Math.floor(rng() * 4),
      });
      const out = rewriteH264SpsForZeroReorder(sps, { forceSrgbVui: true });
      const sum = parseH264SpsSummary(out);
      assert.ok(sum, `seed iteration ${i} produced unparseable SPS`);
      assert.equal(sum.maxNumReorderFrames, 0);
      assert.equal(sum.vuiTransferCharacteristics, VUI_TRANSFER_SRGB);
      assert.ok((sum.log2MaxMvLengthH ?? 99) <= H264_MAX_SAFE_LOG2_MV_LENGTH);
      assert.ok((sum.log2MaxMvLengthV ?? 99) <= H264_MAX_SAFE_LOG2_MV_LENGTH);
    }
    for (let i = 0; i < 50; i++) {
      const garbageLen = 1 + Math.floor(rng() * 48);
      const garbage = new Uint8Array(garbageLen);
      garbage[0] = 0x67;
      for (let j = 1; j < garbageLen; j++) garbage[j] = Math.floor(rng() * 256);
      assert.doesNotThrow(() => rewriteH264SpsForZeroReorder(garbage, { forceSrgbVui: true }));
    }
  });

  test("HEVC VPS/SPS structural normalizer eliminates dynamic tier/HRD churn while preserving real resolution changes", () => {
    const vpsMain = buildSyntheticHevcVps({ generalTierFlag: 0, includeTiming: true, timeScale: 60 });
    const vpsHigh = buildSyntheticHevcVps({ generalTierFlag: 1, includeTiming: true, timeScale: 120 });
    assert.equal(uint8ArraysEqual(vpsMain, vpsHigh), false);
    assert.equal(
      uint8ArraysEqual(
        normalizeHevcStructuralParamSet(32, vpsMain),
        normalizeHevcStructuralParamSet(32, vpsHigh),
      ),
      true,
      "HEVC VPS tier/timing churn must normalize to byte-identical structure",
    );

    const sps1080Tier0 = buildSyntheticHevcSps({ generalTierFlag: 0, width: 1920, height: 1080, hrdBitrateMinus1: 4000 });
    const sps1080Tier1 = buildSyntheticHevcSps({ generalTierFlag: 1, width: 1920, height: 1080, hrdBitrateMinus1: 28000 });
    const sps720 = buildSyntheticHevcSps({ generalTierFlag: 0, width: 1280, height: 720, hrdBitrateMinus1: 4000 });

    const normA = normalizeHevcStructuralParamSet(33, sps1080Tier0);
    const normB = normalizeHevcStructuralParamSet(33, sps1080Tier1);
    const norm720 = normalizeHevcStructuralParamSet(33, sps720);

    assert.equal(uint8ArraysEqual(normA, normB), true, "dynamic tier + HRD update must not trigger HEVC decoder rebuild");
    assert.equal(uint8ArraysEqual(normA, norm720), false, "real resolution change MUST produce distinct structural SPS");

    // Annex-B -> HVCC + hvcC builder check
    const pps = Uint8Array.from([(34 << 1) & 0x7e, 0x01, 0xc1, 0x72, 0xb4, 0x62]);
    const irap = Uint8Array.from([(19 << 1) & 0x7e, 0x01, 0xaf, 0x08, 0x10]);
    const annexB = new Uint8Array(4 + vpsMain.length + 4 + sps1080Tier0.length + 4 + pps.length + 4 + irap.length);
    let off = 0;
    for (const n of [vpsMain, sps1080Tier0, pps, irap]) {
      annexB.set([0, 0, 0, 1], off);
      off += 4;
      annexB.set(n, off);
      off += n.length;
    }
    const parsed = parseAnnexBToHvcc(annexB);
    assert.equal(parsed.isKeyframe, true);
    assert.ok(parsed.vps && parsed.sps && parsed.pps);
    const hvcc = buildHvcCDescription(parsed.vps, parsed.sps, parsed.pps);
    assert.equal(hvcc[0], 1);
    assert.equal(hvcc[22], 3);
  });

  test("PortalWeakNetSimulator is 100% seed-deterministic across loss, jitter, reorder, step bandwidth & blackhole windows", () => {
    const profile = {
      seed: 0x034608,
      baseOneWayDelayMs: 18,
      jitterMs: 6,
      lossRate: 0.05,
      burstLossStartProb: 0.02,
      burstLossStayProb: 0.5,
      reorderRate: 0.1,
      reorderExtraDelayMs: 14,
      bandwidthBps: 20_000_000,
      maxQueueBytes: 48 * 1024,
      blackholeWindows: [{ startMs: 400, endMs: 550 }],
    };

    const runOnce = () => {
      const sim = new PortalWeakNetSimulator<number>(profile);
      const trace: Array<{ id: number; at: number }> = [];
      let blackholeDrops = 0;
      for (let i = 0; i < 120; i++) {
        const nowMs = i * 8;
        if (nowMs === 640) sim.setBandwidthBps(1_000_000, nowMs);
        if (nowMs === 800) sim.setBandwidthBps(20_000_000, nowMs);
        const res = sim.enqueue(i, nowMs, 8_000);
        if (nowMs >= 400 && nowMs < 550) {
          assert.equal(res.accepted, false, "every packet inside blackhole window must drop");
          assert.equal(res.dropReason, "blackhole");
          blackholeDrops += 1;
        }
        for (const pkt of sim.drainReady(nowMs)) {
          trace.push({ id: pkt.payload, at: Math.round(pkt.deliverAtMs * 100) });
        }
      }
      for (const pkt of sim.drainReady(10_000)) {
        trace.push({ id: pkt.payload, at: Math.round(pkt.deliverAtMs * 100) });
      }
      return { trace, stats: sim.stats(), blackholeDrops };
    };

    const r1 = runOnce();
    const r2 = runOnce();
    assert.deepEqual(r1, r2, "same seed must yield 100% identical weak-network trace");
    assert.ok(r1.blackholeDrops > 10);
    assert.ok(r1.stats.droppedBlackhole === r1.blackholeDrops);
    assert.ok(r1.stats.droppedQueue > 0, "1 Mbps step down with 8KB@125Hz must trigger tail-drop queue");
    assert.ok(r1.stats.reorderedPackets > 0, "10% reorder profile must produce reordered packets");

    // Benchmark collector summary verification
    const bench = new PortalLatencyBenchmarkCollector();
    for (let i = 0; i < 150; i++) {
      const capUs = i * 8_333; // 120 Hz
      bench.record({
        seq: i + 1,
        captureUs: capUs,
        decodeStartUs: capUs + 4_500,
        decodeDoneUs: capUs + 6_200,
        presentUs: capUs + 8_000 + (i % 4) * 500,
        byteLength: 4_096,
      });
    }
    const report = bench.summarize(30);
    assert.equal(report.steadyFrames, 120);
    assert.ok(report.g2gMs.p50 <= PORTAL_G1_BUDGETS.lan.p50Ms);
    assert.ok(report.g2gMs.p95 <= PORTAL_G1_BUDGETS.lan.p95Ms);
    assert.ok(report.g2gMs.p99 <= PORTAL_G1_BUDGETS.lan.p99Ms);
    assert.ok(report.effectiveFps >= PORTAL_G1_BUDGETS.cadence120Hz.minFps);
    assert.ok(report.marginalDecodeMs.p95 <= PORTAL_G1_BUDGETS.cadence120Hz.marginalDecodeP95Ms);
  });

  test("QA P1-1: BitstreamReader.readUE throws on EOF and 12-byte malicious H.264 SPS / HEVC VPS+SPS reject in < 2ms with zero OOM", () => {
    // 1. BitstreamReader.readUE MUST strictly throw RangeError on EOF / runaway zero prefix (never silently return 0)
    assert.throws(() => new BitstreamReader(new Uint8Array(0)).readUE(), RangeError);
    assert.throws(() => new BitstreamReader(new Uint8Array([0x00])).readUE(), RangeError);
    assert.throws(() => new BitstreamReader(new Uint8Array([0x00, 0x00, 0x00, 0x00, 0x01])).readUE(), RangeError);

    // 2. Malicious 12-byte H.264 SPS with poc_type = 1 + massive num_ref_frames_in_pic_order_cnt_cycle (0x7fffffff)
    const malH264PocW = new BitstreamWriter();
    malH264PocW.writeBits(66, 8); // Baseline
    malH264PocW.writeBits(0, 8);
    malH264PocW.writeBits(40, 8);
    malH264PocW.writeUE(0); // sps_id
    malH264PocW.writeUE(0); // log2_max_frame_num_minus4
    malH264PocW.writeUE(1); // pic_order_cnt_type = 1
    malH264PocW.writeBit(0); // delta_pic_order_always_zero_flag
    malH264PocW.writeSE(0); // offset_for_non_ref_pic
    malH264PocW.writeSE(0); // offset_for_top_to_bottom_field
    malH264PocW.writeUE(0x7fffffff); // malicious 2^31 - 1 loop count!
    const malH264PocEsc = addEmulationPrevention(malH264PocW.finishRbsp());
    const malH264Poc = new Uint8Array(1 + malH264PocEsc.length);
    malH264Poc[0] = 0x67;
    malH264Poc.set(malH264PocEsc, 1);

    // 3. Malicious 12-byte H.264 SPS raw fuzz payload with all-zero tail after poc_type=1
    const malH264Raw12 = Uint8Array.from([0x67, 0x42, 0x00, 0x1e, 0xda, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);

    // 4. Malicious H.264 SPS with huge VUI HRD cpb_cnt_minus1
    const malH264HrdW = new BitstreamWriter();
    malH264HrdW.writeBits(66, 8);
    malH264HrdW.writeBits(0, 8);
    malH264HrdW.writeBits(40, 8);
    malH264HrdW.writeUE(0);
    malH264HrdW.writeUE(0);
    malH264HrdW.writeUE(2); // poc_type = 2
    malH264HrdW.writeUE(1); // max_num_ref_frames
    malH264HrdW.writeBit(0);
    malH264HrdW.writeUE(15);
    malH264HrdW.writeUE(15);
    malH264HrdW.writeBit(1);
    malH264HrdW.writeBit(1);
    malH264HrdW.writeBit(0);
    malH264HrdW.writeBit(1); // vui_present
    malH264HrdW.writeBit(0); // aspect
    malH264HrdW.writeBit(0); // overscan
    malH264HrdW.writeBit(0); // video_signal
    malH264HrdW.writeBit(0); // chroma
    malH264HrdW.writeBit(0); // timing
    malH264HrdW.writeBit(1); // nal_hrd_present
    malH264HrdW.writeUE(0x7fffffff); // malicious cpb_cnt_minus1!
    const malH264HrdEsc = addEmulationPrevention(malH264HrdW.finishRbsp());
    const malH264Hrd = new Uint8Array(1 + malH264HrdEsc.length);
    malH264Hrd[0] = 0x67;
    malH264Hrd.set(malH264HrdEsc, 1);

    // 5. Malicious compact HEVC VPS with huge vps_num_layer_sets_minus1
    const malHevcVpsW = new BitstreamWriter();
    malHevcVpsW.writeBits(0, 4);
    malHevcVpsW.writeBits(3, 2);
    malHevcVpsW.writeBits(0, 6);
    malHevcVpsW.writeBits(0, 3);
    malHevcVpsW.writeBit(1);
    malHevcVpsW.writeBits(0xffff, 16);
    for (let i = 0; i < 12; i++) malHevcVpsW.writeBits(0, 8); // PTL 12B
    malHevcVpsW.writeBit(0); // sub_layer_ordering
    malHevcVpsW.writeUE(1);
    malHevcVpsW.writeUE(0);
    malHevcVpsW.writeUE(0);
    malHevcVpsW.writeBits(0, 6); // max_layer_id
    malHevcVpsW.writeUE(0x7fffffff); // malicious vps_num_layer_sets_minus1!
    const malHevcVpsEsc = addEmulationPrevention(malHevcVpsW.finishRbsp());
    const malHevcVps = new Uint8Array(2 + malHevcVpsEsc.length);
    malHevcVps[0] = (32 << 1) & 0x7e;
    malHevcVps[1] = 0x01;
    malHevcVps.set(malHevcVpsEsc, 2);

    // 6. Malicious compact HEVC SPS with huge num_short_term_ref_pic_sets
    const malHevcSpsW = new BitstreamWriter();
    malHevcSpsW.writeBits(0, 4);
    malHevcSpsW.writeBits(0, 3);
    malHevcSpsW.writeBit(1);
    for (let i = 0; i < 12; i++) malHevcSpsW.writeBits(0, 8); // PTL 12B
    malHevcSpsW.writeUE(0); // sps_id
    malHevcSpsW.writeUE(1); // chroma
    malHevcSpsW.writeUE(640);
    malHevcSpsW.writeUE(360);
    malHevcSpsW.writeBit(0); // conformance
    malHevcSpsW.writeUE(0);
    malHevcSpsW.writeUE(0);
    malHevcSpsW.writeUE(4); // log2_max_poc_lsb_minus4
    malHevcSpsW.writeBit(0);
    malHevcSpsW.writeUE(1);
    malHevcSpsW.writeUE(0);
    malHevcSpsW.writeUE(0);
    malHevcSpsW.writeUE(0);
    malHevcSpsW.writeUE(0);
    malHevcSpsW.writeUE(0);
    malHevcSpsW.writeUE(0);
    malHevcSpsW.writeUE(0);
    malHevcSpsW.writeUE(0);
    malHevcSpsW.writeBit(0); // scaling_list
    malHevcSpsW.writeBit(0); // amp
    malHevcSpsW.writeBit(0); // sao
    malHevcSpsW.writeBit(0); // pcm
    malHevcSpsW.writeUE(0x7fffffff); // malicious num_short_term_ref_pic_sets!
    const malHevcSpsEsc = addEmulationPrevention(malHevcSpsW.finishRbsp());
    const malHevcSps = new Uint8Array(2 + malHevcSpsEsc.length);
    malHevcSps[0] = (33 << 1) & 0x7e;
    malHevcSps[1] = 0x01;
    malHevcSps.set(malHevcSpsEsc, 2);

    const t0 = performance.now();
    const outH264Poc = rewriteH264SpsForZeroReorder(malH264Poc, { forceSrgbVui: true });
    const outH264Raw = rewriteH264SpsForZeroReorder(malH264Raw12, { forceSrgbVui: true });
    const outH264Hrd = rewriteH264SpsForZeroReorder(malH264Hrd, { forceSrgbVui: true });
    const sumMal = parseH264SpsSummary(malH264Poc);
    const outHevcVps = normalizeHevcStructuralParamSet(32, malHevcVps);
    const outHevcSps = normalizeHevcStructuralParamSet(33, malHevcSps);
    const elapsedMs = performance.now() - t0;

    assert.ok(elapsedMs < 2.0, `malicious SPS/VPS rejection took ${elapsedMs.toFixed(3)}ms (must be < 2ms)`);
    assert.deepEqual(outH264Poc, malH264Poc, "malicious H.264 poc_type=1 SPS must safely return original bytes");
    assert.deepEqual(outH264Raw, malH264Raw12, "truncated 12-byte H.264 SPS must safely return original bytes");
    assert.deepEqual(outH264Hrd, malH264Hrd, "malicious H.264 HRD SPS must safely return original bytes");
    assert.equal(sumMal, null, "parseH264SpsSummary must reject out-of-range SPS");
    assert.deepEqual(outHevcVps, malHevcVps, "malicious HEVC VPS must safely return original bytes");
    assert.deepEqual(outHevcSps, malHevcSps, "malicious HEVC SPS must safely return original bytes");
  });
});
