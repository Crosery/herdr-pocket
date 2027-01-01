#!/bin/sh
# Transcode a 1080p60 studio master MP4 into crisp fMP4 HLS ABR streams (720p30 + 1080p60)
# and export a razor-sharp 1920x1080 WebP poster for apps/site/public/video/.
#
# Usage:
#   transcode-d5-hls.sh <source-master.mp4> <poster-source.png> [output-video-dir]
set -eu

if [ "$#" -lt 2 ]; then
  echo "Usage: $0 <source-master.mp4> <poster-source.png> [output-video-dir]" >&2
  exit 2
fi

SRC_MP4="$1"
POSTER_PNG="$2"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
VIDEO_DIR="${3:-$(cd "$SCRIPT_DIR/../../public/video" && pwd)}"
HLS_DIR="$VIDEO_DIR/hls"
POSTER_WEBP="$VIDEO_DIR/intro-poster.webp"

test -f "$SRC_MP4" || { echo "Missing source MP4: $SRC_MP4" >&2; exit 1; }
test -f "$POSTER_PNG" || { echo "Missing poster PNG: $POSTER_PNG" >&2; exit 1; }

# Delete any stale leftover .m4s / init / playlist files from previous renders.
rm -rf "$HLS_DIR"
mkdir -p "$HLS_DIR"

# Crisp ABR ladder:
#   720p30: fast start, Lanczos downscale, CRF 22, maxrate 2200k
#   1080p60: native 60fps studio crispness, CRF 20, maxrate 4800k
#   Keyframes forced every 4s for seamless ABR switching & exact VOD segment boundaries.
ffmpeg -nostdin -v error -y -i "$SRC_MP4" -i "${AUDIO_WAV:-$SCRIPT_DIR/../audio/quiet-handoff.flac}" \
  -filter_complex "[0:v]split=2[hd][x];[x]scale=1280:720:flags=lanczos+accurate_rnd+full_chroma_int,fps=30[sd]" \
  -map "[sd]" -map 1:a:0 -map "[hd]" -map 1:a:0 \
  -c:v libx264 -preset slow -profile:v high -pix_fmt yuv420p \
  -colorspace bt709 -color_trc bt709 -color_primaries bt709 \
  -crf:v:0 22 -maxrate:v:0 2200k -bufsize:v:0 4400k \
  -crf:v:1 20 -maxrate:v:1 4800k -bufsize:v:1 9600k \
  -c:a aac -b:a 160k -ar 48000 -ac 2 \
  -force_key_frames "expr:gte(t,n_forced*4)" -sc_threshold 0 \
  -f hls -hls_time 4 -hls_playlist_type vod -hls_segment_type fmp4 -hls_flags independent_segments \
  -hls_segment_filename "$HLS_DIR/%v/%03d.m4s" -hls_fmp4_init_filename init.mp4 \
  -master_pl_name master.m3u8 -var_stream_map "v:0,a:0,name:720p v:1,a:1,name:1080p" \
  "$HLS_DIR/%v/index.m3u8"

# Export razor-sharp 1920x1080 WebP poster from the best opener keynote frame.
if command -v cwebp >/dev/null 2>&1; then
  cwebp -quiet -q 90 -m 6 "$POSTER_PNG" -o "$POSTER_WEBP"
else
  ffmpeg -nostdin -v error -y -i "$POSTER_PNG" -c:v libwebp -quality 90 -compression_level 6 "$POSTER_WEBP"
fi

echo "=== HLS Master Playlist ==="
cat "$HLS_DIR/master.m3u8"
echo "=== Output Sizes ==="
du -sh "$HLS_DIR" "$HLS_DIR/720p" "$HLS_DIR/1080p" "$POSTER_WEBP"
