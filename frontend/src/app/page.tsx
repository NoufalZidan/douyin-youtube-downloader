'use client';

import { type FormEvent, useRef, useState } from 'react';
import {
  Scissors,
  Download,
  Link2,
  Loader2,
  Play,
  Clock,
  Monitor,
  Volume2,
  VolumeX,
} from 'lucide-react';

interface VideoMeta {
  title: string;
  duration: number;
  thumbnail: string;
  extractor: string;
  proxyUrl: string;
  proxyAudioUrl: string;
  resolutions: number[];
  defaultResolution: number;
  hasAudio?: boolean;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (hrs > 0) {
    return pad2(hrs) + ':' + pad2(mins) + ':' + pad2(rem);
  }
  return pad2(mins) + ':' + pad2(rem);
}

function toSafeNumber(raw: string): number {
  const n = Number(raw);
  if (Number.isNaN(n)) return 0;
  return Math.max(0, n);
}

function extractYouTubeId(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    const parts = parsed.pathname.split('/').filter(Boolean);

    if (host === 'youtu.be') {
      return parts[0] ? parts[0] : '';
    }
    if (host.endsWith('.youtu.be')) {
      return parts[0] ? parts[0] : '';
    }

    const isYtHost =
      host === 'youtube.com'
        ? true
        : host.endsWith('.youtube.com')
          ? true
          : host === 'youtube-nocookie.com'
            ? true
            : host.endsWith('.youtube-nocookie.com');

    if (!isYtHost) return '';

    const vParam = parsed.searchParams.get('v');
    if (vParam) return vParam;

    if (parts[0] === 'shorts' && parts[1]) return parts[1];
    if (parts[0] === 'live' && parts[1]) return parts[1];
    if (parts[0] === 'embed' && parts[1]) return parts[1];
    return '';
  } catch {
    return '';
  }
}

export default function ClipperPage() {
  const [url, setUrl] = useState('');
  const [loadedUrl, setLoadedUrl] = useState('');
  const [useProxyFallback, setUseProxyFallback] = useState(false);
  const [loading, setLoading] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState('');
  const [meta, setMeta] = useState<VideoMeta>();
  const [startTime, setStartTime] = useState(0);
  const [endTime, setEndTime] = useState(10);
  const [selectedRes, setSelectedRes] = useState('best');
  const [includeAudio, setIncludeAudio] = useState(true);

  const videoRef = useRef<HTMLVideoElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);

  const youtubeId = meta ? extractYouTubeId(loadedUrl) : '';
  const showYoutubeEmbed = Boolean(youtubeId) && !useProxyFallback;
  const embedUrl = youtubeId
    ? 'https://www.youtube.com/embed/' +
      encodeURIComponent(youtubeId) +
      '?enablejsapi=1&rel=0&origin=' +
      encodeURIComponent('http://localhost:3000')
    : '';

  async function handleFetch(e: FormEvent) {
    e.preventDefault();
    const trimmed = url.trim();
    if (!trimmed) return;
    setLoading(true);
    setError('');
    setMeta(undefined);
    setLoadedUrl('');
    setUseProxyFallback(false);

    try {
      const res = await fetch('http://localhost:3001/api/info', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: trimmed }),
      });
      const data = await res.json();
      if (!res.ok) {
        const msg = data.error ? data.error : 'Gagal mengambil metadata';
        throw new Error(msg);
      }

      const dur = data.duration ? Number(data.duration) : 10;
      setMeta(data);
      setLoadedUrl(trimmed);
      setStartTime(0);
      setEndTime(Math.min(10, dur));
      setSelectedRes(data.defaultResolution ? String(data.defaultResolution) : 'best');
      setIncludeAudio(data.hasAudio !== false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Terjadi kesalahan';
      setError(msg);
    } finally {
      setLoading(false);
    }
  }

  function seekTo(sec: number) {
    if (showYoutubeEmbed && iframeRef.current && iframeRef.current.contentWindow) {
      iframeRef.current.contentWindow.postMessage(
        JSON.stringify({ event: 'command', func: 'seekTo', args: [sec, true] }),
        '*'
      );
      return;
    }
    if (videoRef.current) videoRef.current.currentTime = sec;
    if (audioRef.current) audioRef.current.currentTime = sec;
  }

  function handlePlay() {
    const v = videoRef.current;
    const a = audioRef.current;
    if (!v) return;
    if (!a) return;
    if (Math.abs(a.currentTime - v.currentTime) > 0.15) {
      a.currentTime = v.currentTime;
    }
    a.playbackRate = v.playbackRate;
    a.volume = v.volume;
    a.muted = v.muted;
    if (a.paused) {
      a.play().catch(() => {});
    }
  }

  function handlePause() {
    audioRef.current?.pause();
  }

  function handleSeeked() {
    const v = videoRef.current;
    const a = audioRef.current;
    if (!v) return;
    if (!a) return;
    a.currentTime = v.currentTime;
  }

  function handleVolumeChange() {
    const v = videoRef.current;
    const a = audioRef.current;
    if (!v) return;
    if (!a) return;
    a.volume = v.volume;
    a.muted = v.muted;
  }

  function handleRateChange() {
    const v = videoRef.current;
    const a = audioRef.current;
    if (!v) return;
    if (!a) return;
    a.playbackRate = v.playbackRate;
  }

  function handleTimeUpdate() {
    const v = videoRef.current;
    const a = audioRef.current;
    if (!v) return;
    if (!a) return;
    if (v.paused) return;
    if (Math.abs(a.currentTime - v.currentTime) > 0.3) {
      a.currentTime = v.currentTime;
    }
  }

  async function handleDownload() {
    if (!meta) return;
    if (downloading) return;

    setDownloading(true);
    setError('');

    const targetUrl = loadedUrl ? loadedUrl : url.trim();
    const sourceHasAudio = meta.hasAudio !== false;
    const shouldIncludeAudio = sourceHasAudio && includeAudio;
    const resParam = selectedRes ? '&height=' + encodeURIComponent(selectedRes) : '';
    const audioParam = '&audio=' + (shouldIncludeAudio ? '1' : '0');
    const downloadUrl =
      'http://localhost:3001/api/download?url=' +
      encodeURIComponent(targetUrl) +
      '&start=' +
      String(startTime) +
      '&end=' +
      String(endTime) +
      resParam +
      audioParam;

    try {
      const res = await fetch(downloadUrl);
      if (!res.ok) {
        const errData = await res.json().catch(() => null);
        const msg =
          errData && errData.error
            ? String(errData.error)
            : 'Download gagal (HTTP ' + String(res.status) + ')';
        throw new Error(msg);
      }

      const blob = await res.blob();
      const objectUrl = URL.createObjectURL(blob);
      const resLabel = selectedRes === 'best' ? '' : selectedRes + 'p_';
      const audioLabel = shouldIncludeAudio ? '' : 'noaudio_';
      const filename = 'clip_' + resLabel + audioLabel + String(Date.now()) + '.mp4';

      const anchor = document.createElement('a');
      anchor.href = objectUrl;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();

      setTimeout(() => {
        URL.revokeObjectURL(objectUrl);
      }, 2000);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Gagal mendownload klip';
      setError(msg);
    } finally {
      setDownloading(false);
    }
  }

  const clipDuration = Math.max(0, endTime - startTime);
  const availableResolutions = Array.isArray(meta?.resolutions) ? meta.resolutions : [];
  const sourceHasAudio = meta ? meta.hasAudio !== false : true;
  const activeAudio = sourceHasAudio && includeAudio;

  return (
    <main className="min-h-screen bg-[#F6F4EF] text-[#1F1E1C] p-6 md:p-10 font-sans">
      <div className="max-w-4xl mx-auto space-y-5">
        <header className="flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-xl bg-[#C4653E] text-white">
              <Scissors className="w-5 h-5" />
            </div>
            <div>
              <h1 className="text-lg font-semibold tracking-tight">Local Clipper</h1>
              <p className="text-xs text-[#6B665E]">Douyin, Bilibili, &amp; YouTube Trim Stream</p>
            </div>
          </div>
          <span className="text-[11px] font-medium px-2.5 py-1 rounded-full bg-[#EAE6DC] text-[#57534C]">
            localhost:3001
          </span>
        </header>

        <form
          onSubmit={handleFetch}
          className="bg-white border border-[#E6E2D8] rounded-2xl p-4 shadow-sm flex flex-col sm:flex-row gap-3"
        >
          <div className="relative flex-1">
            <Link2 className="w-4 h-4 text-[#8C877D] absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              type="url"
              required
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="Paste link YouTube, Douyin, atau Bilibili..."
              className="w-full pl-10 pr-4 py-2.5 rounded-xl bg-[#F6F4EF] border border-transparent focus:border-[#C4653E] focus:bg-white outline-none text-sm transition"
            />
          </div>
          <button
            type="submit"
            disabled={loading}
            className="px-5 py-2.5 rounded-xl bg-[#1F1E1C] hover:bg-[#33312E] text-white text-sm font-medium flex items-center justify-center gap-2 transition disabled:opacity-50 cursor-pointer"
          >
            {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Load Video'}
          </button>
        </form>

        {error && (
          <div className="bg-[#FDF1ED] border border-[#EFC3B4] text-[#9E3F1E] text-sm rounded-xl px-4 py-3 break-words">
            {error}
          </div>
        )}

        {meta && (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
            <div className="md:col-span-2 bg-white border border-[#E6E2D8] rounded-2xl p-4 shadow-sm space-y-3">
              <div className="aspect-video bg-[#141413] rounded-xl overflow-hidden flex items-center justify-center">
                {showYoutubeEmbed ? (
                  <iframe
                    key={youtubeId}
                    ref={iframeRef}
                    src={embedUrl}
                    title={meta.title}
                    allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                    allowFullScreen
                    className="w-full h-full border-0"
                  />
                ) : meta.proxyUrl ? (
                  <>
                    <video
                      key={meta.proxyUrl}
                      ref={videoRef}
                      src={meta.proxyUrl}
                      controls
                      poster={meta.thumbnail}
                      onPlay={handlePlay}
                      onPlaying={handlePlay}
                      onWaiting={handlePause}
                      onPause={handlePause}
                      onEnded={handlePause}
                      onSeeked={handleSeeked}
                      onVolumeChange={handleVolumeChange}
                      onRateChange={handleRateChange}
                      onTimeUpdate={handleTimeUpdate}
                      className="w-full h-full object-contain"
                    />
                    {meta.proxyAudioUrl && (
                      <audio
                        key={meta.proxyAudioUrl}
                        ref={audioRef}
                        src={meta.proxyAudioUrl}
                        preload="metadata"
                      />
                    )}
                  </>
                ) : (
                  <p className="text-xs text-neutral-400">Preview stream tidak tersedia.</p>
                )}
              </div>
              <div className="flex items-start justify-between gap-4">
                <h2 className="text-sm font-semibold leading-snug line-clamp-2">{meta.title}</h2>
                <span className="shrink-0 text-[11px] uppercase tracking-wider px-2 py-0.5 rounded bg-[#EAE6DC] text-[#57534C]">
                  {meta.extractor}
                </span>
              </div>
              {youtubeId && (
                <button
                  type="button"
                  onClick={() => setUseProxyFallback(!useProxyFallback)}
                  className="text-[11px] text-[#6B665E] hover:text-[#C4653E] underline cursor-pointer"
                >
                  {showYoutubeEmbed
                    ? 'Embed dibatasi? Coba mode Proxy'
                    : 'Kembali ke preview YouTube Embed'}
                </button>
              )}
              {meta.hasAudio === false && (
                <p className="text-[11px] text-[#9E3F1E] bg-[#FDF1ED] border border-[#EFC3B4] rounded-lg px-2.5 py-1.5">
                  Stream ini tidak memiliki track audio (video-only). Coba copy URL media/aweme lain dari tab Network jika butuh suara.
                </p>
              )}
            </div>

            <div className="bg-white border border-[#E6E2D8] rounded-2xl p-4 shadow-sm flex flex-col justify-between gap-4">
              <div className="space-y-4">
                <div className="flex items-center justify-between text-xs text-[#6B665E]">
                  <span className="flex items-center gap-1.5 font-medium text-[#1F1E1C]">
                    <Clock className="w-3.5 h-3.5 text-[#C4653E]" />
                    Trim Range
                  </span>
                  <span>Total: {formatTime(meta.duration)}</span>
                </div>

                <div className="space-y-1.5">
                  <div className="flex justify-between text-xs">
                    <label className="text-[#6B665E]">Start</label>
                    <button
                      type="button"
                      onClick={() => seekTo(startTime)}
                      className="text-[#C4653E] hover:underline flex items-center gap-1 font-mono cursor-pointer"
                    >
                      <Play className="w-3 h-3" /> {formatTime(startTime)}
                    </button>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={Math.max(0, meta.duration - 1)}
                    step={1}
                    value={startTime}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      setStartTime(val);
                      if (val >= endTime) setEndTime(Math.min(meta.duration, val + 1));
                    }}
                    className="w-full accent-[#C4653E]"
                  />
                  <input
                    type="number"
                    min={0}
                    max={Math.max(0, endTime - 1)}
                    value={startTime}
                    onChange={(e) => {
                      const val = toSafeNumber(e.target.value);
                      setStartTime(Math.min(val, Math.max(0, meta.duration - 1)));
                    }}
                    className="w-full px-3 py-1.5 rounded-lg bg-[#F6F4EF] text-xs font-mono outline-none"
                  />
                </div>

                <div className="space-y-1.5">
                  <div className="flex justify-between text-xs">
                    <label className="text-[#6B665E]">End</label>
                    <button
                      type="button"
                      onClick={() => seekTo(endTime)}
                      className="text-[#C4653E] hover:underline flex items-center gap-1 font-mono cursor-pointer"
                    >
                      <Play className="w-3 h-3" /> {formatTime(endTime)}
                    </button>
                  </div>
                  <input
                    type="range"
                    min={1}
                    max={Math.max(1, meta.duration)}
                    step={1}
                    value={endTime}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      setEndTime(val);
                      if (val <= startTime) setStartTime(Math.max(0, val - 1));
                    }}
                    className="w-full accent-[#C4653E]"
                  />
                  <input
                    type="number"
                    min={startTime + 1}
                    max={meta.duration}
                    value={endTime}
                    onChange={(e) => {
                      const val = toSafeNumber(e.target.value);
                      setEndTime(Math.min(val, meta.duration));
                    }}
                    className="w-full px-3 py-1.5 rounded-lg bg-[#F6F4EF] text-xs font-mono outline-none"
                  />
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="resolution-select"
                    className="flex items-center gap-1.5 text-xs text-[#6B665E]"
                  >
                    <Monitor className="w-3.5 h-3.5 text-[#C4653E]" />
                    Resolusi Download
                  </label>
                  <select
                    id="resolution-select"
                    value={selectedRes}
                    onChange={(e) => setSelectedRes(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg bg-[#F6F4EF] border border-transparent focus:border-[#C4653E] text-xs font-medium outline-none cursor-pointer"
                  >
                    <option value="best">Terbaik (Max)</option>
                    {availableResolutions.map((h) => (
                      <option key={h} value={String(h)}>
                        {String(h) + 'p'}
                      </option>
                    ))}
                  </select>
                  <p className="text-[11px] text-[#8C877D]">
                    {showYoutubeEmbed
                      ? 'Preview memakai YouTube Embed; download tetap memakai yt-dlp.'
                      : 'Preview memakai stream ringan (maks 720p H.264).'}
                  </p>
                </div>

                <div className="space-y-1.5">
                  <span className="flex items-center gap-1.5 text-xs text-[#6B665E]">
                    {activeAudio ? (
                      <Volume2 className="w-3.5 h-3.5 text-[#C4653E]" />
                    ) : (
                      <VolumeX className="w-3.5 h-3.5 text-[#8C877D]" />
                    )}
                    Audio Download
                  </span>
                  <div className="grid grid-cols-2 gap-1 p-1 rounded-lg bg-[#F6F4EF]">
                    <button
                      type="button"
                      disabled={!sourceHasAudio}
                      aria-pressed={activeAudio}
                      onClick={() => setIncludeAudio(true)}
                      className={
                        'flex items-center justify-center gap-1.5 py-1.5 px-2 rounded-md text-xs font-medium transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ' +
                        (activeAudio
                          ? 'bg-white text-[#1F1E1C] shadow-sm'
                          : 'text-[#6B665E] hover:text-[#1F1E1C]')
                      }
                    >
                      <Volume2 className="w-3.5 h-3.5" />
                      Dengan Audio
                    </button>
                    <button
                      type="button"
                      aria-pressed={!activeAudio}
                      onClick={() => setIncludeAudio(false)}
                      className={
                        'flex items-center justify-center gap-1.5 py-1.5 px-2 rounded-md text-xs font-medium transition cursor-pointer ' +
                        (!activeAudio
                          ? 'bg-white text-[#1F1E1C] shadow-sm'
                          : 'text-[#6B665E] hover:text-[#1F1E1C]')
                      }
                    >
                      <VolumeX className="w-3.5 h-3.5" />
                      Tanpa Audio
                    </button>
                  </div>
                  <p className="text-[11px] text-[#8C877D]">
                    {!sourceHasAudio
                      ? 'Stream sumber tidak memiliki track audio.'
                      : activeAudio
                        ? 'Sertakan suara asli di file MP4.'
                        : 'Audio dilewati (-an); render & ukuran file lebih ringan.'}
                  </p>
                </div>
              </div>

              <div className="space-y-2.5 pt-2 border-t border-[#EAE6DC]">
                <div className="flex justify-between text-xs">
                  <span className="text-[#6B665E]">Durasi Klip</span>
                  <span className="font-mono font-semibold">{clipDuration}s</span>
                </div>
                <button
                  type="button"
                  onClick={handleDownload}
                  disabled={clipDuration <= 0 ? true : downloading}
                  className="w-full py-2.5 rounded-xl bg-[#C4653E] hover:bg-[#AD5633] text-white text-sm font-medium flex items-center justify-center gap-2 transition disabled:opacity-50 cursor-pointer"
                >
                  {downloading ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      Memproses klip...
                    </>
                  ) : (
                    <>
                      <Download className="w-4 h-4" />
                      Download Klip (MP4)
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </main>
  );
}
