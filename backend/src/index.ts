import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { cors } from 'hono/cors';
import { stream } from 'hono/streaming';
import { createReadStream } from 'node:fs';
import { z } from 'zod';
import { createClipFile, fetchVideoInfo, removeTempDir } from './ytdlp.js';

const app = new Hono();

app.use('/api/*', cors({ origin: 'http://localhost:3000' }));

const headerCache = new Map<string, Record<string, string>>();

const InfoSchema = z.object({
  url: z.string().url(),
});

app.post('/api/info', async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = InfoSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'URL tidak valid' }, 400);
  }

  try {
    const info = await fetchVideoInfo(parsed.data.url);
    if (info.streamUrl) {
      headerCache.set(info.streamUrl, info.httpHeaders);
    }
    if (info.audioUrl) {
      headerCache.set(info.audioUrl, info.audioHeaders);
    }
    return c.json({
      ...info,
      proxyUrl: info.streamUrl
        ? 'http://localhost:3001/api/proxy?url=' + encodeURIComponent(info.streamUrl)
        : '',
      proxyAudioUrl: info.audioUrl
        ? 'http://localhost:3001/api/proxy?url=' + encodeURIComponent(info.audioUrl)
        : '',
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Gagal mengambil info video';
    return c.json({ error: msg }, 500);
  }
});

app.get('/api/proxy', async (c) => {
  const targetUrl = c.req.query('url');
  if (!targetUrl) {
    return c.text('Missing url', 400);
  }

  const range = c.req.header('range');
  const cachedHeaders = headerCache.get(targetUrl) ?? {};
  const ua = cachedHeaders['User-Agent'] ? cachedHeaders['User-Agent'] : 'Mozilla/5.0';
  const reqHeaders: Record<string, string> = {
    'User-Agent': ua,
    ...(cachedHeaders['Referer'] ? { Referer: cachedHeaders['Referer'] } : {}),
    ...(cachedHeaders['Cookie'] ? { Cookie: cachedHeaders['Cookie'] } : {}),
    ...(range ? { Range: range } : {}),
  };

  try {
    const upstream = await fetch(targetUrl, { headers: reqHeaders });
    if (!upstream.ok && upstream.status !== 206) {
      console.error('[proxy]', upstream.status, targetUrl.slice(0, 80));
      return c.text('Upstream rejected stream', upstream.status === 403 ? 403 : 502);
    }

    const resHeaders = new Headers();
    const forwardHeaders = ['content-type', 'content-length', 'content-range', 'accept-ranges'];
    for (const h of forwardHeaders) {
      const val = upstream.headers.get(h);
      if (val) resHeaders.set(h, val);
    }

    return new Response(upstream.body, {
      status: upstream.status,
      headers: resHeaders,
    });
  } catch (err) {
    console.error('[proxy error]', err instanceof Error ? err.message : err);
    return c.text('Proxy fetch failed', 502);
  }
});

app.get('/api/download', async (c) => {
  const url = c.req.query('url');
  const start = c.req.query('start') ?? '0';
  const end = c.req.query('end');
  const height = c.req.query('height') ?? '';
  const audioParam = c.req.query('audio') ?? '1';
  const includeAudio = audioParam !== '0' && audioParam !== 'false';

  if (!url) {
    return c.json({ error: 'Parameter url, start, dan end wajib diisi' }, 400);
  }
  if (!end) {
    return c.json({ error: 'Parameter url, start, dan end wajib diisi' }, 400);
  }

  const parsedHeight = Number(height);
  const validHeight =
    height.length > 0 &&
    Number.isInteger(parsedHeight) &&
    parsedHeight >= 144 &&
    parsedHeight <= 4320
      ? String(parsedHeight)
      : '';

  try {
    const clip = await createClipFile(url, start, end, validHeight, includeAudio, c.req.raw.signal);
    const isMp4 = clip.filePath.toLowerCase().endsWith('.mp4');
    const resLabel = validHeight ? validHeight + 'p_' : '';
    const audioLabel = includeAudio ? '' : 'noaudio_';
    const filename = 'clip_' + resLabel + audioLabel + String(Date.now()) + (isMp4 ? '.mp4' : '.mkv');

    c.header('Content-Type', isMp4 ? 'video/mp4' : 'application/octet-stream');
    c.header('Content-Disposition', 'attachment; filename="' + filename + '"');
    c.header('Content-Length', String(clip.fileSize));

    return stream(c, async (s) => {
      let aborted = false;
      const fileStream = createReadStream(clip.filePath);

      s.onAbort(() => {
        aborted = true;
        fileStream.destroy();
      });

      try {
        for await (const chunk of fileStream) {
          if (aborted) break;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          await s.write(new Uint8Array(buf));
        }
      } catch (err) {
        if (!aborted) {
          console.error('[stream error]', err instanceof Error ? err.message : err);
        }
      } finally {
        fileStream.destroy();
        await removeTempDir(clip.tempDir);
      }
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Gagal membuat klip video';
    console.error('[download error]', msg);
    return c.json({ error: msg }, 500);
  }
});

const port = 3001;
console.log('Clipper backend running on http://localhost:' + String(port));
serve({ fetch: app.fetch, port });
