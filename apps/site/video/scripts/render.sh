#!/bin/sh
# Render the monochrome architectural promo film and poster frame into ../public/video.
#
# Uses Remotion's Chrome Headless Shell (or REMOTION_BROWSER if provided) and checks
# every rendered frame for flash/tear glitches via scripts/check-frames.mjs.
# Publishes lean 4-second HLS fMP4 segments in 720p and 1080p plus intro-poster.webp.
# Leaves ../public/og.jpg untouched unless RENDER_OG=1 is explicitly set.
set -eu
cd "$(dirname "$0")/.."
if [ -n "${REMOTION_BROWSER:-}" ]; then
  set -- "--browser-executable=$REMOTION_BROWSER"
else
  set --
  npx remotion browser ensure >/dev/null
fi
mkdir -p out ../public/video

npx remotion render src/index.ts Intro out/intro.mp4 "$@" --codec=h264 --crf=17 --pixel-format=yuv420p --concurrency="${CONCURRENCY:-4}" --log=error
ffmpeg -v error -i out/intro.mp4 -vf scale=192:108,format=gray -f rawvideo - | node scripts/check-frames.mjs
npx remotion still src/index.ts Intro out/poster.png --frame="${POSTER_FRAME:-135}" "$@" --log=error

# 720p first (fast start), then 1080p. Keyframe every 4 s for seamless ABR switching.
hls=../public/video/hls
rm -rf "$hls"
mkdir -p "$hls"
ffmpeg -v error -y -i out/intro.mp4 \
  -filter_complex "[0:v]split=2[hd][x];[x]scale=1280:720:flags=lanczos[sd]" \
  -map "[sd]" -map "[hd]" \
  -c:v libx264 -preset slow -profile:v high -pix_fmt yuv420p \
  -crf:v:0 26 -maxrate:v:0 1200k -bufsize:v:0 2400k \
  -crf:v:1 24 -maxrate:v:1 2800k -bufsize:v:1 5600k \
  -force_key_frames "expr:gte(t,n_forced*4)" -sc_threshold 0 \
  -f hls -hls_time 4 -hls_playlist_type vod -hls_segment_type fmp4 -hls_flags independent_segments \
  -hls_segment_filename "$hls/%v/%03d.m4s" -hls_fmp4_init_filename init.mp4 \
  -master_pl_name master.m3u8 -var_stream_map "v:0,name:720p v:1,name:1080p" \
  "$hls/%v/index.m3u8"

cwebp -quiet -q 84 -resize 1280 0 out/poster.png -o ../public/video/intro-poster.webp

if [ "${RENDER_OG:-0}" = "1" ]; then
  npx remotion still src/index.ts Og out/og.png "$@" --log=error
  magick out/og.png -strip -quality 86 ../public/og.jpg
fi

du -sh "$hls" ../public/video/intro-poster.webp
