import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildHeaderArg,
  extractDouyinWithPlaywright,
  isDouyinPageUrl,
  probeMedia,
  resolveDouyinClip,
} from './douyin.js';

export interface VideoInfo {
  title: string;
  duration: number;
  thumbnail: string;
  extractor: string;
  streamUrl: string;
  httpHeaders: Record<string, string>;
  audioUrl: string;
  audioHeaders: Record<string, string>;
  resolutions: number[];
  defaultResolution: number;
  hasAudio?: boolean;
}

export interface ClipFile {
  tempDir: string;
  filePath: string;
  fileSize: number;
}

interface YtDlpFormat {
  format_id?: string;
  url?: string;
  ext?: string;
  vcodec?: string;
  acodec?: string;
  protocol?: string;
  height?: number;
  abr?: number;
  http_headers?: Record<string, string>;
}

const COOKIE_BROWSER = process.env.COOKIE_BROWSER ?? '';
const COOKIE_FILE = process.env.COOKIE_FILE ?? '';
const directAudioCache = new Map<string, boolean>();

function baseArgs(): string[] {
  const args = ['--no-playlist', '--no-warnings'];
  if (COOKIE_FILE) {
    args.push('--cookies', COOKIE_FILE);
  } else if (COOKIE_BROWSER) {
    args.push('--cookies-from-browser', COOKIE_BROWSER);
  }
  return args;
}

function isDirectMediaUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname.toLowerCase();
    const query = parsed.search.toLowerCase();
    if (host.includes('douyinvod.com')) return true;
    if (host.includes('zjcdn.com')) return true;
    if (host.includes('bilivideo.com')) return true;
    if (path.endsWith('.mp4')) return true;
    if (path.endsWith('.m3u8')) return true;
    if (path.endsWith('.webm')) return true;
    if (path.endsWith('.mov')) return true;
    if (query.includes('mime_type=video')) return true;
    return false;
  } catch {
    return false;
  }
}

function directHeadersFor(rawUrl: string): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0',
  };
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    if (host.includes('douyinvod')) {
      headers['Referer'] = 'https://www.douyin.com/';
    } else if (host.includes('douyin')) {
      headers['Referer'] = 'https://www.douyin.com/';
    } else if (host.includes('zjcdn')) {
      headers['Referer'] = 'https://www.douyin.com/';
    } else if (host.includes('bilivideo')) {
      headers['Referer'] = 'https://www.bilibili.com/';
    } else if (host.includes('bilibili')) {
      headers['Referer'] = 'https://www.bilibili.com/';
    }
  } catch {
    // Abaikan jika URL tidak bisa di-parse
  }
  return headers;
}

function hasVideo(f: YtDlpFormat): boolean {
  if (!f.vcodec) return false;
  return f.vcodec !== 'none';
}

function hasAudio(f: YtDlpFormat): boolean {
  if (!f.acodec) return false;
  return f.acodec !== 'none';
}

function isDirectHttp(f: YtDlpFormat): boolean {
  if (!f.url) return false;
  if (f.protocol === 'https') return true;
  if (f.protocol === 'http') return true;
  return false;
}

function asHeaders(value: unknown): Record<string, string> {
  if (value) {
    if (typeof value === 'object') {
      return value as Record<string, string>;
    }
  }
  return {};
}

function extractResolutions(formats: YtDlpFormat[]): number[] {
  const seen = new Set<number>();
  for (const f of formats) {
    if (hasVideo(f) && typeof f.height === 'number' && f.height >= 144) {
      seen.add(f.height);
    }
  }
  return Array.from(seen).sort((a, b) => b - a);
}

function pickDefaultResolution(resolutions: number[]): number {
  if (resolutions.length === 0) return 0;
  if (resolutions.includes(720)) return 720;
  const under720 = resolutions.find((h) => h <= 720);
  if (under720) return under720;
  return resolutions[0] ?? 0;
}

function pickPreviewStreams(formats: YtDlpFormat[], data: Record<string, unknown>) {
  const muxed = formats.filter((f) => isDirectHttp(f) && hasVideo(f) && hasAudio(f));
  if (muxed.length > 0) {
    const mp4Muxed = muxed.filter((f) => f.ext === 'mp4');
    const avcMuxed = mp4Muxed.filter((f) => Boolean(f.vcodec?.startsWith('avc1')));
    const chosen =
      avcMuxed[avcMuxed.length - 1] ??
      mp4Muxed[mp4Muxed.length - 1] ??
      muxed[muxed.length - 1];

    return {
      streamUrl: chosen?.url ?? '',
      httpHeaders: asHeaders(chosen?.http_headers),
      audioUrl: '',
      audioHeaders: {} as Record<string, string>,
    };
  }

  const videoOnly = formats.filter((f) => isDirectHttp(f) && hasVideo(f) && !hasAudio(f));
  const mp4Avc = videoOnly
    .filter((f) => f.ext === 'mp4' && Boolean(f.vcodec?.startsWith('avc1')))
    .sort((a, b) => (a.height ?? 0) - (b.height ?? 0));
  const avc720OrLess = mp4Avc.filter((f) => (f.height ?? 0) <= 720);
  const chosenVideo =
    avc720OrLess[avc720OrLess.length - 1] ??
    mp4Avc[mp4Avc.length - 1] ??
    videoOnly[videoOnly.length - 1];

  const audioOnly = formats
    .filter((f) => isDirectHttp(f) && !hasVideo(f) && hasAudio(f))
    .sort((a, b) => (a.abr ?? 0) - (b.abr ?? 0));
  const m4aNonDrc = audioOnly.filter(
    (f) => f.ext === 'm4a' && !f.format_id?.includes('drc')
  );
  const m4a = audioOnly.filter((f) => f.ext === 'm4a');
  const chosenAudio =
    m4aNonDrc[m4aNonDrc.length - 1] ??
    m4a[m4a.length - 1] ??
    audioOnly[audioOnly.length - 1];

  const fallbackUrl = typeof data.url === 'string' ? data.url : '';
  const fallbackHeaders = asHeaders(data.http_headers);

  return {
    streamUrl: chosenVideo?.url ?? fallbackUrl,
    httpHeaders: asHeaders(chosenVideo?.http_headers ?? fallbackHeaders),
    audioUrl: chosenAudio?.url ?? '',
    audioHeaders: asHeaders(chosenAudio?.http_headers),
  };
}

async function fetchDirectVideoInfo(url: string): Promise<VideoInfo> {
  const httpHeaders = directHeadersFor(url);
  const probe = await probeMedia(url, httpHeaders, 15000);
  if (!probe.ok) {
    throw new Error(probe.error ? probe.error : 'Gagal membaca metadata direct stream');
  }

  directAudioCache.set(url, probe.hasAudio);

  let hostLabel = 'direct';
  try {
    hostLabel = new URL(url).hostname;
  } catch {
    // Biarkan default
  }

  return {
    title: 'Direct Stream (' + hostLabel + ')',
    duration: probe.duration,
    thumbnail: '',
    extractor: 'direct',
    streamUrl: url,
    httpHeaders,
    audioUrl: '',
    audioHeaders: {},
    resolutions: probe.height >= 144 ? [probe.height] : [],
    defaultResolution: probe.height >= 144 ? probe.height : 0,
    hasAudio: probe.hasAudio,
  };
}

export async function fetchVideoInfo(url: string): Promise<VideoInfo> {
  if (isDirectMediaUrl(url)) {
    return fetchDirectVideoInfo(url);
  }

  if (isDouyinPageUrl(url)) {
    const result = await extractDouyinWithPlaywright(url);
    return {
      title: result.title,
      duration: result.duration,
      thumbnail: result.thumbnail,
      extractor: result.extractor,
      streamUrl: result.streamUrl,
      httpHeaders: result.httpHeaders,
      audioUrl: result.audioUrl,
      audioHeaders: result.audioHeaders,
      resolutions: result.resolutions,
      defaultResolution: result.defaultResolution,
      hasAudio: result.hasAudio,
    };
  }

  return new Promise((resolve, reject) => {
    const args = [...baseArgs(), '-j', url];
    const proc = spawn('yt-dlp', args, { stdio: ['ignore', 'pipe', 'pipe'] });

    let stdout = '';
    let stderr = '';

    proc.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });

    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    proc.on('error', (err: Error) => {
      reject(new Error('Gagal menjalankan yt-dlp: ' + err.message));
    });

    proc.on('close', (code) => {
      if (code !== 0) {
        const msg = stderr.trim()
          ? stderr.trim()
          : 'yt-dlp exited with code ' + String(code);
        return reject(new Error(msg));
      }
      try {
        const data = JSON.parse(stdout) as Record<string, unknown>;
        const formats: YtDlpFormat[] = Array.isArray(data.formats)
          ? (data.formats as YtDlpFormat[])
          : [];
        const preview = pickPreviewStreams(formats, data);
        const resolutions = extractResolutions(formats);

        resolve({
          title: typeof data.title === 'string' ? data.title : 'Untitled Video',
          duration: Math.floor(typeof data.duration === 'number' ? data.duration : 0),
          thumbnail: typeof data.thumbnail === 'string' ? data.thumbnail : '',
          extractor: typeof data.extractor === 'string' ? data.extractor : 'unknown',
          ...preview,
          resolutions,
          defaultResolution: pickDefaultResolution(resolutions),
          hasAudio: true,
        });
      } catch {
        reject(new Error('Gagal mem-parsing metadata JSON dari yt-dlp'));
      }
    });
  });
}

export async function removeTempDir(tempDir: string): Promise<void> {
  try {
    await rm(tempDir, { recursive: true, force: true });
  } catch {
    // Abaikan jika sudah terhapus
  }
}

export async function createClipFile(
  url: string,
  start: string,
  end: string,
  height: string,
  includeAudio = true,
  signal?: AbortSignal
): Promise<ClipFile> {
  const startSec = Number(start);
  const endSec = Number(end);
  if (Number.isNaN(startSec) || startSec < 0) {
    throw new Error('Waktu mulai tidak valid');
  }
  if (Number.isNaN(endSec)) {
    throw new Error('Waktu selesai tidak valid');
  }
  if (endSec <= startSec) {
    throw new Error('Waktu selesai harus lebih besar dari waktu mulai');
  }

  const tempDir = await mkdtemp(join(tmpdir(), 'clipper-'));

  if (signal && signal.aborted) {
    await removeTempDir(tempDir);
    throw new Error('Download dibatalkan');
  }

  const durationSec = endSec - startSec;
  const direct = isDirectMediaUrl(url);
  const douyinPage = isDouyinPageUrl(url);

  let cmd = 'yt-dlp';
  let args: string[] = [];

  try {
    if (douyinPage) {
      cmd = 'ffmpeg';
      const resolved = await resolveDouyinClip(url, height);
      const outputPath = join(tempDir, 'clip.mp4');
      const shouldKeepAudio = includeAudio && resolved.hasAudio;
      args = ['-hide_banner', '-loglevel', 'warning'];

      const vHeaderArg = buildHeaderArg(resolved.videoHeaders);
      if (vHeaderArg) {
        args.push('-headers', vHeaderArg);
      }
      args.push('-ss', String(startSec), '-i', resolved.videoUrl);

      if (shouldKeepAudio && resolved.audioUrl) {
        const aHeaderArg = buildHeaderArg(resolved.audioHeaders);
        if (aHeaderArg) {
          args.push('-headers', aHeaderArg);
        }
        args.push('-ss', String(startSec), '-i', resolved.audioUrl);
        args.push('-map', '0:v:0', '-map', '1:a:0');
      } else {
        args.push('-map', '0:v:0');
        if (shouldKeepAudio) {
          args.push('-map', '0:a:0?');
        }
      }

      args.push(
        '-t',
        String(durationSec),
        '-c:v',
        'libx264',
        '-crf',
        '18',
        '-preset',
        'fast',
        '-pix_fmt',
        'yuv420p'
      );

      if (shouldKeepAudio) {
        args.push('-c:a', 'aac', '-b:a', '192k');
      } else {
        args.push('-an');
      }

      args.push('-movflags', '+faststart', '-y', outputPath);
    } else if (direct) {
      cmd = 'ffmpeg';
      const httpHeaders = directHeadersFor(url);
      const headerArg = buildHeaderArg(httpHeaders);
      const outputPath = join(tempDir, 'clip.mp4');
      const cachedAudio = directAudioCache.get(url);
      const sourceHasAudio = cachedAudio === undefined ? true : cachedAudio;
      const shouldKeepAudio = includeAudio && sourceHasAudio;

      args = ['-hide_banner', '-loglevel', 'warning'];
      if (headerArg) {
        args.push('-headers', headerArg);
      }
      args.push(
        '-ss',
        String(startSec),
        '-i',
        url,
        '-t',
        String(durationSec),
        '-map',
        '0:v:0',
        '-c:v',
        'libx264',
        '-crf',
        '18',
        '-preset',
        'fast',
        '-pix_fmt',
        'yuv420p'
      );

      if (shouldKeepAudio) {
        args.push('-map', '0:a:0?', '-c:a', 'aac', '-b:a', '192k');
      } else {
        args.push('-an');
      }

      args.push('-movflags', '+faststart', '-y', outputPath);
    } else {
      const parsedHeight = Number(height);
      const hasValidHeight =
        height.length > 0 &&
        Number.isInteger(parsedHeight) &&
        parsedHeight >= 144 &&
        parsedHeight <= 4320;

      const formatSelector = includeAudio
        ? 'bestvideo+bestaudio/best'
        : 'bestvideo[ext=mp4]/best[ext=mp4]/best';

      const extOrder = includeAudio ? ',vcodec:h264,ext:mp4:m4a' : ',vcodec:h264,ext:mp4';
      const sortOrder = hasValidHeight
        ? 'res:' + String(parsedHeight) + extOrder
        : 'res' + extOrder;

      const ffmpegOutArgs = includeAudio
        ? 'ffmpeg_o:-c:v libx264 -crf 18 -preset fast -pix_fmt yuv420p -c:a aac -b:a 192k -movflags +faststart'
        : 'ffmpeg_o:-c:v libx264 -crf 18 -preset fast -pix_fmt yuv420p -an -movflags +faststart';

      const outputTemplate = join(tempDir, 'clip.%(ext)s');
      args = [
        ...baseArgs(),
        '-f',
        formatSelector,
        '-S',
        sortOrder,
      ];

      if (includeAudio) {
        args.push('--merge-output-format', 'mp4');
      }

      args.push(
        '--download-sections',
        '*' + String(startSec) + '-' + String(endSec),
        '--force-keyframes-at-cuts',
        '--downloader-args',
        ffmpegOutArgs,
        '--no-part',
        '-o',
        outputTemplate,
        url
      );
    }

    const audioLog = includeAudio ? 'on' : 'off';
    console.log(
      '[clipper] mulai memotong (' +
        cmd +
        ') ' +
        String(startSec) +
        's - ' +
        String(endSec) +
        's, audio=' +
        audioLog
    );

    await new Promise<void>((resolve, reject) => {
      const proc = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let stderr = '';

      const onAbort = () => {
        if (!proc.killed) proc.kill('SIGKILL');
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      proc.stdout.on('data', (chunk: Buffer) => {
        const line = chunk.toString().trim();
        if (line) console.log('[' + cmd + ']', line);
      });

      proc.stderr.on('data', (chunk: Buffer) => {
        const text = chunk.toString();
        stderr += text;
        const line = text.trim();
        if (line) console.error('[' + cmd + ']', line);
      });

      proc.on('error', (err: Error) => {
        if (signal) signal.removeEventListener('abort', onAbort);
        reject(new Error('Gagal menjalankan ' + cmd + ': ' + err.message));
      });

      proc.on('close', (code) => {
        if (signal) signal.removeEventListener('abort', onAbort);
        if (signal && signal.aborted) {
          return reject(new Error('Download dibatalkan'));
        }
        if (code !== 0) {
          const msg = stderr.trim()
            ? stderr.trim()
            : cmd + ' exited with code ' + String(code);
          return reject(new Error(msg));
        }
        resolve();
      });
    });

    const files = await readdir(tempDir);
    const mp4File = files.find((f) => f.toLowerCase().endsWith('.mp4'));
    const chosenName = mp4File ?? files.find((f) => !f.endsWith('.part'));
    if (!chosenName) {
      throw new Error('File hasil potongan tidak ditemukan');
    }

    const filePath = join(tempDir, chosenName);
    const info = await stat(filePath);
    if (info.size <= 0) {
      throw new Error('File hasil potongan kosong (0 bytes)');
    }

    console.log('[clipper] selesai: ' + String(Math.round(info.size / 1024)) + ' KB');

    return {
      tempDir,
      filePath,
      fileSize: info.size,
    };
  } catch (err) {
    await removeTempDir(tempDir);
    throw err;
  }
}
