import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { chromium, type Response } from 'playwright';

export interface ProbeResult {
  ok: boolean;
  duration: number;
  width: number;
  height: number;
  hasVideo: boolean;
  hasAudio: boolean;
  error: string;
}

export interface DouyinQuality {
  height: number;
  bitrate: number;
  isH265: boolean;
  isDash: boolean;
  urls: string[];
}

export interface DouyinMediaResult {
  title: string;
  duration: number;
  thumbnail: string;
  extractor: string;
  streamUrl: string;
  audioUrl: string;
  httpHeaders: Record<string, string>;
  audioHeaders: Record<string, string>;
  resolutions: number[];
  defaultResolution: number;
  qualities: DouyinQuality[];
  audioCandidates: string[];
  hasAudio: boolean;
  fetchedAt: number;
}

export interface ResolvedDouyinClip {
  videoUrl: string;
  videoHeaders: Record<string, string>;
  audioUrl: string;
  audioHeaders: Record<string, string>;
  hasAudio: boolean;
}

interface NetworkCandidate {
  url: string;
  size: number;
  isAudio: boolean;
}

const PROFILE_DIR = join(process.cwd(), '.playwright-profile');
const CACHE_TTL_MS = 10 * 60 * 1000;
const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36';

const douyinCache = new Map<string, DouyinMediaResult>();

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value) return false;
  if (typeof value !== 'object') return false;
  return !Array.isArray(value);
}

function toNum(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return n;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && item.startsWith('http')) {
      out.push(item);
    }
  }
  return out;
}

function dedupeUrls(urls: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const u of urls) {
    if (!u) continue;
    if (!u.startsWith('http')) continue;
    if (seen.has(u)) continue;
    seen.add(u);
    out.push(u);
  }
  return out;
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

export function isDouyinPageUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    if (host.includes('douyinvod.com')) return false;
    if (host.includes('douyinpic.com')) return false;
    if (host.includes('douyin.com')) return true;
    return false;
  } catch {
    return false;
  }
}

export function buildHeaderArg(headers: Record<string, string>): string {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(headers)) {
    const clean = sanitizeHeaderValue(value);
    if (!clean) continue;
    lines.push(key + ': ' + clean);
  }
  if (lines.length === 0) return '';
  return lines.join('\r\n') + '\r\n';
}

export function probeMedia(
  url: string,
  headers: Record<string, string>,
  timeoutMs?: number
): Promise<ProbeResult> {
  const limit = timeoutMs ? timeoutMs : 12000;
  const headerArg = buildHeaderArg(headers);
  const args = ['-v', 'error'];
  if (headerArg) {
    args.push('-headers', headerArg);
  }
  args.push(
    '-show_entries',
    'format=duration',
    '-show_entries',
    'stream=codec_type,width,height',
    '-of',
    'json',
    url
  );

  return new Promise((resolve) => {
    const proc = spawn('ffprobe', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (result: ProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      if (!proc.killed) proc.kill('SIGKILL');
      finish({
        ok: false,
        duration: 0,
        width: 0,
        height: 0,
        hasVideo: false,
        hasAudio: false,
        error: 'ffprobe timeout',
      });
    }, limit);

    proc.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });

    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    proc.on('error', (err: Error) => {
      finish({
        ok: false,
        duration: 0,
        width: 0,
        height: 0,
        hasVideo: false,
        hasAudio: false,
        error: err.message,
      });
    });

    proc.on('close', (code) => {
      if (code !== 0) {
        finish({
          ok: false,
          duration: 0,
          width: 0,
          height: 0,
          hasVideo: false,
          hasAudio: false,
          error: stderr.trim() ? stderr.trim() : 'ffprobe exit ' + String(code),
        });
        return;
      }

      try {
        const parsed = JSON.parse(stdout) as unknown;
        const root = isRecord(parsed) ? parsed : {};
        const fmt = isRecord(root.format) ? root.format : {};
        const rawDur = toNum(fmt.duration);
        const duration = rawDur > 0 ? Math.floor(rawDur) : 0;

        const streamsRaw = Array.isArray(root.streams) ? root.streams : [];
        let videoStream: Record<string, unknown> = {};
        let foundVideo = false;
        let foundAudio = false;

        for (const item of streamsRaw) {
          if (!isRecord(item)) continue;
          if (item.codec_type === 'video' && !foundVideo) {
            foundVideo = true;
            videoStream = item;
          }
          if (item.codec_type === 'audio') {
            foundAudio = true;
          }
        }

        const rawW = foundVideo ? toNum(videoStream.width) : 0;
        const rawH = foundVideo ? toNum(videoStream.height) : 0;

        finish({
          ok: true,
          duration,
          width: Math.floor(rawW),
          height: Math.floor(rawH),
          hasVideo: foundVideo,
          hasAudio: foundAudio,
          error: '',
        });
      } catch {
        finish({
          ok: false,
          duration: 0,
          width: 0,
          height: 0,
          hasVideo: false,
          hasAudio: false,
          error: 'Gagal parsing JSON ffprobe',
        });
      }
    });
  });
}

function extractAwemeId(rawUrl: string): string {
  const videoMatch = rawUrl.match(/\/video\/(\d+)/);
  if (videoMatch && videoMatch[1]) return videoMatch[1];
  const noteMatch = rawUrl.match(/\/note\/(\d+)/);
  if (noteMatch && noteMatch[1]) return noteMatch[1];
  try {
    const modal = new URL(rawUrl).searchParams.get('modal_id');
    if (modal && /^\d+$/.test(modal)) return modal;
  } catch {
    // Abaikan jika URL tidak valid
  }
  return '';
}

function parseContentRangeTotal(headerVal: string): number {
  const slashIdx = headerVal.lastIndexOf('/');
  if (slashIdx === -1) return 0;
  const total = toNum(headerVal.slice(slashIdx + 1));
  return total > 0 ? total : 0;
}

function pickDefaultResolution(resolutions: number[]): number {
  if (resolutions.length === 0) return 0;
  if (resolutions.includes(720)) return 720;
  const under720 = resolutions.find((h) => h <= 720);
  if (under720) return under720;
  return resolutions[0] ?? 0;
}

function extractFromAwemeDetail(detail: Record<string, unknown>) {
  const desc = typeof detail.desc === 'string' ? detail.desc.trim() : '';
  const title = desc ? desc : 'Douyin Video';
  const video = isRecord(detail.video) ? detail.video : {};

  let durationMs = toNum(video.duration);
  if (durationMs <= 0) {
    durationMs = toNum(detail.duration);
  }
  const duration = durationMs > 0 ? Math.floor(durationMs / 1000) : 0;

  let thumbnail = '';
  const cover = isRecord(video.cover) ? video.cover : {};
  const coverUrls = stringList(cover.url_list);
  if (coverUrls.length > 0 && coverUrls[0]) {
    thumbnail = coverUrls[0];
  } else {
    const originCover = isRecord(video.origin_cover) ? video.origin_cover : {};
    const originUrls = stringList(originCover.url_list);
    if (originUrls.length > 0 && originUrls[0]) {
      thumbnail = originUrls[0];
    }
  }

  const muxedUrls: string[] = [];
  const playAddr = isRecord(video.play_addr) ? video.play_addr : {};
  for (const u of stringList(playAddr.url_list)) muxedUrls.push(u);

  const playAddrH264 = isRecord(video.play_addr_h264) ? video.play_addr_h264 : {};
  for (const u of stringList(playAddrH264.url_list)) muxedUrls.push(u);

  const downloadAddr = isRecord(video.download_addr) ? video.download_addr : {};
  const downloadUrls = stringList(downloadAddr.url_list);

  const audioUrls: string[] = [];
  const bitRateAudioRaw = Array.isArray(video.bit_rate_audio) ? video.bit_rate_audio : [];
  const parsedAudios: Array<{ bitrate: number; urls: string[] }> = [];

  for (const entry of bitRateAudioRaw) {
    if (!isRecord(entry)) continue;
    const urls: string[] = [];
    let bitrate = 0;

    if (isRecord(entry.audio_meta)) {
      const meta = entry.audio_meta;
      bitrate = toNum(meta.bitrate);
      if (isRecord(meta.url_list)) {
        const ul = meta.url_list;
        if (typeof ul.main_url === 'string' && ul.main_url.startsWith('http')) {
          urls.push(ul.main_url);
        }
        if (typeof ul.backup_url === 'string' && ul.backup_url.startsWith('http')) {
          urls.push(ul.backup_url);
        }
        if (typeof ul.fallback_url === 'string' && ul.fallback_url.startsWith('http')) {
          urls.push(ul.fallback_url);
        }
      }
    }

    if (isRecord(entry.play_addr)) {
      for (const u of stringList(entry.play_addr.url_list)) urls.push(u);
    }

    if (urls.length > 0) {
      parsedAudios.push({ bitrate, urls });
    }
  }

  parsedAudios.sort((a, b) => b.bitrate - a.bitrate);
  for (const a of parsedAudios) {
    for (const u of a.urls) audioUrls.push(u);
  }
  for (const u of muxedUrls) audioUrls.push(u);
  for (const u of downloadUrls) audioUrls.push(u);

  const rawQualities: DouyinQuality[] = [];
  const bitRateRaw = Array.isArray(video.bit_rate) ? video.bit_rate : [];

  for (const entry of bitRateRaw) {
    if (!isRecord(entry)) continue;
    const pa = isRecord(entry.play_addr) ? entry.play_addr : {};
    const urls = stringList(pa.url_list);
    if (urls.length === 0) continue;

    const h = Math.floor(toNum(pa.height));
    if (h < 144) continue;

    const bitrate = toNum(entry.bit_rate);
    const fmt = typeof entry.format === 'string' ? entry.format.toLowerCase() : '';
    const gear = typeof entry.gear_name === 'string' ? entry.gear_name.toLowerCase() : '';
    const isDash = fmt === 'dash';
    let isH265 = toNum(entry.is_h265) === 1;
    if (gear.includes('bytevc1')) isH265 = true;
    if (gear.includes('h265')) isH265 = true;
    if (gear.includes('265')) isH265 = true;

    rawQualities.push({ height: h, bitrate, isH265, isDash, urls });
  }

  const playAddrHeight = Math.floor(toNum(playAddr.height));
  if (playAddrHeight >= 144 && muxedUrls.length > 0) {
    rawQualities.push({
      height: playAddrHeight,
      bitrate: 1,
      isH265: false,
      isDash: false,
      urls: dedupeUrls(muxedUrls),
    });
  }

  rawQualities.sort((a, b) => {
    if (b.height !== a.height) return b.height - a.height;
    if (a.isDash !== b.isDash) return a.isDash ? 1 : -1;
    if (a.isH265 !== b.isH265) return a.isH265 ? 1 : -1;
    return b.bitrate - a.bitrate;
  });

  const qualityMap = new Map<number, DouyinQuality>();
  for (const q of rawQualities) {
    const existing = qualityMap.get(q.height);
    if (!existing) {
      qualityMap.set(q.height, {
        height: q.height,
        bitrate: q.bitrate,
        isH265: q.isH265,
        isDash: q.isDash,
        urls: dedupeUrls(q.urls),
      });
    } else {
      existing.urls = dedupeUrls([...existing.urls, ...q.urls]).slice(0, 6);
    }
  }

  const qualities = Array.from(qualityMap.values()).sort((a, b) => b.height - a.height);

  return {
    title,
    duration,
    thumbnail,
    muxedCandidates: dedupeUrls([...muxedUrls, ...downloadUrls]),
    qualities,
    audioCandidates: dedupeUrls(audioUrls),
  };
}

async function pickWorkingAudio(
  candidates: string[],
  skipUrl: string,
  headers: Record<string, string>
): Promise<string> {
  let checked = 0;
  for (const candidate of candidates) {
    if (candidate === skipUrl) continue;
    if (checked >= 4) break;
    checked += 1;
    const probe = await probeMedia(candidate, headers, 10000);
    if (probe.ok && probe.hasAudio) {
      return candidate;
    }
  }
  return '';
}

export async function extractDouyinWithPlaywright(inputUrl: string): Promise<DouyinMediaResult> {
  const headless = process.env.PLAYWRIGHT_HEADLESS !== 'false';
  console.log('[playwright] membuka URL Douyin (headless=' + String(headless) + ')');

  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless,
    userAgent: USER_AGENT,
    locale: 'zh-CN',
    viewport: { width: 1280, height: 800 },
    args: ['--disable-blink-features=AutomationControlled', '--no-sandbox'],
  });

  const detailCandidates: Array<Record<string, unknown>> = [];
  const networkVideos: NetworkCandidate[] = [];
  const networkAudios: NetworkCandidate[] = [];
  const seenNetUrls = new Set<string>();
  const pendingTasks: Array<Promise<void>> = [];

  let pageTitle = '';
  let domVideoSrc = '';
  let domDuration = 0;
  let cookieHeader = '';
  let targetAwemeId = extractAwemeId(inputUrl);

  try {
    await context.addInitScript(
      "Object.defineProperty(navigator, 'webdriver', { get: function() { return undefined; } });"
    );

    const existingPages = context.pages();
    const page = existingPages[0] ? existingPages[0] : await context.newPage();

    page.on('response', (res: Response) => {
      const resUrl = res.url();

      if (resUrl.includes('/aweme/v1/web/aweme/detail')) {
        const task = res
          .json()
          .then((body: unknown) => {
            if (!isRecord(body)) return;
            const detail = body.aweme_detail;
            if (isRecord(detail)) {
              detailCandidates.push(detail);
            }
          })
          .catch(() => {
            // Abaikan jika body bukan JSON valid
          });
        pendingTasks.push(task);
        return;
      }

      const status = res.status();
      if (status !== 200 && status !== 206) return;

      const lowerUrl = resUrl.toLowerCase();
      const isMediaHost =
        lowerUrl.includes('douyinvod.com')
          ? true
          : lowerUrl.includes('zjcdn.com')
            ? true
            : lowerUrl.includes('/aweme/v1/play/');
      if (!isMediaHost) return;
      if (seenNetUrls.has(resUrl)) return;

      const headers = res.headers();
      const contentType = headers['content-type'] ? headers['content-type'].toLowerCase() : '';
      const isAudio = contentType.startsWith('audio/')
        ? true
        : lowerUrl.includes('mime_type=audio');
      const isVideo = contentType.startsWith('video/')
        ? true
        : lowerUrl.includes('mime_type=video');
      if (!isAudio && !isVideo) return;

      let size = 0;
      if (headers['content-range']) {
        size = parseContentRangeTotal(headers['content-range']);
      } else if (headers['content-length']) {
        size = toNum(headers['content-length']);
      }

      seenNetUrls.add(resUrl);
      if (isAudio) {
        networkAudios.push({ url: resUrl, size, isAudio: true });
      } else {
        networkVideos.push({ url: resUrl, size, isAudio: false });
      }
    });

    await page.goto(inputUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });

    const maxWaitMs = headless ? 20000 : 45000;
    const startMs = Date.now();

    while (Date.now() - startMs < maxWaitMs) {
      const currentId = extractAwemeId(page.url());
      if (currentId) targetAwemeId = currentId;

      if (detailCandidates.length > 0) {
        if (targetAwemeId) {
          const exact = detailCandidates.find((d) => String(d.aweme_id) === targetAwemeId);
          if (exact) break;
        }
        if (Date.now() - startMs > 4000) break;
      }

      if (Date.now() - startMs > 10000 && networkVideos.length > 0) {
        await page.waitForTimeout(1500);
        break;
      }

      await page.waitForTimeout(500);
    }

    await Promise.allSettled(pendingTasks);

    const currentIdFinal = extractAwemeId(page.url());
    if (currentIdFinal) targetAwemeId = currentIdFinal;

    pageTitle = await page.title().catch(() => '');
    const evalSrc = await page
      .evaluate(
        "(() => { const v = document.querySelector('video'); if (!v) return ''; if (v.currentSrc) return v.currentSrc; if (v.src) return v.src; return ''; })()"
      )
      .catch(() => '');
    if (typeof evalSrc === 'string' && evalSrc.startsWith('http')) {
      domVideoSrc = evalSrc;
    }
    const evalDur = await page
      .evaluate(
        "(() => { const v = document.querySelector('video'); if (!v) return 0; if (Number.isFinite(v.duration)) return v.duration; return 0; })()"
      )
      .catch(() => 0);
    if (typeof evalDur === 'number' && Number.isFinite(evalDur) && evalDur > 0) {
      domDuration = Math.floor(evalDur);
    }

    const cookies = await context.cookies(['https://www.douyin.com', 'https://douyin.com']);
    cookieHeader = cookies.map((ck) => ck.name + '=' + ck.value).join('; ');
  } finally {
    await context.close().catch(() => {
      // Abaikan error close context
    });
  }

  const httpHeaders: Record<string, string> = {
    'User-Agent': USER_AGENT,
    Referer: 'https://www.douyin.com/',
    ...(cookieHeader ? { Cookie: cookieHeader } : {}),
  };

  let title = pageTitle ? pageTitle.replace(' - 抖音', '').trim() : 'Douyin Video';
  let duration = domDuration;
  let thumbnail = '';
  let muxedCandidates: string[] = [];
  let qualities: DouyinQuality[] = [];
  let audioCandidates: string[] = [];

  let chosenDetail: Record<string, unknown> = {};
  let hasDetail = false;

  if (detailCandidates.length > 0) {
    if (targetAwemeId) {
      const exact = detailCandidates.find((d) => String(d.aweme_id) === targetAwemeId);
      if (exact) {
        chosenDetail = exact;
        hasDetail = true;
      }
    }
    if (!hasDetail && detailCandidates[0]) {
      chosenDetail = detailCandidates[0];
      hasDetail = true;
    }
  }

  if (hasDetail) {
    console.log('[playwright] aweme/detail JSON tertangkap');
    const extracted = extractFromAwemeDetail(chosenDetail);
    title = extracted.title;
    if (extracted.duration > 0) duration = extracted.duration;
    thumbnail = extracted.thumbnail;
    muxedCandidates = extracted.muxedCandidates;
    qualities = extracted.qualities;
    audioCandidates = extracted.audioCandidates;
  }

  networkVideos.sort((a, b) => b.size - a.size);
  networkAudios.sort((a, b) => b.size - a.size);
  const netVideoUrls = networkVideos.map((v) => v.url);
  const netAudioUrls = networkAudios.map((a) => a.url);

  if (domVideoSrc) {
    netVideoUrls.unshift(domVideoSrc);
  }
  audioCandidates = dedupeUrls([...audioCandidates, ...netAudioUrls]);

  if (qualities.length === 0 && netVideoUrls.length === 0) {
    throw new Error(
      'Playwright tidak menangkap stream Douyin (kemungkinan muncul captcha). Coba jalankan sekali dengan PLAYWRIGHT_HEADLESS=false npm run dev lalu selesaikan verifikasi di jendela browser.'
    );
  }

  const previewPool: string[] = [];
  for (const u of muxedCandidates) previewPool.push(u);

  const previewQualities = qualities.filter((q) => !q.isH265 && q.height <= 720);
  for (const q of previewQualities) {
    for (const u of q.urls) previewPool.push(u);
  }
  for (const q of qualities) {
    for (const u of q.urls) previewPool.push(u);
  }
  for (const u of netVideoUrls) previewPool.push(u);

  const uniquePreviewPool = dedupeUrls(previewPool);

  let streamUrl = '';
  let previewProbe: ProbeResult = {
    ok: false,
    duration: 0,
    width: 0,
    height: 0,
    hasVideo: false,
    hasAudio: false,
    error: '',
  };

  let probedCount = 0;
  for (const candidate of uniquePreviewPool) {
    if (probedCount >= 4) break;
    probedCount += 1;
    const probe = await probeMedia(candidate, httpHeaders, 12000);
    if (probe.ok && probe.hasVideo) {
      streamUrl = candidate;
      previewProbe = probe;
      break;
    }
  }

  if (!streamUrl && uniquePreviewPool[0]) {
    streamUrl = uniquePreviewPool[0];
  }

  if (previewProbe.duration > 0) {
    duration = previewProbe.duration;
  }

  let audioUrl = '';
  let finalHasAudio = previewProbe.hasAudio;

  if (!finalHasAudio && audioCandidates.length > 0) {
    audioUrl = await pickWorkingAudio(audioCandidates, streamUrl, httpHeaders);
    if (audioUrl) {
      finalHasAudio = true;
    }
  }

  if (qualities.length === 0 && streamUrl) {
    const h = previewProbe.height >= 144 ? previewProbe.height : 0;
    qualities = [
      {
        height: h > 0 ? h : 720,
        bitrate: 0,
        isH265: false,
        isDash: false,
        urls: dedupeUrls([streamUrl, ...netVideoUrls]).slice(0, 4),
      },
    ];
  }

  const resolutions = Array.from(
    new Set(qualities.map((q) => q.height).filter((h) => h >= 144))
  ).sort((a, b) => b - a);
  const defaultResolution = pickDefaultResolution(resolutions);

  const result: DouyinMediaResult = {
    title,
    duration,
    thumbnail,
    extractor: 'douyin-playwright',
    streamUrl,
    audioUrl,
    httpHeaders,
    audioHeaders: audioUrl ? httpHeaders : {},
    resolutions,
    defaultResolution,
    qualities,
    audioCandidates,
    hasAudio: finalHasAudio,
    fetchedAt: Date.now(),
  };

  douyinCache.set(inputUrl, result);
  console.log(
    '[playwright] siap: ' +
      title.slice(0, 40) +
      ' | durasi=' +
      String(duration) +
      's | audio=' +
      String(finalHasAudio) +
      ' | res=' +
      resolutions.join(',')
  );
  return result;
}

export async function resolveDouyinClip(
  inputUrl: string,
  requestedHeight: string
): Promise<ResolvedDouyinClip> {
  const cachedExisting = douyinCache.get(inputUrl);
  const isFresh =
    cachedExisting !== undefined && Date.now() - cachedExisting.fetchedAt < CACHE_TTL_MS;
  const media = isFresh
    ? cachedExisting
    : await extractDouyinWithPlaywright(inputUrl);

  const parsedHeight = Number(requestedHeight);
  const hasHeight =
    requestedHeight.length > 0 &&
    Number.isInteger(parsedHeight) &&
    parsedHeight >= 144 &&
    parsedHeight <= 4320;

  let chosenQuality: DouyinQuality | undefined;
  if (hasHeight) {
    chosenQuality = media.qualities.find((q) => q.height === parsedHeight);
    if (!chosenQuality) {
      chosenQuality = media.qualities.find((q) => q.height < parsedHeight);
    }
  }
  if (!chosenQuality) {
    chosenQuality = media.qualities[0];
  }

  const videoCandidates: string[] = [];
  if (chosenQuality) {
    for (const u of chosenQuality.urls) videoCandidates.push(u);
  }
  if (media.streamUrl) videoCandidates.push(media.streamUrl);

  const uniqueVideoCandidates = dedupeUrls(videoCandidates);
  let videoUrl = '';
  let videoHasAudio = false;

  let probedCount = 0;
  for (const candidate of uniqueVideoCandidates) {
    if (candidate === media.streamUrl && media.hasAudio && !media.audioUrl) {
      videoUrl = candidate;
      videoHasAudio = true;
      break;
    }
    if (probedCount >= 3) break;
    probedCount += 1;
    const probe = await probeMedia(candidate, media.httpHeaders, 12000);
    if (probe.ok && probe.hasVideo) {
      videoUrl = candidate;
      videoHasAudio = probe.hasAudio;
      break;
    }
  }

  if (!videoUrl) {
    throw new Error('URL stream Douyin tidak bisa dibuka (mungkin kedaluwarsa). Klik Load Video ulang.');
  }

  let audioUrl = '';
  if (!videoHasAudio) {
    if (media.audioUrl && media.audioUrl !== videoUrl) {
      audioUrl = media.audioUrl;
    } else {
      audioUrl = await pickWorkingAudio(media.audioCandidates, videoUrl, media.httpHeaders);
    }
  }

  return {
    videoUrl,
    videoHeaders: media.httpHeaders,
    audioUrl,
    audioHeaders: audioUrl ? media.httpHeaders : {},
    hasAudio: videoHasAudio ? true : Boolean(audioUrl),
  };
}
