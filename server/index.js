const express = require("express");
const cors = require("cors");
const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");
const ffmpeg = require("fluent-ffmpeg");

/*
====================================================
USE SYSTEM FFMPEG (macOS homebrew)
====================================================
*/
try {
  const systemFfmpeg = execSync("which ffmpeg").toString().trim();
  ffmpeg.setFfmpegPath(systemFfmpeg);
  console.log(`Using system ffmpeg: ${systemFfmpeg}`);
} catch {
  const ffmpegPath = require("ffmpeg-static");
  ffmpeg.setFfmpegPath(ffmpegPath);
  console.log("Using ffmpeg-static (brew install ffmpeg recommended)");
}

const app = express();
app.use(cors());
app.use(express.json());

const PORT = 4000;
const VIDEO_DIR = path.join(__dirname, "videos");
const HLS_DIR   = path.join(__dirname, "hls");

if (!fs.existsSync(VIDEO_DIR)) fs.mkdirSync(VIDEO_DIR, { recursive: true });
if (!fs.existsSync(HLS_DIR))   fs.mkdirSync(HLS_DIR,   { recursive: true });

/*
====================================================
STATIC HLS FILES
====================================================
Segments are immutable once written → cache them.
Playlists mutate during encode → never cache them.
Works for nested paths too:
  /hls/<safeName>/video/segment_00000.ts
  /hls/<safeName>/audio/a0/segment_00000.ts
====================================================
*/
app.use("/hls", (req, res, next) => {
  if (req.path.endsWith(".m3u8")) {
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  } else if (req.path.endsWith(".ts")) {
    res.setHeader("Cache-Control", "public, max-age=3600");
  }
  res.setHeader("Access-Control-Allow-Origin", "*");
  next();
}, express.static(HLS_DIR));

/*
====================================================
ACTIVE STREAMS STATE
====================================================
activeStreams[safeName] = {
  command,               // fluent-ffmpeg command (single process, multiple outputs)
  status,                // "processing" | "ready" | "error"
  segmentCount,          // video segment count (drives "ready to play" gate)
  duration,              // seconds, from ffprobe
  error,
  outputDir,             // hls/<safeName>
  video:  { outputDir, playlistPath },
  audioTracks: [ { id, index, language, title, codecName, channels, copy, default, outputDir, playlistPath } ]
}
====================================================
*/
const activeStreams = {};

/*
====================================================
PROBE VIDEO
====================================================
*/
function probeVideo(filePath) {
  return new Promise((resolve, reject) => {
    ffmpeg.ffprobe(filePath, (err, metadata) => {
      if (err) return reject(err);
      resolve(metadata);
    });
  });
}

/*
====================================================
AUDIO TRACK DETECTION
====================================================
One HLS audio-only rendition is produced per audio
stream found in the source file, so the client can
switch between them (languages, commentary tracks,
etc.) via the HLS master playlist's AUDIO group.
====================================================
*/
function extractAudioTracks(metadata) {
  const streams = metadata.streams || [];
  const audioStreams = streams.filter(s => s.codec_type === "audio");

  return audioStreams.map((s, i) => ({
    id: `a${i}`,
    index: i, // position among audio streams — used for ffmpeg's 0:a:N map
    language: s.tags?.language || "und",
    title: s.tags?.title || null,
    codecName: s.codec_name,
    channels: s.channels || null,
    copyable: ["aac", "mp3"].includes(s.codec_name),
    default: i === 0,
  }));
}

function publicTrack(t) {
  return { id: t.id, language: t.language, title: t.title, channels: t.channels, default: t.default };
}

/*
====================================================
READ SEGMENT DURATIONS FROM FFMPEG PLAYLIST
====================================================
Parses a raw ffmpeg-written index.m3u8 (video or audio
track) to extract real EXTINF durations for each
segment. Falls back to a default duration if not ready.
====================================================
*/
function parseSegmentDurations(playlistPath, segmentFiles) {
  const defaultDuration = 4.0;

  try {
    if (!fs.existsSync(playlistPath)) {
      return segmentFiles.map(() => defaultDuration);
    }

    const content = fs.readFileSync(playlistPath, "utf8");
    const lines   = content.split("\n");

    const durationMap = {};
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line.startsWith("#EXTINF:")) {
        const dur = parseFloat(line.slice(8));
        for (let j = i + 1; j < lines.length; j++) {
          const seg = lines[j].trim();
          if (seg && !seg.startsWith("#")) {
            durationMap[path.basename(seg)] = isNaN(dur) ? defaultDuration : dur;
            break;
          }
        }
      }
    }

    return segmentFiles.map(f => durationMap[f] ?? defaultDuration);
  } catch {
    return segmentFiles.map(() => defaultDuration);
  }
}

/*
====================================================
BUILD FFMPEG COMMAND (single process, multiple outputs)
====================================================
One video-only HLS output (-an) plus one audio-only
HLS output per detected audio track (-vn). All outputs
are produced by the same ffmpeg process from the same
decoded input, so they stay in sync.

Key decisions (unchanged from single-track version):

1. NO -hls_playlist_type
   The raw ffmpeg playlist is never served directly —
   /playlist and /snapshot-playlist synthesise proper
   VOD playlists for the client.

2. -hls_list_size 0 — never truncate.

3. -force_key_frames "expr:gte(t,n_forced*4)" on the
   video output — forces clean 4s segment boundaries.
   Requires re-encoding video (cannot stream copy).

4. -hls_flags independent_segments — each segment is
   self-contained.

5. -hls_time 4 — target 4-second segments.

6. VideoToolbox (macOS GPU) for video encode, with a
   libx264 software fallback.

7. Audio: stream-copied when already AAC/MP3, else
   transcoded to AAC.
====================================================
*/
function buildCommand(inputPath, outputDir, audioTracks, useHardware, inputSeek = null) {
  const cmd = ffmpeg(inputPath);
  if (inputSeek !== null) cmd.inputOptions([`-ss ${inputSeek}`]);

  // ── video-only output ──────────────────────────────
  const videoDir = path.join(outputDir, "video");
  fs.mkdirSync(videoDir, { recursive: true });
  const videoPlaylist   = path.join(videoDir, "index.m3u8");
  const videoSegPattern = path.join(videoDir, "segment_%05d.ts");

  const videoCodecOpts = useHardware
    ? ["-c:v h264_videotoolbox", "-q:v 60", "-profile:v high", "-level 4.1"]
    : ["-c:v libx264", "-preset veryfast", "-crf 23", "-profile:v high", "-level 4.1"];

  cmd.output(videoPlaylist).outputOptions([
    "-map 0:v:0",
    "-an",
    "-f hls",
    "-hls_time 4",
    "-hls_list_size 0",
    "-start_number 0",
    "-hls_segment_type mpegts",
    "-hls_segment_filename", videoSegPattern,
    "-hls_flags", "independent_segments",
    "-force_key_frames", "expr:gte(t,n_forced*4)",
    ...videoCodecOpts,
  ]);

  // ── one audio-only output per audio track ──────────
  const audioOutputs = audioTracks.map((track, i) => {
    const dir = path.join(outputDir, "audio", track.id);
    fs.mkdirSync(dir, { recursive: true });
    const playlistPath = path.join(dir, "index.m3u8");
    const segPattern    = path.join(dir, "segment_%05d.ts");

    const audioCodecOpts = track.copyable
      ? ["-c:a copy"]
      : ["-c:a aac", "-b:a 192k", "-ac 2", "-ar 44100"];

    cmd.output(playlistPath).outputOptions([
      `-map 0:a:${i}`,
      "-vn",
      "-f hls",
      "-hls_time 4",
      "-hls_list_size 0",
      "-start_number 0",
      "-hls_segment_type mpegts",
      "-hls_segment_filename", segPattern,
      "-hls_flags", "independent_segments",
      ...audioCodecOpts,
    ]);

    return { ...track, outputDir: dir, playlistPath };
  });

  return { cmd, videoDir, videoPlaylist, audioOutputs };
}

/*
====================================================
LAUNCH STREAM
====================================================
One ffmpeg process producing the video rendition and
every audio rendition simultaneously. On VideoToolbox
failure, the whole process is relaunched with libx264.
====================================================
*/
function launchStream(inputPath, outputDir, safeName, audioTracks, inputSeek = null, softwareFallback = false) {
  const { cmd, videoDir, videoPlaylist, audioOutputs } = buildCommand(
    inputPath,
    outputDir,
    audioTracks,
    !softwareFallback,
    inputSeek
  );

  if (activeStreams[safeName]?.command) {
    activeStreams[safeName].command.kill("SIGKILL");
  }

  activeStreams[safeName] = {
    ...(activeStreams[safeName] || {}),
    command:      cmd,
    status:       "processing",
    segmentCount: 0,
    outputDir,
    video:        { outputDir: videoDir, playlistPath: videoPlaylist },
    audioTracks:  audioOutputs,
  };

  cmd
    .on("start", cmdLine => {
      console.log(`\n[FFMPEG START${softwareFallback ? " (software)" : ""}] ${safeName}\n${cmdLine}\n`);
    })
    .on("progress", () => {
      try {
        const count = fs.readdirSync(videoDir).filter(f => f.endsWith(".ts")).length;
        if (activeStreams[safeName]) activeStreams[safeName].segmentCount = count;
      } catch { /* ignore */ }
    })
    .on("end", () => {
      console.log(`\n[DONE] ${safeName}`);
      if (activeStreams[safeName]) {
        activeStreams[safeName].status  = "ready";
        activeStreams[safeName].command = null;
      }
    })
    .on("error", (err) => {
      // VideoToolbox not available → retry whole process with libx264
      if (
        !softwareFallback &&
        (err.message.includes("videotoolbox") || err.message.includes("Unknown encoder"))
      ) {
        console.warn(`\n[WARN] VideoToolbox unavailable, falling back to libx264 for ${safeName}`);
        launchStream(inputPath, outputDir, safeName, audioTracks, inputSeek, true);
        return;
      }

      console.error(`\n[FFMPEG ERROR] ${safeName}:`, err.message);
      if (activeStreams[safeName]) {
        activeStreams[safeName].status = "error";
        activeStreams[safeName].error  = err.message;
      }
    });

  cmd.run();
}

app.use(express.static(path.join(__dirname, '../client/dist')));
app.get('/app', (req, res) => {
  res.sendFile(path.join(__dirname, '../client/dist', 'index.html'));
});

/*
====================================================
VIDEO LIST
====================================================
*/
app.get("/videos", (req, res) => {
  try {
    const files  = fs.readdirSync(VIDEO_DIR);
    const videos = files.filter(f =>
      [".mkv", ".mp4", ".avi", ".mov", ".webm"].includes(
        path.extname(f).toLowerCase()
      )
    );
    res.json(videos);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to scan videos" });
  }
});

/*
====================================================
STREAM VIDEO
====================================================
Starts (or reuses) a multi-audio-track HLS encode and
returns the URL of the HLS master playlist, which lists
one video rendition plus one AUDIO group entry per
detected audio track.
====================================================
*/
app.get("/stream/:videoName", async (req, res) => {
  try {
    const videoName = req.params.videoName;
    const inputPath = path.join(VIDEO_DIR, videoName);

    if (!fs.existsSync(inputPath)) {
      return res.status(404).json({ error: "Video not found" });
    }

    const safeName          = path.parse(videoName).name;
    const outputDir         = path.join(HLS_DIR, safeName);
    const videoDir           = path.join(outputDir, "video");
    const videoPlaylistPath  = path.join(videoDir, "index.m3u8");
    const metaPath           = path.join(outputDir, "meta.json");
    const streamUrl          = `/playlist/${safeName}/master.m3u8`;

    // ── Already fully done ──────────────────────────────
    if (activeStreams[safeName]?.status === "ready" && fs.existsSync(videoPlaylistPath)) {
      return res.json({
        streamUrl,
        status:       "ready",
        duration:     activeStreams[safeName].duration,
        segmentCount: activeStreams[safeName].segmentCount,
        audioTracks:  (activeStreams[safeName].audioTracks || []).map(publicTrack),
      });
    }

    // ── Already processing ──────────────────────────────
    if (activeStreams[safeName]?.status === "processing") {
      return res.json({
        streamUrl,
        status:       "processing",
        segmentCount: activeStreams[safeName].segmentCount || 0,
        duration:     activeStreams[safeName].duration,
        audioTracks:  (activeStreams[safeName].audioTracks || []).map(publicTrack),
      });
    }

    // ── Playlist already finalized on disk (server restart) ─
    if (fs.existsSync(videoPlaylistPath) && fs.existsSync(metaPath)) {
      const content = fs.readFileSync(videoPlaylistPath, "utf8");
      const tsFiles = fs.readdirSync(videoDir).filter(f => f.endsWith(".ts"));

      if (content.includes("#EXT-X-ENDLIST") && tsFiles.length > 0) {
        const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
        const audioTracks = meta.audioTracks.map(t => ({
          ...t,
          outputDir:    path.join(outputDir, "audio", t.id),
          playlistPath: path.join(outputDir, "audio", t.id, "index.m3u8"),
        }));

        activeStreams[safeName] = {
          command:      null,
          status:       "ready",
          segmentCount: tsFiles.length,
          duration:     meta.duration,
          outputDir,
          video:        { outputDir: videoDir, playlistPath: videoPlaylistPath },
          audioTracks,
        };

        return res.json({
          streamUrl,
          status:       "ready",
          segmentCount: tsFiles.length,
          duration:     meta.duration,
          audioTracks:  audioTracks.map(publicTrack),
        });
      }
      // Partial/crashed run — delete and restart
      fs.rmSync(outputDir, { recursive: true, force: true });
    }

    // ── Start fresh ──────────────────────────────────────
    fs.mkdirSync(outputDir, { recursive: true });

    let duration    = 0;
    let audioTracks = [];

    try {
      const metadata = await probeVideo(inputPath);
      duration    = metadata.format?.duration || 0;
      audioTracks = extractAudioTracks(metadata);
      console.log(`\n[PROBE] ${videoName} audioTracks=${audioTracks.length} duration=${Math.floor(duration)}s`);
    } catch (probeErr) {
      console.warn("[PROBE FAILED] using defaults:", probeErr.message);
    }

    // Always guarantee at least one audio rendition, even if probing failed
    if (audioTracks.length === 0) {
      audioTracks = [{
        id: "a0", index: 0, language: "und", title: null,
        codecName: null, channels: null, copyable: false, default: true,
      }];
    }

    fs.writeFileSync(metaPath, JSON.stringify({ duration, audioTracks }, null, 2));

    launchStream(inputPath, outputDir, safeName, audioTracks);
    activeStreams[safeName].duration = duration;

    res.json({
      streamUrl,
      status:       "processing",
      segmentCount: 0,
      duration,
      audioTracks:  audioTracks.map(publicTrack),
    });

  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Streaming failed" });
  }
});

/*
====================================================
STATUS — poll until segmentCount >= 2 (video track gates playback)
====================================================
*/
app.get("/status/:videoName", (req, res) => {
  const safeName  = path.parse(req.params.videoName).name;
  const stream    = activeStreams[safeName];

  if (!stream) {
    return res.json({ status: "idle", segmentCount: 0 });
  }

  let segmentCount = 0;
  try {
    const videoDir = stream.video?.outputDir || path.join(HLS_DIR, safeName, "video");
    segmentCount = fs.readdirSync(videoDir).filter(f => f.endsWith(".ts")).length;
    stream.segmentCount = segmentCount;
  } catch { /* ignore */ }

  res.json({
    status:       stream.status,
    segmentCount,
    duration:     stream.duration,
    error:        stream.error,
    audioTracks:  (stream.audioTracks || []).map(publicTrack),
  });
});

/*
====================================================
STOP STREAM
====================================================
*/
app.delete("/stop/:videoName", (req, res) => {
  try {
    const safeName = path.parse(req.params.videoName).name;
    const stream   = activeStreams[safeName];

    if (stream?.command) {
      stream.command.kill("SIGKILL");
    }
    delete activeStreams[safeName];

    console.log(`[STOPPED] ${safeName}`);
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to stop stream" });
  }
});

/*
====================================================
CLEAR CACHE
====================================================
*/
app.delete("/clear-cache", (req, res) => {
  try {
    Object.values(activeStreams).forEach(s => {
      if (s?.command) s.command.kill("SIGKILL");
    });
    Object.keys(activeStreams).forEach(k => delete activeStreams[k]);

    fs.rmSync(HLS_DIR, { recursive: true, force: true });
    fs.mkdirSync(HLS_DIR, { recursive: true });

    console.log("[CACHE CLEARED]");
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to clear cache" });
  }
});

/*
====================================================
DYNAMIC VOD PLAYLIST BODY (shared by video & audio tracks)
====================================================
Synthesises a proper VOD playlist for a single rendition
(video-only or one audio track) on every request:

  - Always includes #EXT-X-ENDLIST
    → HLS.js treats it as VOD, never as live.

  - Lists only segments that exist on disk right now.

  - Reads real EXTINF durations from ffmpeg's own raw
    index.m3u8 so seeking/duration stay accurate.

  - While still encoding, pads with phantom segments so
    HLS.js sees the full VOD duration up front. These
    don't exist on disk yet — HLS.js 404s and retries
    with back-off, which is correct behaviour.
====================================================
*/
function renderPlaylistBody(outputDir, rawPlaylistPath, publicPrefix, totalDur, isFinished) {
  let segmentFiles;
  try {
    segmentFiles = fs.readdirSync(outputDir).filter(f => f.endsWith(".ts")).sort();
  } catch {
    return null;
  }

  const segDuration = 4.0;
  const durations   = parseSegmentDurations(rawPlaylistPath, segmentFiles);
  const encodedDur  = durations.reduce((a, b) => a + b, 0);
  const maxDuration = Math.ceil(Math.max(...durations, segDuration));

  const totalSegments = totalDur > 0
    ? Math.ceil(totalDur / segDuration)
    : segmentFiles.length;

  const lines = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    `#EXT-X-TARGETDURATION:${maxDuration}`,
    "#EXT-X-MEDIA-SEQUENCE:0",
    "#EXT-X-PLAYLIST-TYPE:VOD",
  ];

  segmentFiles.forEach((seg, i) => {
    lines.push(`#EXTINF:${durations[i].toFixed(6)},`);
    lines.push(`${publicPrefix}/${seg}`);
  });

  if (!isFinished && totalDur > 0) {
    const remaining    = totalDur - encodedDur;
    const phantomCount = Math.max(0, totalSegments - segmentFiles.length);

    for (let i = 0; i < phantomCount; i++) {
      const phantomDur = i < phantomCount - 1
        ? segDuration
        : Math.max(0.001, remaining - segDuration * (phantomCount - 1));
      const segIndex = segmentFiles.length + i;
      lines.push(`#EXTINF:${phantomDur.toFixed(6)},`);
      lines.push(`${publicPrefix}/segment_${String(segIndex).padStart(5, "0")}.ts`);
    }
  }

  lines.push("#EXT-X-ENDLIST");
  return lines.join("\n");
}

// Resolves the on-disk + public-URL paths for either the video
// rendition or a specific audio track's rendition.
function resolveRenditionPaths(safeName, kind, trackId) {
  const base = path.join(HLS_DIR, safeName);

  if (kind === "video") {
    const dir = path.join(base, "video");
    return {
      outputDir:       dir,
      rawPlaylistPath: path.join(dir, "index.m3u8"),
      publicPrefix:    `/hls/${safeName}/video`,
      snapshotPath:    path.join(dir, "snapshot.m3u8"),
    };
  }

  const dir = path.join(base, "audio", trackId);
  return {
    outputDir:       dir,
    rawPlaylistPath: path.join(dir, "index.m3u8"),
    publicPrefix:    `/hls/${safeName}/audio/${trackId}`,
    snapshotPath:    path.join(dir, "snapshot.m3u8"),
  };
}

/*
====================================================
MASTER PLAYLIST
====================================================
Lists one EXT-X-STREAM-INF (video) plus one
EXT-X-MEDIA:TYPE=AUDIO entry per audio track, all
sharing GROUP-ID "aud". HLS.js exposes these as
hls.audioTracks and lets the client switch between
them at runtime via hls.audioTrack = <index>.
====================================================
*/
function generateMasterPlaylist(safeName, audioTracks) {
  const lines = ["#EXTM3U", "#EXT-X-VERSION:6"];

  audioTracks.forEach((t, i) => {
    const name = (t.title || (t.language && t.language !== "und" ? t.language.toUpperCase() : null) || `Track ${i + 1}`)
      .replace(/"/g, "'");
    const lang = (t.language || "und").replace(/"/g, "'");

    lines.push(
      `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="${name}",LANGUAGE="${lang}",AUTOSELECT=YES,DEFAULT=${t.default ? "YES" : "NO"},URI="/snapshot-playlist/${safeName}/audio/${t.id}/index.m3u8"`
    );
  });

  lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=6000000,AUDIO="aud"`);
  lines.push(`/snapshot-playlist/${safeName}/video/index.m3u8`);

  return lines.join("\n");
}

app.get("/playlist/:safeName/master.m3u8", (req, res) => {
  const { safeName } = req.params;
  const stream   = activeStreams[safeName];
  const metaPath = path.join(HLS_DIR, safeName, "meta.json");

  let audioTracks = stream?.audioTracks;
  if (!audioTracks && fs.existsSync(metaPath)) {
    try {
      audioTracks = JSON.parse(fs.readFileSync(metaPath, "utf8")).audioTracks;
    } catch { /* ignore */ }
  }
  if (!audioTracks) return res.status(404).send("Not found");

  const body = generateMasterPlaylist(safeName, audioTracks);

  res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.send(body);
});

/*
====================================================
LIVE (always recomputed) PLAYLISTS
====================================================
*/
function handleLivePlaylist(req, res, kind, trackId) {
  const { safeName } = req.params;
  const { outputDir, rawPlaylistPath, publicPrefix } = resolveRenditionPaths(safeName, kind, trackId);

  if (!fs.existsSync(outputDir)) return res.status(404).send("Not found");

  const stream      = activeStreams[safeName];
  const isFinished  = !stream?.command;
  const totalDur    = stream?.duration || 0;
  const body        = renderPlaylistBody(outputDir, rawPlaylistPath, publicPrefix, totalDur, isFinished);

  if (body == null) return res.status(500).send("Error reading segments");

  res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.send(body);
}

app.get("/playlist/:safeName/video/index.m3u8", (req, res) =>
  handleLivePlaylist(req, res, "video"));

app.get("/playlist/:safeName/audio/:trackId/index.m3u8", (req, res) =>
  handleLivePlaylist(req, res, "audio", req.params.trackId));

/*
====================================================
SNAPSHOT PLAYLISTS — written once per rendition, then served
from disk on every subsequent request (immutable cache headers).
Referenced from the master playlist so HLS.js only needs to
re-fetch each rendition's own m3u8, never the master.
====================================================
*/
function handleSnapshotPlaylist(req, res, kind, trackId) {
  const { safeName } = req.params;
  const { outputDir, rawPlaylistPath, publicPrefix, snapshotPath } = resolveRenditionPaths(safeName, kind, trackId);

  if (fs.existsSync(snapshotPath)) {
    res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
    res.setHeader("Cache-Control", "public, max-age=31536000");
    res.setHeader("Access-Control-Allow-Origin", "*");
    return res.send(fs.readFileSync(snapshotPath, "utf8"));
  }

  if (!fs.existsSync(outputDir)) return res.status(404).send("Not found");

  const stream     = activeStreams[safeName];
  const totalDur   = stream?.duration || 0;
  const isFinished = !stream?.command;
  const body       = renderPlaylistBody(outputDir, rawPlaylistPath, publicPrefix, totalDur, isFinished);

  if (body == null) return res.status(500).send("Error reading segments");

  try { fs.writeFileSync(snapshotPath, body); } catch { /* non-fatal */ }

  res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
  res.setHeader("Cache-Control", "public, max-age=31536000");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.send(body);
}

app.get("/snapshot-playlist/:safeName/video/index.m3u8", (req, res) =>
  handleSnapshotPlaylist(req, res, "video"));

app.get("/snapshot-playlist/:safeName/audio/:trackId/index.m3u8", (req, res) =>
  handleSnapshotPlaylist(req, res, "audio", req.params.trackId));

/*
====================================================
SERVER START
====================================================
*/
app.listen(PORT, "0.0.0.0", () => {
  console.log(`
====================================================
MKV HLS STREAM SERVER (multi-audio-track)
====================================================

LOCAL:   http://localhost:${PORT}
LAN:     http://YOUR_LOCAL_IP:${PORT}

ENDPOINTS:
  GET    /videos                                  — list video files
  GET    /stream/:name                             — start stream / get master playlist URL
  GET    /status/:name                             — poll segmentCount + audioTracks
  DELETE /stop/:name                                — kill ffmpeg process
  DELETE /clear-cache                               — wipe all HLS segments
  GET    /playlist/:safeName/master.m3u8            — HLS master playlist (video + audio groups)
  GET    /playlist/:safeName/video/index.m3u8       — live video rendition playlist
  GET    /playlist/:safeName/audio/:trackId/index.m3u8 — live audio rendition playlist
  GET    /snapshot-playlist/:safeName/video/index.m3u8       — cached video rendition playlist
  GET    /snapshot-playlist/:safeName/audio/:trackId/index.m3u8 — cached audio rendition playlist

VIDEO DIR: ${VIDEO_DIR}
HLS DIR:   ${HLS_DIR}

====================================================
  `);
});