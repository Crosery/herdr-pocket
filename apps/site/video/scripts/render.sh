#!/bin/sh
# Render the 40s 1080p60 Atmamis flagship promo film, poster frame, and HLS ABR segments.
# Muxes loudness-normalized (-15 LUFS, 48kHz stereo) audio if AUDIO_WAV or public/audio/score-40s-lufs15.wav exists.
set -eu
cd "$(dirname "$0")/.."
if [ -n "${REMOTION_BROWSER:-}" ]; then
  set -- "--browser-executable=$REMOTION_BROWSER"
else
  set --
  npx remotion browser ensure >/dev/null
fi
mkdir -p out ../public/video

npx remotion render src/index.ts Intro out/intro-video.mp4 "$@" --codec=h264 --crf=17 --pixel-format=yuv420p --concurrency="${CONCURRENCY:-4}" --log=error
ffmpeg -v error -i out/intro-video.mp4 -vf scale=192:108,format=gray -f rawvideo - | node scripts/check-frames.mjs

AUDIO_SRC="${AUDIO_WAV:-public/audio/score-40s-lufs15.wav}"
if [ -f "$AUDIO_SRC" ]; then
  ffmpeg -v error -y -i out/intro-video.mp4 -i "$AUDIO_SRC" \
    -map 0:v:0 -map 1:a:0 \
    -c:v copy -c:a aac -b:a 192k -ar 48000 -ac 2 \
    -shortest -movflags +faststart out/intro.mp4
else
  cp out/intro-video.mp4 out/intro.mp4
fi

npx remotion still src/index.ts Intro out/poster.png --frame="${POSTER_FRAME:-90}" "$@" --log=error

# 720p first (fast start), then 1080p60. Keyframe every 4 s for seamless ABR switching.
hls=../public/video/hls
rm -rf "$hls"
mkdir -p "$hls"
if [ -f "$AUDIO_SRC" ]; then
  ffmpeg -v error -y -i out/intro.mp4 \
    -filter_complex "[0:v]split=2[hd][x];[x]scale=1280:720:flags=lanczos,fps=30[sd]" \
    -map "[sd]" -map 0:a:0 -map "[hd]" -map 0:a:0 \
    -c:v libx264 -preset slow -profile:v high -pix_fmt yuv420p \
    -crf:v:0 28 -maxrate:v:0 900k -bufsize:v:0 1800k \
    -crf:v:1 26 -maxrate:v:1 1900k -bufsize:v:1 3800k \
    -c:a aac -b:a 128k -ar 48000 -ac 2 \
    -force_key_frames "expr:gte(t,n_forced*4)" -sc_threshold 0 \
    -f hls -hls_time 4 -hls_playlist_type vod -hls_segment_type fmp4 -hls_flags independent_segments \
    -hls_segment_filename "$hls/%v/%03d.m4s" -hls_fmp4_init_filename init.mp4 \
    -master_pl_name master.m3u8 -var_stream_map "v:0,a:0,name:720p v:1,a:1,name:1080p" \
    "$hls/%v/index.m3u8"
else
  ffmpeg -v error -y -i out/intro.mp4 \
    -filter_complex "[0:v]split=2[hd][x];[x]scale=1280:720:flags=lanczos,fps=30[sd]" \
    -map "[sd]" -map "[hd]" \
    -c:v libx264 -preset slow -profile:v high -pix_fmt yuv420p \
    -crf:v:0 28 -maxrate:v:0 900k -bufsize:v:0 1800k \
    -crf:v:1 26 -maxrate:v:1 1900k -bufsize:v:1 3800k \
    -force_key_frames "expr:gte(t,n_forced*4)" -sc_threshold 0 \
    -f hls -hls_time 4 -hls_playlist_type vod -hls_segment_type fmp4 -hls_flags independent_segments \
    -hls_segment_filename "$hls/%v/%03d.m4s" -hls_fmp4_init_filename init.mp4 \
    -master_pl_name master.m3u8 -var_stream_map "v:0,name:720p v:1,name:1080p" \
    "$hls/%v/index.m3u8"
fi

cwebp -quiet -q 86 -resize 1280 0 out/poster.png -o ../public/video/intro-poster.webp

if [ "${RENDER_OG:-0}" = "1" ]; then
  npx remotion still src/index.ts Og out/og.png "$@" --log=error
  magick out/og.png -strip -quality 88 ../public/og.jpg
fi

du -sh out/intro.mp4 "$hls" ../public/video/intro-poster.webp
