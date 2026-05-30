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
TRANSCODE INFO
Always re-encode video so ffmpeg can insert keyframes
at exact segment boundaries. Stream copy cannot force
keyframes, producing variable-length segments that
break seeking.
Audio copy is kept when already AAC/MP3 to save CPU.
====================================================
*/
function getTranscodeInfo(metadata) {
  const streams    = metadata.streams || [];
  const audio      = streams.find(s => s.codec_type === "audio");
  const audioCodec = audio?.codec_name || "";
  return { copyAudio: ["aac", "mp3"].includes(audioCodec) };
}

/*
====================================================
READ SEGMENT DURATIONS FROM FFMPEG PLAYLIST
====================================================
Parses the raw ffmpeg-written index.m3u8 to extract
real EXTINF durations for each segment. This gives
accurate total duration and correct seeking.
Falls back to a default duration if file not ready.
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

    // Build a map of segmentName -> duration from the ffmpeg playlist
    const durationMap = {};
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line.startsWith("#EXTINF:")) {
        // e.g. "#EXTINF:4.000000,"  →  4.0
        const dur = parseFloat(line.slice(8));
        // Next non-empty line is the segment filename
        for (let j = i + 1; j < lines.length; j++) {
          const seg = lines[j].trim();
          if (seg && !seg.startsWith("#")) {
            // seg may be a full path or just the filename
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
BUILD FFMPEG COMMAND
====================================================
Key decisions:

1. NO -hls_playlist_type
   Omitting the type means the raw ffmpeg playlist has
   no type tag. The /playlist endpoint synthesises a
   proper VOD playlist for the client, so the raw file
   is never served directly.

2. -hls_list_size 0
   Never truncate the playlist. Every segment ever
   written stays in the list.

3. -force_key_frames "expr:gte(t,n_forced*4)"
   Forces a keyframe every 4 seconds so segment cuts
   are clean and independent_segments works correctly.
   Requires re-encoding (cannot stream copy video).

4. -hls_flags independent_segments
   Each segment is self-contained and can be decoded
   without the previous segment.

5. -hls_time 4
   Target 4-second segments.

6. VideoToolbox (macOS GPU) for video encode.
   Falls back to libx264 automatically on error.
====================================================
*/
function buildCommand(inputPath, outputDir, transcodeInfo, inputSeek = null) {
  const { copyAudio } = transcodeInfo;
  const playlistPath   = path.join(outputDir, "index.m3u8");
  const segmentPattern = path.join(outputDir, "segment_%05d.ts");

  const cmd = ffmpeg(inputPath);
  if (inputSeek !== null) cmd.inputOptions([`-ss ${inputSeek}`]);

  const baseOpts = [
    "-f hls",
    "-hls_time 4",
    "-hls_list_size 0",
    // No -hls_playlist_type — client uses /playlist/ endpoint which
    // always synthesises a VOD playlist, never the raw ffmpeg file.
    "-start_number 0",
    "-hls_segment_type mpegts",
    "-hls_segment_filename", segmentPattern,
    "-hls_flags", "independent_segments",
    // Force keyframe at every segment boundary — requires video re-encode
    "-force_key_frames", "expr:gte(t,n_forced*4)",
  ];

  // Video: always re-encode for keyframe alignment (VideoToolbox = GPU, near-zero overhead)
  const videoOpts = [
    "-c:v h264_videotoolbox",
    "-q:v 60",
    "-profile:v high",
    "-level 4.1",
  ];

  // Audio: copy if already AAC/MP3, else transcode
  const audioOpts = copyAudio
    ? ["-c:a copy"]
    : ["-c:a aac", "-b:a 192k", "-ac 2", "-ar 44100"];

  cmd
    .outputOptions([...baseOpts, ...videoOpts, ...audioOpts])
    .output(playlistPath);

  return { cmd, playlistPath };
}

/*
====================================================
LAUNCH STREAM
====================================================
*/
function launchStream(inputPath, outputDir, safeName, transcodeInfo, inputSeek = null, softwareFallback = false) {
  const { cmd, playlistPath } = buildCommand(
    inputPath,
    outputDir,
    transcodeInfo,
    inputSeek
  );

  // Kill any previous ffmpeg for this stream
  if (activeStreams[safeName]?.command) {
    activeStreams[safeName].command.kill("SIGKILL");
  }

  activeStreams[safeName] = {
    command:      cmd,
    status:       "processing",
    segmentCount: 0,
    playlistPath,
    outputDir,
  };

  cmd
    .on("start", cmdLine => {
      console.log(`\n[FFMPEG START] ${safeName}\n${cmdLine}\n`);
    })
    .on("progress", () => {
      try {
        const count = fs.readdirSync(outputDir).filter(f => f.endsWith(".ts")).length;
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
      // VideoToolbox not available → retry with libx264
      if (
        !softwareFallback &&
        (err.message.includes("videotoolbox") || err.message.includes("Unknown encoder"))
      ) {
        console.warn(`\n[WARN] VideoToolbox unavailable, falling back to libx264 for ${safeName}`);
        launchStreamSoftware(inputPath, outputDir, safeName, inputSeek);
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

/*
====================================================
SOFTWARE FALLBACK (libx264 + aac)
====================================================
*/
function launchStreamSoftware(inputPath, outputDir, safeName, inputSeek = null) {
  const playlistPath   = path.join(outputDir, "index.m3u8");
  const segmentPattern = path.join(outputDir, "segment_%05d.ts");

  const cmd = ffmpeg(inputPath);
  if (inputSeek !== null) cmd.inputOptions([`-ss ${inputSeek}`]);

  cmd
    .outputOptions([
      "-f hls",
      "-hls_time 4",
      "-hls_list_size 0",
      "-start_number 0",
      "-hls_segment_type mpegts",
      "-hls_segment_filename", segmentPattern,
      "-hls_flags", "independent_segments",
      "-force_key_frames", "expr:gte(t,n_forced*4)",
      "-c:v libx264",
      "-preset veryfast",
      "-crf 23",
      "-profile:v high",
      "-level 4.1",
      "-c:a aac",
      "-b:a 192k",
      "-ac 2",
      "-ar 44100",
    ])
    .output(playlistPath);

  activeStreams[safeName] = {
    command:      cmd,
    status:       "processing",
    segmentCount: 0,
    playlistPath,
    outputDir,
  };

  cmd
    .on("start", cmdLine => console.log(`\n[FFMPEG SW START] ${safeName}\n${cmdLine}\n`))
    .on("progress", () => {
      try {
        const count = fs.readdirSync(outputDir).filter(f => f.endsWith(".ts")).length;
        if (activeStreams[safeName]) activeStreams[safeName].segmentCount = count;
      } catch { /* ignore */ }
    })
    .on("end", () => {
      console.log(`\n[DONE SW] ${safeName}`);
      if (activeStreams[safeName]) {
        activeStreams[safeName].status  = "ready";
        activeStreams[safeName].command = null;
      }
    })
    .on("error", err => {
      console.error(`\n[SW ERROR] ${safeName}:`, err.message);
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
*/
app.get("/stream/:videoName", async (req, res) => {
  try {
    const videoName = req.params.videoName;
    const inputPath = path.join(VIDEO_DIR, videoName);

    if (!fs.existsSync(inputPath)) {
      return res.status(404).json({ error: "Video not found" });
    }

    const safeName     = path.parse(videoName).name;
    const outputDir    = path.join(HLS_DIR, safeName);
    const playlistPath = path.join(outputDir, "index.m3u8");

    // ── Already fully done ──────────────────────────────
    if (activeStreams[safeName]?.status === "ready" && fs.existsSync(playlistPath)) {
      return res.json({
        streamUrl:    `/playlist/${safeName}/index.m3u8`,
        status:       "ready",
        duration:     activeStreams[safeName].duration,
        segmentCount: activeStreams[safeName].segmentCount,
      });
    }

    // ── Already processing ──────────────────────────────
    if (activeStreams[safeName]?.status === "processing") {
      return res.json({
        streamUrl:    `/playlist/${safeName}/index.m3u8`,
        status:       "processing",
        segmentCount: activeStreams[safeName].segmentCount || 0,
        duration:     activeStreams[safeName].duration,
      });
    }

    // ── Playlist already finalized on disk (server restart) ─
    if (fs.existsSync(playlistPath)) {
      const content = fs.readFileSync(playlistPath, "utf8");
      const tsFiles = fs.readdirSync(outputDir).filter(f => f.endsWith(".ts"));
      // Only reuse if all segments are present (not a partial/crashed run)
      if (content.includes("#EXT-X-ENDLIST") && tsFiles.length > 0) {
        activeStreams[safeName] = {
          command:      null,
          status:       "ready",
          segmentCount: tsFiles.length,
        };
        return res.json({
          streamUrl:    `/playlist/${safeName}/index.m3u8`,
          status:       "ready",
          segmentCount: tsFiles.length,
        });
      }
      // Partial/crashed run — delete and restart
      fs.rmSync(outputDir, { recursive: true, force: true });
    }

    // ── Start fresh ──────────────────────────────────────
    fs.mkdirSync(outputDir, { recursive: true });
    const snapshotPath = path.join(outputDir, "snapshot.m3u8");
    if (fs.existsSync(snapshotPath)) fs.unlinkSync(snapshotPath);

    let transcodeInfo = { copyAudio: false }; // safe default
    let duration      = 0;

    try {
      const metadata = await probeVideo(inputPath);
      transcodeInfo  = getTranscodeInfo(metadata);
      duration       = metadata.format?.duration || 0;
      console.log(`\n[PROBE] ${videoName} copyAudio=${transcodeInfo.copyAudio} duration=${Math.floor(duration)}s`);
    } catch (probeErr) {
      console.warn("[PROBE FAILED] using defaults:", probeErr.message);
    }

    launchStream(inputPath, outputDir, safeName, transcodeInfo);
    activeStreams[safeName].duration = duration;

    res.json({
      streamUrl:    `/playlist/${safeName}/index.m3u8`,
      status:       "processing",
      segmentCount: 0,
      duration,
    });

  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Streaming failed" });
  }
});

/*
====================================================
STATUS — poll until segmentCount >= 2
====================================================
*/
app.get("/status/:videoName", (req, res) => {
  const safeName  = path.parse(req.params.videoName).name;
  const stream    = activeStreams[safeName];
  const outputDir = path.join(HLS_DIR, safeName);

  if (!stream) {
    return res.json({ status: "idle", segmentCount: 0 });
  }

  let segmentCount = 0;
  try {
    segmentCount = fs.readdirSync(outputDir).filter(f => f.endsWith(".ts")).length;
    stream.segmentCount = segmentCount;
  } catch { /* ignore */ }

  res.json({
    status:       stream.status,
    segmentCount,
    duration:     stream.duration,
    error:        stream.error,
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
DYNAMIC VOD PLAYLIST ENDPOINT
====================================================
The client always hits this endpoint instead of the
raw ffmpeg playlist. We synthesise a proper VOD
playlist on every request:

  - Always includes #EXT-X-ENDLIST
    → HLS.js treats it as VOD, never as live.
    → startPosition:0 works, no live-edge seeking.

  - Lists only segments that exist on disk right now.
    → Playback starts immediately from segment 0.
    → HLS.js re-fetches periodically and discovers
      new segments as ffmpeg writes them.

  - Reads real EXTINF durations from ffmpeg's own
    index.m3u8 so total duration and seeking are
    accurate (last segment is rarely exactly 4s).
====================================================
*/
app.get("/playlist/:safeName/index.m3u8", (req, res) => {
  const { safeName } = req.params;
  const outputDir    = path.join(HLS_DIR, safeName);
  const rawPlaylist  = path.join(outputDir, "index.m3u8");

  if (!fs.existsSync(outputDir)) {
    return res.status(404).send("Not found");
  }

  let segmentFiles = [];
  try {
    segmentFiles = fs.readdirSync(outputDir)
      .filter(f => f.endsWith(".ts"))
      .sort();
  } catch {
    return res.status(500).send("Error reading segments");
  }

  const stream     = activeStreams[safeName];
  const isFinished = !stream?.command;
  const totalDur   = stream?.duration || 0;  // from ffprobe

  const durations   = parseSegmentDurations(rawPlaylist, segmentFiles);
  const encodedDur  = durations.reduce((a, b) => a + b, 0);
  const segDuration = 4.0; // must match -hls_time
  const maxDuration = Math.ceil(Math.max(...durations, segDuration));

  // How many total segments the full movie needs
  const totalSegments = totalDur > 0
    ? Math.ceil(totalDur / segDuration)
    : segmentFiles.length;

  const lines = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    `#EXT-X-TARGETDURATION:${maxDuration}`,
    "#EXT-X-MEDIA-SEQUENCE:0",
    // Always VOD — client knows the full duration from the start
    "#EXT-X-PLAYLIST-TYPE:VOD",
  ];

  // Real segments that exist on disk
  segmentFiles.forEach((seg, i) => {
    lines.push(`#EXTINF:${durations[i].toFixed(6)},`);
    lines.push(`/hls/${safeName}/${seg}`);
  });

  if (!isFinished && totalDur > 0) {
    // Pad with phantom segments so HLS.js sees the full VOD duration.
    // These segments don't exist yet — HLS.js will stall if seeked there
    // and retry once ffmpeg has written them.
    const remaining = totalDur - encodedDur;
    const phantomCount = Math.max(0, totalSegments - segmentFiles.length);

    for (let i = 0; i < phantomCount; i++) {
      const phantomDur = i < phantomCount - 1
        ? segDuration
        : Math.max(0.001, remaining - segDuration * (phantomCount - 1));
      // Point at a segment index that doesn't exist yet — HLS.js will get a 404
      // and retry after a short back-off, which is correct behaviour.
      const segIndex = segmentFiles.length + i;
      lines.push(`#EXTINF:${phantomDur.toFixed(6)},`);
      lines.push(`/hls/${safeName}/segment_${String(segIndex).padStart(5, "0")}.ts`);
    }
  }

  // Always close as VOD — HLS.js never treats this as a live stream
  lines.push("#EXT-X-ENDLIST");

  res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.send(lines.join("\n"));
});


/*
====================================================
SNAPSHOT PLAYLIST — written once when client is ready
====================================================
Serves a frozen VOD playlist with the correct total
duration padded by phantom segments. HLS.js loads
this once and never re-fetches it (VOD + ENDLIST).
Real segments load fine; phantom ones 404 and retry
until ffmpeg writes them.
====================================================
*/
app.get("/snapshot-playlist/:safeName/index.m3u8", (req, res) => {
  const { safeName } = req.params;
  const outputDir    = path.join(HLS_DIR, safeName);
  const rawPlaylist  = path.join(outputDir, "index.m3u8");
  const snapshotPath = path.join(outputDir, "snapshot.m3u8");

  // Serve cached snapshot if it exists
  if (fs.existsSync(snapshotPath)) {
    res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
    res.setHeader("Cache-Control", "public, max-age=31536000"); // immutable
    res.setHeader("Access-Control-Allow-Origin", "*");
    return res.send(fs.readFileSync(snapshotPath, "utf8"));
  }

  if (!fs.existsSync(outputDir)) {
    return res.status(404).send("Not found");
  }

  const stream    = activeStreams[safeName];
  const totalDur  = stream?.duration || 0;
  const segDur    = 4.0;

  // Build complete segment list: real on disk + phantoms to fill total duration
  let segmentFiles = [];
  try {
    segmentFiles = fs.readdirSync(outputDir)
      .filter(f => f.endsWith(".ts"))
      .sort();
  } catch {
    return res.status(500).send("Error reading segments");
  }

  const realDurations = parseSegmentDurations(rawPlaylist, segmentFiles);
  const encodedDur    = realDurations.reduce((a, b) => a + b, 0);
  const remainingDur  = Math.max(0, totalDur - encodedDur);
  const phantomCount  = totalDur > 0 ? Math.max(0, Math.ceil(totalDur / segDur) - segmentFiles.length) : 0;

  const lines = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    "#EXT-X-TARGETDURATION:4",
    "#EXT-X-MEDIA-SEQUENCE:0",
    "#EXT-X-PLAYLIST-TYPE:VOD",
  ];

  // Real segments
  segmentFiles.forEach((seg, i) => {
    lines.push(`#EXTINF:${realDurations[i].toFixed(6)},`);
    lines.push(`/hls/${safeName}/${seg}`);
  });

  // Phantom segments — fixed durations so total never drifts
  for (let i = 0; i < phantomCount; i++) {
    const isLast = i === phantomCount - 1;
    const dur    = isLast
      ? Math.max(0.001, remainingDur - segDur * (phantomCount - 1))
      : segDur;
    const idx    = segmentFiles.length + i;
    lines.push(`#EXTINF:${dur.toFixed(6)},`);
    lines.push(`/hls/${safeName}/segment_${String(idx).padStart(5, "0")}.ts`);
  }

  lines.push("#EXT-X-ENDLIST");

  const content = lines.join("\n");

  // Cache it to disk so every subsequent request gets the identical bytes
  try { fs.writeFileSync(snapshotPath, content); } catch { /* non-fatal */ }

  res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
  res.setHeader("Cache-Control", "public, max-age=31536000");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.send(content);
});

/*
====================================================
SERVER START
====================================================
*/
app.listen(PORT, "0.0.0.0", () => {
  console.log(`
====================================================
MKV HLS STREAM SERVER
====================================================

LOCAL:   http://localhost:${PORT}
LAN:     http://YOUR_LOCAL_IP:${PORT}

ENDPOINTS:
  GET    /videos            — list video files
  GET    /stream/:name      — start stream / get URL
  GET    /status/:name      — poll segmentCount (play when >= 2)
  DELETE /stop/:name        — kill ffmpeg process
  DELETE /clear-cache       — wipe all HLS segments

VIDEO DIR: ${VIDEO_DIR}
HLS DIR:   ${HLS_DIR}

====================================================
  `);
});