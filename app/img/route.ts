import { NextResponse } from 'next/server';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { imageHeaders } from '@/lib/img-cache';
import { createHash } from 'node:crypto';

/* ИНЦИДЕНТ 2026-10-15 (Netlify): статический `import sharp` ронял ВСЮ функцию
   /img на платформах, где нативный binary не попал в бандл (Netlify OpenNext:
   502 {"error":...}), и все постеры/кадры/персонажи падали в фолбэки (арт
   Ван-Писа / «шахматка»). Теперь sharp грузится лениво: нет бинаря — маршрут
   отвечает 302 на исходный URL CDN (CSP img-src https: это разрешает),
   картинки живут везде, просто без ресайза/webp. На Vercel/self-hosted, где
   sharp есть, поведение прежнее (транскод + кэш). */
let sharpMod: typeof import('sharp').default | null | undefined;
async function loadSharp(): Promise<typeof import('sharp').default | null> {
  if (sharpMod !== undefined) return sharpMod;
  try {
    sharpMod = (await import('sharp')).default;
  } catch {
    sharpMod = null;
  }
  return sharpMod;
}

const ALLOWED = ['s4.anilist.co', 'shikimori.one', 'img2.shikimori.io', 'shikimori.io', 'kodikstorage.com', 'cdn.myanimelist.net'];
/* S1.1 (аудит 28.09): на serverless кэш вариантов живёт в /tmp (единственная writable-директория
   Vercel), на self-hosted — как раньше в .cache/img. Кэш — best-effort: край Vercel всё равно держит
   immutable-ответ, транскод выполняется ~1 раз на вариант на регион. */
/* /tmp — единственная writable-директория serverless (Vercel И Netlify-функции
   Lambda); на self-hosted — как раньше .cache/img. */
const DIR =
  process.env.VERCEL || process.env.NETLIFY || process.env.AWS_LAMBDA_FUNCTION_NAME
    ? '/tmp/aninova-img'
    : path.join(process.cwd(), '.cache', 'img');
const MIN_W = 16;
const MAX_W = 3840;
/* Аудит 2026-10 (ТЗ 2.2.2): проверка Content-Type и потолок размера ответа.
   Раньше прокси транскодировал ЛЮБОЙ ответ разрешённого хоста: HTML-страница
   ошибки или огромный архив с s4.anilist.co попали бы в sharp и в /tmp-кэш. */
const MAX_UPSTREAM_BYTES = Number(process.env.IMG_PROXY_MAX_BYTES ?? 12 * 1024 * 1024);
const ALLOWED_UPSTREAM_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/gif', 'image/apng'];

export const runtime = 'nodejs';

type Fmt = 'avif' | 'webp' | 'jpeg' | 'orig';

/* P0 (Vercel, 2026-12): дедупликация одновременных одинаковых запросов варианта.
   Популярный постер/баннер на холодном крае приходит несколькими параллельными
   запросами (браузер + prefetch + краулеры) — раньше каждый инстанс заново тянул
   оригинал и запускал sharp. Теперь один in-process job на ключ url|fmt|w|q,
   остальные ждут его результат (Fluid Active CPU и Fast Origin Transfer ниже). */
type VariantOk = { buf: Buffer; type: string };
type VariantErr = { error: { status: number; body: Record<string, string> } };
const inflight = new Map<string, Promise<VariantOk | VariantErr>>();

/**
 * Image-proxy v2 (W7 + S1.1): постеры/баннеры/кадры идут через /img?url=…
 * Контракт ?url= сохранён (старые вызовы работают), добавлены:
 *   w  — целевая ширина в физ. px (ресайз, без увеличения маленьких);
 *   q  — качество 30–90 (дефолты: avif 62, webp/jpeg 70 — S3.2 по инсайту PSI «image delivery»);
 *   fmt=auto|avif|webp|jpeg|orig — формат (auto = négociation по Accept).
 * Байты РЕАЛЬНО транскодятся sharp'ом; Content-Type всегда соответствует содержимому
 * (фикс бага «jpeg-байты в .webp-файле с чужим MIME»).
 */
export async function GET(request: Request) {
  const response = await getImage(request);
  // Netlify's default Next.js cache key omits custom query parameters.
  // Every source and transform must have its own CDN entry, including redirects.
  response.headers.set('Netlify-Vary', 'query=url|w|q|fmt,header=Accept');
  return response;
}

async function getImage(request: Request) {
  const sp = new URL(request.url).searchParams;
  const url = sp.get('url');
  if (!url) return NextResponse.json({ error: 'url required' }, { status: 400 });
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return NextResponse.json({ error: 'bad url' }, { status: 400 });
  }
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || !ALLOWED.includes(parsed.hostname)) {
    return NextResponse.json({ error: 'host not allowed' }, { status: 403 });
  }

  /* Нет sharp (Netlify без external_node_modules и т.п.) — не ломаем картинку:
     302 на исходный URL разрешённого CDN. fmt=orig sharp не требует. */
  const fmtWanted = (sp.get('fmt') ?? 'auto').toLowerCase();
  if (fmtWanted !== 'orig' && !(await loadSharp())) {
    return NextResponse.redirect(parsed, {
      status: 302,
      headers: imageHeaders({ immutable: false }),
    });
  }

  const w = clampInt(sp.get('w'), MIN_W, MAX_W, 0);
  const q = clampInt(sp.get('q'), 30, 90, 0);
  const fmtParam = (sp.get('fmt') ?? 'auto').toLowerCase();
  const accept = request.headers.get('accept') ?? '';
  // auto → WebP (не AVIF): замеры 28.09 показали, что avif-энкод баннера ~3.4 с против ~90 мс
  // у webp при тех же ~66% экономии — на serverless это таймауты/холодные старты.
  // AVIF остаётся по явному fmt=avif.
  // S3.2: fallback для wildcard/пустого Accept (краулеры, curl) — тоже webp
  // (WebP в браузерах Baseline с 2020); раньше отдавался orig без ресайза (баннер 349 КБ).
  // Явный jpeg-only Accept (без wildcard и webp) → jpeg; прочий экзотический Accept → orig.
  const fmt: Fmt =
    fmtParam === 'avif' || fmtParam === 'webp' || fmtParam === 'jpeg' || fmtParam === 'orig'
      ? fmtParam
      : accept.includes('image/webp') ||
          accept.includes('*/*') ||
          accept === '' ||
          !accept.includes('image/')
        ? 'webp'
        : accept.includes('image/jpeg')
          ? 'jpeg'
          : 'orig';

  const key = createHash('sha1').update(`${url}|${fmt}|${w}|${q}`).digest('hex');
  /* Аудит 30.09 (P2-14): раньше файл читали по расширению из ЗАПРОШЕННОГО fmt,
     а писали по расширению из РЕАЛЬНОГО outType — при transcoding-fallback
     (passthrough оригинала) кэш никогда не находился: повторный транскод на каждый
     запрос + мусорные файлы. Теперь перебираем возможные расширения ключа. */
  const hit = await readCache(key);
  if (hit) {
    return respond(hit.buf, mimeForExt(hit.ext), fmtParam === 'auto' || !sp.has('fmt'));
  }

  let job = inflight.get(key);
  if (!job) {
    job = produceVariant(key, parsed, fmt, w, q).finally(() => {
      inflight.delete(key);
    });
    inflight.set(key, job);
  }
  const result = await job;
  if ('error' in result) return NextResponse.json(result.error.body, { status: result.error.status });
  return respond(result.buf, result.type, fmtParam === 'auto' || !sp.has('fmt'));
}

/** Скачивает оригинал, транскодирует и кладёт вариант в /tmp-кэш. Ошибки — данными,
 *  чтобы один и тот же результат могли безопасно получить несколько ожидающих запросов. */
async function produceVariant(key: string, parsed: URL, fmt: Fmt, w: number, q: number): Promise<VariantOk | VariantErr> {
  let up: Response;
  try {
    up = await fetchAllowed(parsed);
  } catch {
    return { error: { status: 504, body: { error: 'upstream timeout' } } };
  }
  if (!up.ok) return { error: { status: 502, body: { error: 'upstream ' + up.status } } };
  const upstreamType = (up.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase() || guessMime(parsed.pathname);
  /* Только изображения: иначе 400 (не 502) — клиент понял, что запросил не картинку. */
  if (!upstreamType.startsWith('image/') || !ALLOWED_UPSTREAM_TYPES.includes(upstreamType)) {
    return { error: { status: 415, body: { error: 'not an image' } } };
  }
  const declared = Number(up.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_UPSTREAM_BYTES) {
    return { error: { status: 413, body: { error: 'image too large' } } };
  }
  const buf = Buffer.from(await up.arrayBuffer());
  if (buf.length > MAX_UPSTREAM_BYTES) {
    return { error: { status: 413, body: { error: 'image too large' } } };
  }

  let outBuf = buf;
  let outType = upstreamType;
  if (fmt !== 'orig' && buf.length > 0) {
    try {
      const img = (await loadSharp())!(buf, { failOn: 'none' });
      const meta = await img.metadata();
      const animated = (meta.pages ?? 1) > 1; // gif/анимированный webp — passthrough
      if (!animated) {
        let p = img.rotate(); // EXIF-ориентация
        if (w) p = p.resize({ width: w, withoutEnlargement: true });
        if (fmt === 'avif') {
          outBuf = await p.avif({ quality: Math.min(q || 62, 68), effort: 4 }).toBuffer();
          outType = 'image/avif';
        } else if (fmt === 'webp') {
          outBuf = await p.webp({ quality: q || 70 }).toBuffer();
          outType = 'image/webp';
        } else {
          if (meta.hasAlpha) p = p.flatten({ background: '#0b0d11' });
          outBuf = await p.jpeg({ quality: q || 70, mozjpeg: true }).toBuffer();
          outType = 'image/jpeg';
        }
        // Транскод оказался не в пользу (мелкий/уже сжатый оригинал) — отдаём оригинал.
        if (outBuf.length >= buf.length) {
          outBuf = buf;
          outType = upstreamType;
        }
      }
    } catch {
      outBuf = buf;
      outType = upstreamType; // битый/неподдерживаемый файл — passthrough
    }
  }

  const storeExt = outType === 'image/avif' ? '.avif' : outType === 'image/webp' ? '.webp' : outType === 'image/png' ? '.png' : '.jpg';
  void persist(path.join(DIR, key + storeExt), outBuf);
  return { buf: outBuf, type: outType };
}

function respond(body: Buffer, contentType: string, vary: boolean): Response {
  /* Инцидент 2026-11-17: картинки вообще не кэшировались на CDN (`X-Vercel-Cache:
     MISS`, `Age: 0` на каждом постере), поэтому 26 картинок на странице тайтла =
     26 вызовов функции. Заголовки вынесены в lib/img-cache.ts: `s-maxage` для
     self-hosted/Netlify + `CDN-Cache-Control` для CDN-слоя Vercel. */
  const headers: Record<string, string> = {
    'Content-Type': contentType,
    ...imageHeaders({ vary }),
  };
  // Uint8Array-обёртка: Buffer<ArrayBufferLike> из @types/node 22 не матчится с BodyInit напрямую
  return new Response(new Uint8Array(body), { headers });
}

/* Аудит 30.09 (P1, img-proxy): редиректы раньше следовались автоматически —
   при внешнем редиректе с разрешённого CDN запрос ушёл бы на произвольный хост
   (SSRF-расширение allowlist). Теперь редиректы MANUAL: каждый Location снова
   проверяется по протоколу и allowlist, максимум 3 хопа. */
async function fetchAllowed(start: URL): Promise<Response> {
  const headers = { 'User-Agent': 'Mozilla/5.0 (AniNova image proxy)', Accept: 'image/*,*/*;q=0.8' };
  let url = start;
  for (let hop = 0; hop < 3; hop++) {
    const r = await fetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(9000) });
    if (r.status < 300 || r.status >= 400) return r;
    const loc = r.headers.get('location');
    if (!loc) return r;
    const next = new URL(loc, url);
    if ((next.protocol !== 'https:' && next.protocol !== 'http:') || !ALLOWED.includes(next.hostname)) {
      return new Response('redirect host not allowed', { status: 403 });
    }
    url = next;
  }
  return new Response('too many redirects', { status: 508 });
}

function mimeForExt(ext: string): string {
  if (ext === '.avif') return 'image/avif';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.png') return 'image/png';
  return 'image/jpeg';
}

/** Поиск кэша по ключу: расширение файла определяется тем, что РЕАЛЬНО записали
 *  (транскод мог откатиться на оригинал) — перебираем варианты. */
async function readCache(key: string): Promise<{ buf: Buffer; ext: string } | null> {
  for (const ext of ['.webp', '.avif', '.jpg', '.png']) {
    try {
      return { buf: await fs.readFile(path.join(DIR, key + ext)), ext };
    } catch {}
  }
  return null;
}

function guessMime(pathname: string): string {
  if (pathname.endsWith('.png')) return 'image/png';
  if (pathname.endsWith('.webp')) return 'image/webp';
  if (pathname.endsWith('.avif')) return 'image/avif';
  if (pathname.endsWith('.gif')) return 'image/gif';
  return 'image/jpeg';
}

function clampInt(raw: string | null, min: number, max: number, dflt: number): number {
  if (!raw) return dflt;
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) return dflt;
  return Math.min(Math.max(n, min), max);
}

/* Кэш-запись + периодическая чистка /tmp (только serverless: файлы старше 12 ч;
   на self-hosted FS-кэш долговременный, как прежде). */
let reqCount = 0;
async function persist(file: string, buf: Buffer): Promise<void> {
  try {
    await fs.mkdir(DIR, { recursive: true });
    await fs.writeFile(file, buf);
  } catch {}
  if (!process.env.VERCEL || ++reqCount % 64 !== 0) return;
  try {
    const now = Date.now();
    const files = await fs.readdir(DIR);
    await Promise.all(
      files.slice(0, 400).map(async (f) => {
        const fp = path.join(DIR, f);
        try {
          const st = await fs.stat(fp);
          if (now - st.mtimeMs > 12 * 3600 * 1000) await fs.unlink(fp);
        } catch {}
      }),
    );
  } catch {}
}
