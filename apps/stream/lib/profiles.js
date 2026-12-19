// FFmpeg command builder. One decode, one composite, one encode — always.
//
// Profiles (video 720p30 CBR, 2s GOP):
//   emergency   1500 kbps  — last resort on a bad venue link
//   low         2500 kbps  — weak Wi-Fi
//   balanced    3500 kbps  — default fallback step
//   high        4500 kbps  — default; suits Twitch (<=6000) and YouTube (3–8 Mbps rec)
//   max-quality 6000 kbps  — wired venues only for dual streaming
//
// Encoders: libx264 (software), h264_v4l2m2m (Pi 4 HW — note: Pi 5 has NO HW
// H.264 encoder), h264_vaapi (x86/Intel). All configurable via config.json.
//
// Capture inputs (config.input.mode):
//   v4l2         Linux: /dev/video… (+ separate ALSA audio input)
//   rpicam       Linux: Pi CSI camera — rpicam-vid co-process pipes raw
//                YUV420 frames; the supervisor owns that process and hands
//                its stdout to ffmpeg as `pipe:<fd>` (see stream-supervisor).
//   avfoundation macOS: FaceTime camera (+ optional its microphone, one input)
//   file / lavfi-test  test sources (no camera needed)

import { readCamOrientation, netFlipMap } from './orientation.js';

export const PROFILES = {
  emergency:  { videoKbps: 1500 },
  low:        { videoKbps: 2500 },
  balanced:   { videoKbps: 3500 },
  high:       { videoKbps: 4500 },
  'max-quality': { videoKbps: 6000 },
};

export const OUTPUT_W = 1280;
export const OUTPUT_H = 720;
export const FPS = 30;
export const GOP = FPS * 2; // 2 s keyframe interval — fits Twitch + YouTube

// Control socket for runtime orientation flips (score-service → zmq →
// filters). Loopback only: the socket is unauthenticated, so it must never
// bind a routable interface.
export const ORIENT_ZMQ_BIND = 'tcp://127.0.0.1:5555';

/**
 * Build encoder argv.
 * opts: {
 *   profile: 'high',
 *   encoder: {type:'libx264', preset:'veryfast'} | {type:'h264_v4l2m2m'} | {type:'h264_vaapi', device:'...'},
 *   input: {mode:'v4l2'|'avfoundation', device, width, height, fps, format}
 *        | {mode:'file', path} | {mode:'lavfi-test'},
 *   audio: {enabled, device, sampleRate, channels, denoiser, rnnoiseModel},
 *          // For avfoundation, set audio.device = 'same' to capture the
 *          // camera mic in the SAME avfoundation input (best A/V sync), or
 *          // another numeric device index for a separate input.
 *          // When disabled/unconfigured, a silent AAC track is emitted anyway
 *          // (YouTube Stream-now refuses to go live without an audio track).
 *   overlay: {mode:'pipe', fd} | {mode:'drawtext', textFile} | {mode:'none'},
 *   output: {mode:'single'|'relay', url},  // relay = MediaMTX → per-destination pushers
 *   progressFd: number,
 * }
 */
export function buildEncoderArgs(opts) {
  const profile = PROFILES[opts.profile] || PROFILES.high;
  const args = [];
  const i = opts.input;
  const audio = opts.audio || { enabled: true };

  // ---- inputs; track indices for mapping ----
  let audioIndex = null;   // input index holding audio, or null
  let overlayIndex = 1;    // overlay pipe input index (adjusted below)

  if (i.mode === 'v4l2') {
    args.push(
      '-f', 'v4l2',
      '-framerate', String(i.fps || FPS),
      '-video_size', `${i.width}x${i.height}`,
      ...(i.format ? ['-input_format', i.format] : []),
      '-use_wallclock_as_timestamps', '1',
      '-thread_queue_size', '1024',
      '-i', i.device,
    );
  } else if (i.mode === 'avfoundation') {
    // macOS: FaceTime camera etc. `device` is "<videoIdx>:<audioIdx>" (e.g.
    // "0:0"), just "<videoIdx>", or "<videoIdx>:none". Same-input audio = best
    // A/V sync. NOTE: capture_cursor/capture_mouse were removed in ffmpeg 7+.
    args.push(
      '-f', 'avfoundation',
      '-framerate', String(i.fps || FPS),
      '-video_size', `${i.width}x${i.height}`,
      ...(i.format ? ['-pixel_format', i.format] : []),
      '-thread_queue_size', '1024',
      '-i', i.device,
    );
    if (audio.enabled !== false && audio.device === 'same') {
      const idx = i.device.split(':');
      if (idx.length < 2) throw new Error("avfoundation: audio.device='same' needs input.device '<videoIdx>:<audioIdx>' (e.g. '0:0')");
      audioIndex = 0;
    } else if (audio.enabled !== false && audio.device) {
      args.push(
        '-f', 'avfoundation',
        '-thread_queue_size', '1024',
        '-i', audio.device, // numeric audio device index, e.g. '1'
      );
      audioIndex = 1;
      overlayIndex = 2;
    }
  } else if (i.mode === 'rpicam') {
    // Pi CSI camera via the rpicam-vid co-process: raw YUV420 frames on a
    // pipe fd. Size/format/framerate come from argv, so ffmpeg binds the
    // input WITHOUT any data — no first-frame wait needed here (unlike the
    // overlay image2pipe input, which must be fed before the filtergraph
    // binds). The supervisor spawns/paces/owns the rpicam-vid process.
    if (i.fd == null) throw new Error("rpicam: supervisor must provide input.fd (the rpicam-vid stdout pipe)");
    args.push(
      '-f', 'rawvideo',
      '-pixel_format', 'yuv420p',
      '-video_size', `${i.width}x${i.height}`,
      '-framerate', String(i.fps || FPS),
      '-thread_queue_size', '32',
      '-i', `pipe:${i.fd}`,
    );
  } else if (i.mode === 'file') {
    args.push('-re', '-stream_loop', '-1', '-i', i.path);
  } else if (i.mode === 'lavfi-test') {
    args.push('-re', '-f', 'lavfi', '-i', `testsrc2=size=${OUTPUT_W}x${OUTPUT_H}:rate=${FPS}`);
  } else throw new Error(`unknown input mode ${i.mode}`);

  // (v4l2 / rpicam path: separate ALSA audio input, when configured)
  if ((i.mode === 'v4l2' || i.mode === 'rpicam') && audio.enabled !== false && audio.device) {
    args.push(
      '-f', 'alsa',
      '-ar', String(audio.sampleRate || 48000),
      '-ac', String(audio.channels || 2),
      '-use_wallclock_as_timestamps', '1',
      '-thread_queue_size', '1024',
      '-i', audio.device,
    );
    audioIndex = 1;
    overlayIndex = 2;
  }

  // ---- overlay input + video filter chain ----
  // Runtime orientation: the camera always runs native; flips are applied in
  // the filter graph as 4 branches (none/h/v/hv) picked by streamselect. The
  // zmq filter brokers commands ("streamselect map N") from the score
  // service on 127.0.0.1:5555 — an orientation change lands on the next
  // frame with no restart and no stream blip (filter-flip design, spiked
  // 2026-12-19 on the Pi). The flip happens BEFORE the overlay/drawtext so
  // the scoreboard text is never mirrored.
  const orient = readCamOrientation();
  const { map: orientMap } = netFlipMap(orient);
  // Quote + escape the colons: lavfi splits filter args on ':' and plain or
  // quote-only forms of the endpoint fail to parse (verified on the Pi).
  const zmqEscaped = ORIENT_ZMQ_BIND.replace(/:/g, '\\:');
  const orientChain =
    `[base]split=4[f0][fh][fv][fhv];` +
    `[fh]hflip[fhp];[fv]vflip[fvp];[fhv]hflip,vflip[fhvp];` +
    `[f0][fhp][fvp][fhvp]streamselect=inputs=4:map=${orientMap}[basef];` +
    `[basef]zmq=b='${zmqEscaped}'[basez]`;
  let vchain;
  if (opts.overlay?.mode === 'pipe') {
    args.push(
      '-f', 'image2pipe',
      '-framerate', String(opts.overlay.fps || 5),
      // Pin the stream parameters in argv. Without -video_size the PNG
      // dimensions are only known when the first frame arrives → ffmpeg
      // re-initializes the filtergraph at that point → the anullsrc audio
      // branch restarts from pts 0 → "Queue input is backward in time" /
      // "Non-monotonic DTS" churn on the audio track. The renderer always
      // emits OUTPUT_W×OUTPUT_H PNGs, so the size is statically known.
      '-video_size', `${OUTPUT_W}x${OUTPUT_H}`,
      // PNG frame-threading in ffmpeg 9 fails to report decoder progress →
      // the filtergraph stalls on the overlay input. Single-threaded decode
      // of the (small, static) overlay frames costs nothing and fixes it.
      '-threads', '1',
      '-i', `pipe:${opts.overlay.fd}`,
    );
    vchain = `[0:v]scale=${OUTPUT_W}:${OUTPUT_H}:flags=bicubic,setsar=1[base];` +
      `[${overlayIndex}:v]scale=${OUTPUT_W}:${OUTPUT_H},format=rgba[ov];` +
      `${orientChain};` +
      `[basez][ov]overlay=0:0:format=auto,format=yuv420p[v]`;
  } else if (opts.overlay?.mode === 'drawtext') {
    vchain = `[0:v]scale=${OUTPUT_W}:${OUTPUT_H}:flags=bicubic,setsar=1[base];` +
      `${orientChain};` +
      `[basez]drawtext=fontfile=/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf:textfile=${opts.overlay.textFile}` +
      ':reload=1:fontcolor=white:fontsize=34:box=1:boxcolor=black@0.75:boxborderw=18:x=(w-text_w)/2:y=24,format=yuv420p[v]';
  } else {
    vchain = `[0:v]scale=${OUTPUT_W}:${OUTPUT_H}:flags=bicubic,setsar=1[base];` +
      `${orientChain};[basez]format=yuv420p[v]`;
  }

  // ---- encode (once) ----
  const hasAudio = audioIndex !== null;

  // ---- audio: real input, silent AAC track (default), or none ----
  // No real audio input → emit a SILENT AAC track. YouTube's Stream-now
  // ingest will not auto-start a broadcast without an audio track (verified
  // 2026-11-14). The silence is generated as a filter_complex SOURCE
  // (anullsrc filter), NOT as a separate `-re` lavfi input: the paced extra
  // input throttles the demux pipeline against the overlay PNG pipe and
  // collapses the filtergraph to ~2 unique fps (dup_frames ~29/s → choppy).
  // As a filter source, silence is generated on demand, in pts sync.
  let silentIndex = null;
  const wantSilent = !hasAudio && audio.silent !== false;
  let audioChain = '';
  if (hasAudio) {
    const denoise = audio?.denoiser === 'arnndn'
      ? `arnndn=m=${JSON.stringify(audio.rnnoiseModel || '/opt/aspasia/models/std.rnnn')}`
      : audio?.denoiser === 'none' ? 'anull' : 'afftdn=nr=12:nf=-28';
    const achain = `${denoise},acompressor=threshold=0.2:ratio=3:attack=12:release=180,alimiter=limit=0.95,aresample=44100:async=1[a]`;
    audioChain = `;${achain}`;
  } else if (wantSilent) {
    audioChain = ';anullsrc=r=44100:cl=stereo[a]';
  }
  args.push('-filter_complex', `${vchain}${audioChain}`);

  const maps = ['-map', '[v]'];
  if (hasAudio) maps.push('-map', `${audioIndex}:a`);
  else if (wantSilent) maps.push('-map', '[a]');
  args.push(...maps);
  encodeVideo(args, opts.encoder, profile.videoKbps, opts.overlay && opts.overlay.mode && opts.overlay.mode !== 'none' ? null : undefined);
  if (hasAudio || wantSilent) {
    args.push('-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-ac', '2');
  }

  args.push(
    '-flags', '+global_header',
    '-fflags', '+flush_packets',
  );

  // ---- progress for the supervisor (global option, before output) ----
  // filter_threads capped like x264 (see encodeVideo note): the scale/overlay
  // filtergraph otherwise grabs all cores and starves the overlay chromium.
  args.push('-filter_threads', '2');
  if (opts.progressFd != null) args.push('-progress', `pipe:${opts.progressFd}`, '-nostats');
  args.push('-loglevel', 'warning', '-hide_banner', '-y');

  // ---- output ----
  if (opts.output.mode === 'single' || opts.output.mode === 'relay') {
    args.push('-f', 'flv', opts.output.url);
  } else throw new Error(`unknown output mode ${opts.output.mode}`);
  return args;
}

function encodeVideo(args, encoder, kbps, tuneOverride) {
  const type = encoder?.type || 'libx264';
  const common = [
    '-r', String(FPS),
    '-g', String(GOP), '-keyint_min', String(GOP), '-sc_threshold', '0',
    '-b:v', `${kbps}k`, '-maxrate', `${kbps}k`, '-bufsize', `${kbps * 2}k`,
  ];
  if (type === 'libx264') {
    // tuneOverride: null = explicitly no tune (overlay streams — `-tune film`
    // makes YouTube's Stream-now transcoder stutter with the scoreboard
    // compositing; verified 2026-11-14). undefined = fall back to config/`film`.
    const tune = tuneOverride === undefined ? (encoder?.tune || 'film') : tuneOverride;
    // Cap encoder threads: x264 otherwise grabs all cores (verified Pi 5,
    // 2026-12-17: load 12/4 cores → the overlay chromium gets starved and its
    // screencast wedges, freezing the on-air scoreboard). 2 threads leaves
    // headroom for chromium + camera ISP on the 4-core Pi 5.
    args.push('-c:v', 'libx264',
      '-threads', '2',
      '-preset', encoder?.preset || 'veryfast',
      // NOTE: no nal-hrd=cbr here (filler-padded CBR stutters on YouTube with
      // mostly-static content; plain constrained VBR was smooth).
      ...(tune ? ['-tune', tune] : []),
      '-profile:v', 'high', '-level', '3.1',
      '-pix_fmt', 'yuv420p',
      ...common);
  } else if (type === 'h264_v4l2m2m') {
    args.push('-c:v', 'h264_v4l2m2m', '-num_output_buffers', '16', '-num_capture_buffers', '16', ...common);
  } else if (type === 'h264_vaapi') {
    args.push('-vaapi_device', encoder?.device || '/dev/dri/renderD128',
      '-c:v', 'h264_vaapi', '-rc_mode', 'CBR', ...common);
  } else throw new Error(`unknown encoder ${type}`);
}

/** Args for a remux pusher: pull from local relay, copy codecs, push to ingest. */
export function buildPusherArgs({ relayUrl, destUrl, progressFd }) {
  const args = [
    '-loglevel', 'warning', '-hide_banner',
    '-rw_timeout', '10000000',          // 10 s — detects stalls on flaky links
    '-i', relayUrl,
    '-c', 'copy',
    // rw_timeout must ALSO sit before the output: when the ingest drops the
    // connection mid-write (Twitch closes it after an upstream outage), a
    // blocked send to the half-closed socket hangs ffmpeg FOREVER otherwise
    // (no SO_SNDTIMEO → stuck in sock_alloc_send_pskb → zombie 'pushing').
    // With it, the write fails after 10 s → ffmpeg exits → reconnect.
    '-rw_timeout', '10000000',
    '-f', 'flv',
    destUrl,
  ];
  if (progressFd != null) args.push('-progress', `pipe:${progressFd}`, '-nostats');
  return args;
}
