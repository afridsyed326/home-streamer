import { useState, useEffect, useRef, useCallback } from "react";
import Hls from "hls.js";
import axios from "axios";

const API = "http://192.168.1.167:4000";

// ─── utils ────────────────────────────────────────────────────────────────────

function fmtTime(s) {
  if (!s || isNaN(s)) return "00:00:00";
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  return [h, m, sec].map(n => String(n).padStart(2, "0")).join(":");
}

// ─── icons ────────────────────────────────────────────────────────────────────

const IconPlay     = () => <svg viewBox="0 0 24 24" fill="currentColor" className="w-6 h-6"><path d="M8 5v14l11-7z"/></svg>;
const IconPause    = () => <svg viewBox="0 0 24 24" fill="currentColor" className="w-6 h-6"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>;
const IconVol      = () => <svg viewBox="0 0 24 24" fill="currentColor" className="w-4 h-4"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0 0 14 7.97v8.05c1.48-.73 2.5-2.25 2.5-4.02z"/></svg>;
const IconMute     = () => <svg viewBox="0 0 24 24" fill="currentColor" className="w-4 h-4"><path d="M16.5 12A4.5 4.5 0 0 0 14 7.97v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51A8.796 8.796 0 0 0 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06A8.99 8.99 0 0 0 17.73 18L19 19.27 20.27 18 5.27 3 4.27 3zM12 4L9.91 6.09 12 8.18V4z"/></svg>;
const IconFull     = () => <svg viewBox="0 0 24 24" fill="currentColor" className="w-4 h-4"><path d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z"/></svg>;
const IconX        = () => <svg viewBox="0 0 24 24" fill="currentColor" className="w-4 h-4"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>;
const IconFilm     = () => <svg viewBox="0 0 24 24" fill="currentColor" className="w-5 h-5"><path d="M18 4l2 4h-3l-2-4h-2l2 4h-3l-2-4H8l2 4H7L5 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V4h-4z"/></svg>;

// Seek-back 10s
const IconSeekBack = () => (
  <svg viewBox="0 0 24 24" fill="currentColor" className="w-5 h-5">
    <path d="M11.99 5V1l-5 5 5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6h-2c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z"/>
    <text x="8.5" y="15.5" fontSize="5.5" fontFamily="monospace" fontWeight="bold" fill="currentColor" textAnchor="middle">10</text>
  </svg>
);

// Seek-forward 10s
const IconSeekFwd = () => (
  <svg viewBox="0 0 24 24" fill="currentColor" className="w-5 h-5">
    <path d="M12.01 5V1l5 5-5 5V7c-3.31 0-6 2.69-6 6s2.69 6 6 6 6-2.69 6-6h2c0 4.42-3.58 8-8 8s-8-3.58-8-8 3.58-8 8-8z"/>
    <text x="15.5" y="15.5" fontSize="5.5" fontFamily="monospace" fontWeight="bold" fill="currentColor" textAnchor="middle">10</text>
  </svg>
);

// ─── component ────────────────────────────────────────────────────────────────

export default function VideoPlayer() {
  const videoRef     = useRef(null);
  const hlsRef       = useRef(null);
  const pollRef      = useRef(null);
  const hideTimer    = useRef(null);
  const playerAreaRef = useRef(null);

  const [videos,       setVideos]       = useState([]);
  const [loadingList,  setLoadingList]  = useState(true);
  const [selected,     setSelected]     = useState(null);
  const [streamStatus, setStreamStatus] = useState("idle");
  const [streamUrl,    setStreamUrl]    = useState(null);
  const [errorMsg,     setErrorMsg]     = useState("");

  const [playing,   setPlaying]   = useState(false);
  const [currentT,  setCurrentT]  = useState(0);
  const [duration,  setDuration]  = useState(0);
  const [volume,    setVolume]    = useState(1);
  const [muted,     setMuted]     = useState(false);
  const [buffered,  setBuffered]  = useState(0);
  const [segments,  setSegments]  = useState(0);
  const [showCtrl,  setShowCtrl]  = useState(true);
  const [scrubbing, setScrubbing] = useState(false);

  // Keep a ref so callbacks always see current playing state without stale closure
  const playingRef = useRef(playing);
  useEffect(() => { playingRef.current = playing; }, [playing]);

  // ── fetch video list ────────────────────────────────────────────────────────

  useEffect(() => {
    axios.get(`${API}/videos`)
      .then(r => setVideos(r.data))
      .catch(() => setErrorMsg("Cannot reach server at " + API))
      .finally(() => setLoadingList(false));
  }, []);

  // ── destroy HLS on unmount ──────────────────────────────────────────────────

  useEffect(() => () => {
    hlsRef.current?.destroy();
    clearInterval(pollRef.current);
    clearTimeout(hideTimer.current);
  }, []);

  // ── auto-hide controls ──────────────────────────────────────────────────────
  // Show controls, then after 3 s of no movement (and while playing) hide them.

  const scheduleHide = useCallback(() => {
    clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => {
      if (playingRef.current) setShowCtrl(false);
    }, 3000);
  }, []);

  const revealControls = useCallback(() => {
    setShowCtrl(true);
    scheduleHide();
  }, [scheduleHide]);

  // When playback stops, always show controls; when it starts, start the timer.
  useEffect(() => {
    if (!playing) {
      clearTimeout(hideTimer.current);
      setShowCtrl(true);
    } else {
      scheduleHide();
    }
  }, [playing, scheduleHide]);

  // ── mount HLS when URL ready ────────────────────────────────────────────────

  const mountHls = useCallback((url, probedDuration) => {
    const video = videoRef.current;
    if (!video) return;

    hlsRef.current?.destroy();

    const snapshotUrl = url.replace("/playlist/", "/snapshot-playlist/");

    if (probedDuration > 0) setDuration(probedDuration);

    if (Hls.isSupported()) {
      const hls = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        backBufferLength: 90,
        startPosition: 0,
        fragLoadingMaxRetry: 120,
        fragLoadingRetryDelay: 500,
        fragLoadingMaxRetryTimeout: 4000,
      });

      hls.loadSource(snapshotUrl);
      hls.attachMedia(video);

      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        video.currentTime = 0;
        if (probedDuration > 0) setDuration(probedDuration);
        video.play().catch(() => {});
      });

      hls.on(Hls.Events.ERROR, (_, data) => {
        if (data.details === Hls.ErrorDetails.FRAG_LOAD_ERROR) return;
        if (data.fatal) setErrorMsg(`HLS error: ${data.details}`);
      });

      hlsRef.current = hls;
    } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
      video.src = snapshotUrl;
      video.play().catch(() => {});
    }
  }, []);

  // ── poll status until segments ready ───────────────────────────────────────

  const pollStatus = useCallback((videoName, url) => {
    clearInterval(pollRef.current);
    setStreamStatus("buffering");

    pollRef.current = setInterval(async () => {
      try {
        const { data } = await axios.get(`${API}/status/${videoName}`);
        setSegments(data.segmentCount || 0);

        if (data.segmentCount >= 2) {
          clearInterval(pollRef.current);
          setStreamStatus("ready");
          const dur = data.duration || 0;
          if (dur) setDuration(dur);
          mountHls(url, dur);
        }

        if (data.status === "error") {
          clearInterval(pollRef.current);
          setStreamStatus("error");
          setErrorMsg(data.error || "ffmpeg error");
        }
      } catch {
        clearInterval(pollRef.current);
        setStreamStatus("error");
        setErrorMsg("Lost connection to server");
      }
    }, 500);
  }, [mountHls]);

  // ── select & start video ────────────────────────────────────────────────────

  const startVideo = useCallback(async (name) => {
    if (selected === name && streamStatus === "ready") return;

    hlsRef.current?.destroy();
    clearInterval(pollRef.current);
    if (selected) axios.delete(`${API}/stop/${selected}`).catch(() => {});

    setSelected(name);
    setStreamStatus("loading");
    setStreamUrl(null);
    setErrorMsg("");
    setCurrentT(0);
    setDuration(0);
    setSegments(0);
    setPlaying(false);

    try {
      const { data } = await axios.get(`${API}/stream/${encodeURIComponent(name)}`);
      const url = `${API}${data.streamUrl}`;
      setStreamUrl(url);

      if (data.status === "ready") {
        setStreamStatus("ready");
        const dur = data.duration || 0;
        if (dur) setDuration(dur);
        mountHls(url, dur);
      } else {
        pollStatus(name, url);
      }
    } catch (err) {
      setStreamStatus("error");
      setErrorMsg(err.response?.data?.error || "Failed to start stream");
    }
  }, [selected, streamStatus, pollStatus, mountHls]);

  // ── video element events ────────────────────────────────────────────────────

  const onTimeUpdate = () => {
    const v = videoRef.current;
    if (!v || scrubbing) return;
    setCurrentT(v.currentTime);
    if (v.duration && !isNaN(v.duration)) setDuration(v.duration);
    if (v.buffered.length > 0) {
      setBuffered((v.buffered.end(v.buffered.length - 1) / v.duration) * 100);
    }
  };

  // Sync React state directly from the native video events — source of truth.
  const onPlay  = () => setPlaying(true);
  const onPause = () => setPlaying(false);

  // ── controls ────────────────────────────────────────────────────────────────

  const togglePlay = (e) => {
    e?.stopPropagation();
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) {
      v.play().catch(() => {});
    } else {
      v.pause();
    }
  };

  const seekBy = (seconds) => (e) => {
    e?.stopPropagation();
    const v = videoRef.current;
    if (!v || !duration) return;
    v.currentTime = Math.max(0, Math.min(duration, v.currentTime + seconds));
    setCurrentT(v.currentTime);
  };

  const seek = (e) => {
    const v = videoRef.current;
    if (!v || !duration) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const pct  = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    v.currentTime = pct * duration;
    setCurrentT(pct * duration);
  };

  const onScrubStart = (e) => { setScrubbing(true); seek(e); };
  const onScrubEnd   = (e) => { setScrubbing(false); seek(e); };

  const changeVolume = (e) => {
    const v = parseFloat(e.target.value);
    setVolume(v);
    setMuted(v === 0);
    if (videoRef.current) videoRef.current.volume = v;
  };

  const toggleMute = () => {
    const next = !muted;
    setMuted(next);
    if (videoRef.current) videoRef.current.muted = next;
  };

  const toggleFullscreen = () => {
    const el = playerAreaRef.current;
    if (!el) return;
    document.fullscreenElement ? document.exitFullscreen() : el.requestFullscreen();
  };

  const stopVideo = () => {
    hlsRef.current?.destroy();
    clearInterval(pollRef.current);
    if (selected) axios.delete(`${API}/stop/${selected}`).catch(() => {});
    setSelected(null);
    setStreamStatus("idle");
    setStreamUrl(null);
    setPlaying(false);
    setCurrentT(0);
    setDuration(0);
  };

  const progress = duration ? (currentT / duration) * 100 : 0;

  // ─────────────────────────────────────────────────────────────────────────────

  return (
    <div
      className="min-h-screen bg-zinc-950 text-zinc-100 flex flex-col"
      style={{ fontFamily: "'IBM Plex Mono', 'Courier New', monospace" }}
    >
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500;600&display=swap');
        ::-webkit-scrollbar { width: 4px; }
        ::-webkit-scrollbar-track { background: #18181b; }
        ::-webkit-scrollbar-thumb { background: #f59e0b; border-radius: 2px; }
        .scanline {
          background: repeating-linear-gradient(
            0deg, transparent, transparent 2px,
            rgba(0,0,0,.08) 2px, rgba(0,0,0,.08) 4px
          );
          pointer-events: none;
        }
      `}</style>

      {/* ── header ── */}
      <header className="border-b border-zinc-800 px-6 py-3 flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="w-2 h-2 rounded-full bg-amber-400 animate-pulse" />
          <span className="text-amber-400 font-semibold tracking-widest text-sm uppercase">
            HLS Stream Server
          </span>
          <span className="text-zinc-600 text-xs">localhost:4000</span>
        </div>
        <div className="text-zinc-600 text-xs tracking-wider">
          {videos.length} file{videos.length !== 1 ? "s" : ""} found
        </div>
      </header>

      <div className="flex flex-1 overflow-hidden">

        {/* ── sidebar ── */}
        <aside className="w-72 border-r border-zinc-800 flex flex-col overflow-hidden shrink-0">
          <div className="px-4 py-3 border-b border-zinc-800 flex items-center gap-2">
            <IconFilm />
            <span className="text-xs tracking-widest uppercase text-zinc-400">Library</span>
          </div>

          <div className="flex-1 overflow-y-auto">
            {loadingList && (
              <div className="p-4 text-zinc-500 text-xs flex items-center gap-2">
                <span className="animate-spin">⟳</span> Scanning…
              </div>
            )}
            {!loadingList && videos.length === 0 && (
              <div className="p-4 text-zinc-600 text-xs leading-relaxed">
                No videos in<br />
                <span className="text-amber-500">/videos</span> directory.
              </div>
            )}
            {videos.map((v) => {
              const isActive = selected === v;
              const ext = v.split(".").pop().toUpperCase();
              return (
                <button
                  key={v}
                  onClick={() => startVideo(v)}
                  className={`
                    w-full text-left px-4 py-3 border-b border-zinc-900
                    flex items-start gap-3 transition-colors group
                    ${isActive
                      ? "bg-amber-400/10 border-l-2 border-l-amber-400"
                      : "hover:bg-zinc-900 border-l-2 border-l-transparent"}
                  `}
                >
                  <span className={`
                    text-[9px] font-semibold px-1 py-0.5 rounded shrink-0 mt-0.5 tracking-wider
                    ${isActive ? "bg-amber-400 text-zinc-900" : "bg-zinc-800 text-zinc-500 group-hover:bg-zinc-700"}
                  `}>
                    {ext}
                  </span>
                  <span className={`text-xs leading-relaxed break-all ${isActive ? "text-amber-300" : "text-zinc-400 group-hover:text-zinc-200"}`}>
                    {v}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="border-t border-zinc-800 p-3">
            <button
              onClick={() => axios.delete(`${API}/clear-cache`).then(() => {
                stopVideo();
                setVideos([]);
                setLoadingList(true);
                setTimeout(() => {
                  axios.get(`${API}/videos`).then(r => setVideos(r.data)).finally(() => setLoadingList(false));
                }, 300);
              })}
              className="w-full text-xs text-zinc-600 hover:text-red-400 transition-colors py-1 tracking-wider uppercase"
            >
              ⟳ Clear HLS cache
            </button>
          </div>
        </aside>

        {/* ── main ── */}
        <main className="flex-1 flex flex-col overflow-hidden">

          {/* player area */}
          <div
            ref={playerAreaRef}
            className="relative bg-black flex-1 flex items-center justify-center overflow-hidden"
            onMouseMove={revealControls}
            onMouseLeave={() => { if (playing) setShowCtrl(false); }}
            style={{ cursor: showCtrl ? "default" : "none" }}
          >
            {/* scanline overlay */}
            <div className="scanline absolute inset-0 z-10 opacity-30" />

            {/* idle */}
            {streamStatus === "idle" && (
              <div className="flex flex-col items-center gap-4 text-zinc-700 select-none">
                <div className="text-6xl opacity-30">▶</div>
                <p className="text-xs tracking-widest uppercase">Select a video to begin</p>
              </div>
            )}

            {/* loading / buffering */}
            {(streamStatus === "loading" || streamStatus === "buffering") && (
              <div className="flex flex-col items-center gap-5 z-20">
                <div className="relative">
                  <div className="w-16 h-16 rounded-full border-2 border-zinc-800" />
                  <div className="w-16 h-16 rounded-full border-t-2 border-amber-400 animate-spin absolute inset-0" />
                </div>
                <div className="text-center">
                  <p className="text-amber-400 text-xs tracking-widest uppercase mb-1">
                    {streamStatus === "loading" ? "Starting ffmpeg…" : "Buffering segments…"}
                  </p>
                  {streamStatus === "buffering" && (
                    <p className="text-zinc-600 text-xs">
                      {segments} segment{segments !== 1 ? "s" : ""} ready — waiting for 2
                    </p>
                  )}
                  {selected && (
                    <p className="text-zinc-700 text-xs mt-2 max-w-xs truncate">{selected}</p>
                  )}
                </div>
              </div>
            )}

            {/* error */}
            {streamStatus === "error" && (
              <div className="z-20 flex flex-col items-center gap-3 max-w-sm text-center px-6">
                <div className="text-red-500 text-3xl">⚠</div>
                <p className="text-red-400 text-xs tracking-wider uppercase">Stream Error</p>
                <p className="text-zinc-500 text-xs leading-relaxed">{errorMsg}</p>
                <button
                  onClick={() => selected && startVideo(selected)}
                  className="mt-2 px-4 py-1.5 border border-zinc-700 hover:border-amber-400 text-xs text-zinc-400 hover:text-amber-400 transition-colors tracking-widest uppercase"
                >
                  Retry
                </button>
              </div>
            )}

            {/* video element — click on the video area itself toggles play */}
            <video
              ref={videoRef}
              className={`absolute inset-0 w-full h-full object-contain transition-opacity duration-300 ${streamStatus === "ready" ? "opacity-100" : "opacity-0"}`}
              onTimeUpdate={onTimeUpdate}
              onPlay={onPlay}
              onPause={onPause}
              onDurationChange={() => {
                if (!duration && videoRef.current?.duration)
                  setDuration(videoRef.current.duration);
              }}
              onClick={togglePlay}
              playsInline
            />

            {/* controls overlay */}
            {streamStatus === "ready" && (
              <div
                className={`absolute inset-x-0 bottom-0 z-30 transition-opacity duration-300 ${showCtrl ? "opacity-100" : "opacity-0 pointer-events-none"}`}
              >
                {/* gradient */}
                <div className="h-36 bg-gradient-to-t from-black/90 via-black/50 to-transparent" />

                <div className="absolute inset-x-0 bottom-0 px-5 pb-4 space-y-3">
                  {/* seek bar */}
                  <div
                    className="relative h-1 bg-zinc-800 rounded cursor-pointer group"
                    onClick={seek}
                    onMouseDown={onScrubStart}
                    onMouseUp={onScrubEnd}
                  >
                    <div className="absolute inset-y-0 left-0 bg-zinc-600 rounded" style={{ width: `${buffered}%` }} />
                    <div className="absolute inset-y-0 left-0 bg-amber-400 rounded" style={{ width: `${progress}%` }} />
                    <div
                      className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-3 h-3 rounded-full bg-amber-400 opacity-0 group-hover:opacity-100 transition-opacity shadow"
                      style={{ left: `${progress}%` }}
                    />
                  </div>

                  {/* buttons row */}
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-4">

                      {/* seek back 10s */}
                      <button
                        onClick={seekBy(-10)}
                        className="text-zinc-300 hover:text-amber-400 transition-colors"
                        title="Seek back 10s"
                      >
                        <IconSeekBack />
                      </button>

                      {/* play / pause */}
                      <button
                        onClick={togglePlay}
                        className="text-zinc-100 hover:text-amber-400 transition-colors"
                        title={playing ? "Pause" : "Play"}
                      >
                        {playing ? <IconPause /> : <IconPlay />}
                      </button>

                      {/* seek forward 10s */}
                      <button
                        onClick={seekBy(10)}
                        className="text-zinc-300 hover:text-amber-400 transition-colors"
                        title="Seek forward 10s"
                      >
                        <IconSeekFwd />
                      </button>

                      {/* volume */}
                      <div className="flex items-center gap-2">
                        <button onClick={toggleMute} className="text-zinc-400 hover:text-amber-400 transition-colors">
                          {muted || volume === 0 ? <IconMute /> : <IconVol />}
                        </button>
                        <input
                          type="range"
                          min={0} max={1} step={0.02}
                          value={muted ? 0 : volume}
                          onChange={changeVolume}
                          className="w-20 accent-amber-400 cursor-pointer"
                        />
                      </div>

                      {/* time */}
                      <span className="text-zinc-400 text-xs tabular-nums">
                        {fmtTime(currentT)}
                        <span className="text-zinc-700 mx-1">/</span>
                        {fmtTime(duration)}
                      </span>
                    </div>

                    <div className="flex items-center gap-3">
                      <button
                        onClick={stopVideo}
                        className="text-zinc-600 hover:text-red-400 transition-colors"
                        title="Stop & close"
                      >
                        <IconX />
                      </button>
                      <button
                        onClick={toggleFullscreen}
                        className="text-zinc-400 hover:text-amber-400 transition-colors"
                        title="Fullscreen"
                      >
                        <IconFull />
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* ── status bar ── */}
          <div className="border-t border-zinc-800 px-4 py-2 flex items-center justify-between text-zinc-600 text-xs tracking-wider">
            <div className="flex items-center gap-4">
              {selected && (
                <>
                  <span className="text-amber-500 truncate max-w-xs">{selected}</span>
                  <span>·</span>
                </>
              )}
              <span className={`
                ${streamStatus === "ready"     ? "text-emerald-500" : ""}
                ${streamStatus === "buffering" ? "text-amber-400 animate-pulse" : ""}
                ${streamStatus === "loading"   ? "text-zinc-500" : ""}
                ${streamStatus === "error"     ? "text-red-500" : ""}
                ${streamStatus === "idle"      ? "text-zinc-700" : ""}
                uppercase
              `}>
                {streamStatus}
              </span>
              {streamStatus === "buffering" && (
                <span className="text-zinc-700">{segments} seg</span>
              )}
            </div>
            <div className="flex items-center gap-3 text-zinc-800">
              {duration > 0 && <span>{fmtTime(duration)}</span>}
              {streamStatus === "ready" && <span className="text-emerald-800">● LIVE HLS</span>}
            </div>
          </div>
        </main>
      </div>
    </div>
  );
}