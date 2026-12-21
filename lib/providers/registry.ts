import type { EpisodeSource, EpisodeSources, ProviderContext, ResolveOutcome } from './types';
import type { ProviderRunReport } from './status';
import { providerReport, sanitizeProviderError } from './status';
import { getProvidersConfig } from '@/lib/config/providers.config';
import { cacheGet, cacheSet, cacheKey, isDirectProviderSource } from './cache';
import { providerLabel } from './bridge';
import { resolveKodik } from './providers/kodik';
import { resolveCvh } from './providers/cvh';
import { cvhTitleMatchesEmbed, resolveCvhDirectSource } from './cvh-direct';
import { resolveAniboom } from './providers/aniboom';
import { demoSources, DEMO_SKIP } from './providers/demo';
import { synthesizeEpisode } from './synthesize';
import { dbEpisodeSources } from '@/lib/episode-sources';
import { metrics, metricLatency, metricErrorBump, sendTgAlert } from '@/lib/metrics';
import { promises as fs } from 'node:fs';
import { log } from '@/lib/logger';
import { readFileSync, statSync } from 'node:fs';

/** Ручные источники модератора: lib/data/manual-sources.json
    формат: { "<slug>": { "<episode>": [ { label, embedUrl?, files?: [{quality,url,type}], providerId? } ] } }
    Аудит 30.09 (P2-20): файл читался СИНХРОННО на каждый резолв серии (блокировка
    event-loop на горячем пути) — теперь mtime-кэш, как у titles.json. */
const MANUAL_FILE = 'lib/data/manual-sources.json';
let manualCache: { mtime: number; data: Record<string, Record<string, Array<Record<string, unknown>>>> } | null = null;
function manualData(): Record<string, Record<string, Array<Record<string, unknown>>>> {
  try {
    const mtime = statSync(MANUAL_FILE).mtimeMs;
    if (manualCache && manualCache.mtime === mtime) return manualCache.data;
    const data = JSON.parse(readFileSync(MANUAL_FILE, 'utf8')) as Record<string, Record<string, Array<Record<string, unknown>>>>;
    manualCache = { mtime, data };
    return data;
  } catch {
    return {};
  }
}
function manualSources(slug: string, episode: number): EpisodeSource[] {
  try {
    const raw = manualData();
    const list = raw?.[slug]?.[String(episode)] ?? [];
    return list.map((m, i) => ({
      id: `manual:${slug}:${episode}:${i}`,
      label: String(m.label ?? `Ручной источник ${i + 1}`),
      providerId: String(m.providerId ?? 'manual'),
      providerName: 'Ручной источник',
      kind: m.embedUrl ? 'embed' : 'file',
      embedUrl: m.embedUrl as string | undefined,
      files: m.files as EpisodeSource['files'],
      voice: 'voice',
    })) as EpisodeSource[];
  } catch {
    return [];
  }
}

let errLogAt = 0;
async function logProviderErrors(slug: string, episode: number, errors: Record<string, string>) {
  const now = Date.now();
  if (now - errLogAt < 5000) return;
  errLogAt = now;
  try {
    await fs.mkdir('.cache', { recursive: true });
    await fs.appendFile('.cache/provider-errors.jsonl', JSON.stringify({ at: now, slug, episode, errors }) + '\n');
    log('warn', 'provider errors', { slug, episode, errors });
  } catch {}
}

export { providersWithAvailability, PROVIDERS, PROVIDER_IDS, demoStream, INTRO_WINDOW } from './registry-meta';
export { cacheStats, cacheKey } from './cache';
export { bridgeHealth } from './bridge';
export type { EpisodeSource, EpisodeSources, ProviderContext, ProviderMeta, SkipWindow, StreamFile } from './types';

type Resolver = (ctx: ProviderContext) => Promise<ResolveOutcome>;

const RESOLVERS: Record<string, Resolver> = {
  kodik: resolveKodik,
  cvh: resolveCvh,
  aniboom: resolveAniboom,
};

/** Таймаут резолва по провайдеру: bridge-таймаут + 500 мс grace, чтобы bridge успел ответить сам. */
function timeoutFor(id: string): number {
  const cfg = getProvidersConfig();
  /* Без bridge CVH ищется напрямую: playlist + до четырёх video-запросов.
     6.5 секунды мало для холодного запроса, поэтому даём direct-ветке 10 с. */
  if (id === 'cvh' && !cfg.bridges.multiplayer.url) {
    return Math.max(cfg.providerTimeoutMs, 10_000);
  }
  if (id === 'kodik' && cfg.bridges.multiplayer.url && !cfg.bridges.kodik.url) {
    return Math.max(cfg.providerTimeoutMs, cfg.bridges.multiplayer.timeoutMs + 500);
  }
  const base = id === 'kodik' ? cfg.bridges.kodik.timeoutMs : cfg.bridges.multiplayer.timeoutMs;
  return Math.max(cfg.providerTimeoutMs, base + 500);
}

function providerAvailability(ctx: ProviderContext): Array<{ id: string; available: boolean; reason?: string }> {
  const cfg = getProvidersConfig();
  const bridge = Boolean(cfg.bridges.multiplayer.url);
  const kodik = Boolean(cfg.bridges.kodik.url || bridge || (cfg.kodik.enabled && cfg.kodik.token));
  const cvh = bridge || Boolean(ctx.shikimoriId && process.env.CVH_DIRECT_DISCOVERY !== '0');
  const kodikReason = !cfg.kodik.enabled && !bridge ? 'provider_disabled' : !cfg.kodik.token && !bridge ? 'token_missing' : 'bridge_not_configured';
  return [
    { id: 'kodik', available: kodik, ...(kodik ? {} : { reason: kodikReason }) },
    { id: 'cvh', available: cvh, ...(cvh ? {} : { reason: ctx.shikimoriId ? 'provider_disabled' : 'no_shikimori_id' }) },
    { id: 'aniboom', available: bridge, ...(bridge ? {} : { reason: 'bridge_not_configured' }) },
  ];
}

/**
 * Provider Registry: единая точка входа для фронта.
 *   GET /api/providers/[slug]/[episode] → EpisodeSources
 * Схема оригинала: cache-first → bridge (kodik / multi-player) → merge озвучек
 * в единый список источников; demo добавляется как офлайн-база.
 * Все настроенные плееры ищутся параллельно; сбой одного не отменяет остальные.
 */
const EMPTY_PROVIDER_RETRY_MS = 10 * 60 * 1000;
const ERROR_PROVIDER_RETRY_MS = 45 * 1000;

/** Защита от повторных запросов к пустому/падающему провайдеру на одном процессе. */
const providerRetryAfter = new Map<string, number>();

function providerRetryKey(key: string, id: string): string {
  return `${key}:${id}`;
}

function rememberProviderRetry(key: string, until: number): void {
  /* Ограничиваем вспомогательную память при большой гидрации каталога. */
  if (providerRetryAfter.size >= 10_000) {
    const now = Date.now();
    for (const [entryKey, expiresAt] of providerRetryAfter) {
      if (expiresAt <= now) providerRetryAfter.delete(entryKey);
    }
    while (providerRetryAfter.size >= 10_000) {
      const first = providerRetryAfter.keys().next();
      if (first.done) break;
      providerRetryAfter.delete(first.value);
    }
  }
  providerRetryAfter.set(key, until);
}

function hasUsableProviderSource(
  sources: EpisodeSource[],
  providerId: string,
  ctx: ProviderContext,
): boolean {
  return sources.some((source) =>
    source.providerId === providerId &&
    isDirectProviderSource(source) &&
    (!ctx.preferFiles || (source.kind === 'file' && (source.files?.length ?? 0) > 0)),
  );
}

function isTransientProviderError(error: string | undefined): boolean {
  if (!error) return false;
  /* Явное отсутствие материала — негативный результат; всё остальное считаем временной ошибкой. */
  return !/not found|no voices|no sources|no source|no material|no episodes|ambiguous exact title|title year mismatch|не найден|нет источников|нет источника|нет ссылок|нет голосов|нет голоса/i.test(error);
}

function shouldResolveProvider(
  id: string,
  key: string,
  base: EpisodeSources | null,
  ctx: ProviderContext,
  forceLive: boolean,
): boolean {
  if (forceLive) return true;
  if (base && hasUsableProviderSource(base.sources, id, ctx)) return false;
  const persistedUntil = base?.providerChecks?.[id] ?? 0;
  const memoryUntil = providerRetryAfter.get(providerRetryKey(key, id)) ?? 0;
  return Math.max(persistedUntil, memoryUntil) <= Date.now();
}

async function runProviderQueries(
  ids: string[],
  ctx: ProviderContext,
): Promise<Array<{ id: string; outcome: ResolveOutcome; durationMs: number }>> {
  return Promise.all(ids.map(async (id) => {
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<ResolveOutcome>((resolve) => {
      timer = setTimeout(() => resolve({ sources: [], error: 'timeout' }), timeoutFor(id));
    });
    try {
      const outcome = await Promise.race([
        RESOLVERS[id](ctx).catch((e) => ({
          sources: [],
          error: e instanceof Error ? e.message : String(e),
        }) as ResolveOutcome),
        timeout,
      ]);
      return { id, outcome, durationMs: Date.now() - started };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }));
}

/**
 * Единый поиск по всем активным провайдерам.
 * Cache-first, но кэш одного плеера больше не блокирует поиск остальных:
 * недостающие провайдеры запрашиваются параллельно и добавляются в общий список.
 * Отрицательные результаты имеют TTL, чтобы не дергать недоступные источники на каждом просмотре.
 */
export async function resolveEpisodeSources(
  ctx: ProviderContext,
  options: { liveOnly?: boolean; providerIds?: string[] } = {},
): Promise<EpisodeSources> {
  const key = cacheKey(ctx.slug, ctx.episode);

  /* 0) ручные источники модератора — приоритет над всем */
  const manual = manualSources(ctx.slug, ctx.episode);
  if (manual.length) return withDemo({ sources: manual, sourcesUsed: ['manual'], fromCache: false }, ctx);

  const t0 = Date.now();

  /* 1) Горячий кэш (Upstash Redis). В liveOnly режиме пропускаем его полностью.
     Задача 4 аудита: в production это ЕДИНСТВЕННЫЙ кэш — файловая ветка отключена
     в lib/providers/cache.ts, поэтому cacheGet() там возвращает null, если Redis
     не настроен, и резолв идёт дальше в БД, а не в чтение 97,6 МБ JSON. */
  const cached = options.liveOnly ? null : await cacheGet(key);
  const cachedHasFiles = Boolean(
    cached?.sources.some((s) => s.kind === 'file' && (s.files?.length ?? 0) > 0),
  );
  const cacheUsable = Boolean(
    cached?.sources.length && (!ctx.preferFiles || cachedHasFiles),
  );
  let base = cacheUsable ? cached : null;
  let dbLoaded = false;
  const forceLive = Boolean(options.liveOnly || (ctx.preferFiles && !cacheUsable));

  if (base) metrics.cacheHit++;
  else metrics.cacheMiss++;

  /* 1.5) Реестр источников из БД (ТЗ 1.6.2, задача 4): порядок по ТЗ —
     Redis hot-cache → Supabase → честное «источников нет». На Vercel нет bridge,
     а прямой резолв Kodik с дата-центр IP отвечает 401, поэтому достоверные данные
     только те, что заранее собрал воркер scripts/sync-sources.mjs.
     liveOnly (bulk-backfill) БД намеренно пропускает: ему нужны живые ответы. */
  if (!options.liveOnly && ctx.animeId) {
    const fromDb = await dbEpisodeSources(ctx.animeId, ctx.episode);
    if (fromDb?.sources.length) {
      /* Supabase is the source of truth for imported rows. Merge it with any
         already-hydrated hot cache, but do not UPSERT rows that were just read back
         from the same database: that creates write traffic on every player request.
         Template-based CVH/AniBoom remain marked synthesized in the response. */
      const merged = dedupe([...(base?.sources ?? []), ...fromDb.sources]);
      dbLoaded = true;
      base = {
        ...fromDb,
        ...(base ?? {}),
        sources: merged,
        sourcesUsed: [...new Set(merged.filter(isDirectProviderSource).map((source) => source.providerId))],
        /* DB — тоже кэш: ответ можно отдать с s-maxage, но только пока в нём нет
           подписанных direct-HLS URL (их withCvhDirectSources помечает fromCache=false). */
        fromCache: true,
        cachedAt: base?.cachedAt ?? Date.now(),
      };
    }
  }

  /* 2) Резолверы запускаются одновременно. Наличие Kodik в кэше не отключает CVH/AniBoom. */
  const availability = providerAvailability(ctx);
  const enabledIds = availability.filter((item) => item.available).map((item) => item.id);
  const requestedIds = options.providerIds ? new Set(options.providerIds) : null;
  const ids = enabledIds
    .filter((id) => !requestedIds || requestedIds.has(id))
    .filter((id) => shouldResolveProvider(id, key, base, ctx, forceLive));

  if (!ids.length && base) {
    metricLatency(Date.now() - t0);
    const enriched = await withCvhDirectSources({
      ...base,
      fromCache: true,
      cachedAt: base.cachedAt ?? Date.now(),
    }, ctx);
    /* Кэш не опрашивал провайдеров, но источники в нём уже есть: нельзя
       показывать все статусы skipped, иначе found-vs-saved диагностика врёт. */
    const reports: ProviderRunReport[] = availability.map((item) => {
      if (!item.available) return { id: item.id, status: 'disabled', sources: 0, durationMs: 0, reason: item.reason };
      const sources = enriched.sources.filter((source) => source.providerId === item.id && isDirectProviderSource(source)).length;
      return sources > 0
        ? { id: item.id, status: 'success', sources, durationMs: 0, reason: 'cache_hit' }
        : { id: item.id, status: 'skipped', sources: 0, durationMs: 0, reason: 'cache_hit_no_sources' };
    });
    return withDemo({ ...enriched, providerReports: reports }, ctx);
  }

  const outcomes = await runProviderQueries(ids, ctx);
  const checks: Record<string, number> = { ...(base?.providerChecks ?? {}) };
  const errors: Record<string, string> = {};
  const reportsById = new Map<string, ProviderRunReport>();
  const liveSources: EpisodeSource[] = [];
  let skip = base?.skip;

  for (const { id, outcome, durationMs } of outcomes) {
    const providerSources = outcome.sources.filter((source) =>
      source.providerId === id && isDirectProviderSource(source),
    );
    reportsById.set(id, providerReport(id, outcome, providerSources.length, durationMs));
    if (providerSources.length) {
      metrics.liveOk++;
      delete checks[id];
      if (!forceLive) providerRetryAfter.delete(providerRetryKey(key, id));
    } else {
      metrics.liveFail++;
      if (outcome.error) errors[id] = sanitizeProviderError(outcome.error);
      if (!forceLive) {
        const retryAt = Date.now() + (
          isTransientProviderError(outcome.error)
            ? ERROR_PROVIDER_RETRY_MS
            : EMPTY_PROVIDER_RETRY_MS
        );
        checks[id] = retryAt;
        rememberProviderRetry(providerRetryKey(key, id), retryAt);
      }
    }
    liveSources.push(...providerSources);
    skip = skip ?? outcome.skip;
  }

  const oldSources = base?.sources ?? [];
  const merged = dedupe([...oldSources, ...liveSources]);
  const providersUsed = [...new Set(merged.filter(isDirectProviderSource).map((source) => source.providerId))];

  const providerReports: ProviderRunReport[] = availability.map((item) => {
    if (!item.available) return { id: item.id, status: 'disabled', sources: 0, durationMs: 0, reason: item.reason };
    const queried = reportsById.get(item.id);
    if (queried) return queried;
    /* Провайдер не опрашивался (кэш/backoff), но его источники уже в merged.
       Не показываем skipped, если источник реально есть. */
    const cachedSources = merged.filter((source) => source.providerId === item.id && isDirectProviderSource(source)).length;
    return cachedSources > 0
      ? { id: item.id, status: 'success', sources: cachedSources, durationMs: 0, reason: 'cache_hit' }
      : { id: item.id, status: 'skipped', sources: 0, durationMs: 0, reason: 'not_queried_cache_or_retry' };
  });

  const result: EpisodeSources = {
    sources: merged,
    sourcesUsed: providersUsed,
    /* Если база уже дала строки, ответ остаётся кэшируемым даже при неудачном
       live-дозапросе провайдеров. Direct-HLS ниже всё равно выставит false. */
    fromCache: Boolean(base && (dbLoaded || ids.length === 0)),
    cachedAt: base?.cachedAt,
    skip,
    errors: Object.keys(errors).length ? errors : undefined,
    providerChecks: Object.keys(checks).length ? checks : undefined,
    providerReports,
  };

  if (Object.keys(errors).length) {
    void logProviderErrors(ctx.slug, ctx.episode, errors);
    if (metricErrorBump()) {
      void sendTgAlert(`⚠ AniNova: 20+ ошибок парсеров за час (последняя: ${ctx.slug} ep${ctx.episode} ${JSON.stringify(errors).slice(0, 120)})`);
    }
  }
  metricLatency(Date.now() - t0);

  /* 3) Если новых прямых источников нет — синтез/подбор как последний fallback.
     ТЗ 1.6.4: это НЕ источник (URL собран по шаблону или подобран пулом озвучек и
     никогда не проверялся), поэтому на проде по умолчанию выключен: плеер честно
     показывает «Источников пока нет» вместо десятка нерабочих кнопок. */
  if (!merged.length && !options.liveOnly && getProvidersConfig().unverifiedFallback) {
    const synth = await synthesizeEpisode(ctx);
    if (synth?.sources.length) {
      if (synth.sources.some((source) => source.guessed)) metrics.guess++;
      else metrics.synth++;
      return withDemo(synth, ctx);
    }
  }

  /* 4) Сохраняем объединённый список + короткие retry-окна недоступных провайдеров. */
  if (merged.length) await cacheSet(key, result);
  else metrics.demo++;

  const enriched = await withCvhDirectSources(result, ctx);
  return withDemo(enriched, ctx);
}

async function withCvhDirectSources(
  result: EpisodeSources,
  ctx: ProviderContext,
): Promise<EpisodeSources> {
  const templates = result.sources
    .filter((source) => source.providerId === 'cvh' && source.kind === 'embed' && source.embedUrl)
    .slice(0, 4);
  if (!templates.length) return result;

  const expectedTitles = [ctx.title, ctx.originalTitle, ctx.slug];
  const titleMatches = await Promise.all(
    templates.map((source) => cvhTitleMatchesEmbed(source.embedUrl!, expectedTitles)),
  );
  const mismatchedIds = new Set(
    templates.filter((_, index) => titleMatches[index] === false).map((source) => source.id),
  );
  const trustedTemplates = templates.filter((_, index) => titleMatches[index] !== false);
  const resolved = await Promise.all(
    trustedTemplates.map((source) =>
      resolveCvhDirectSource(source, ctx.episode, expectedTitles).catch(() => null),
    ),
  );
  const direct = resolved.filter((source): source is EpisodeSource => source !== null);

  // Never expose a CVH ID whose own playlist names a different anime.
  const safeBaseSources = result.sources.filter((source) => !mismatchedIds.has(source.id));
  if (!direct.length && safeBaseSources.length === result.sources.length) return result;

  // Signed CVH URLs are short-lived: expose them to this response only.
  // cacheSet above persists stable iframe templates, never these stream URLs.
  const directBaseIds = new Set(direct.map((source) => source.id.replace(/:direct$/, '')));
  const fallbacks = safeBaseSources.map((source) =>
    directBaseIds.has(source.id) && source.kind === 'embed'
      ? { ...source, label: `${source.label} · iframe` }
      : source,
  );
  const sources = dedupe([...direct, ...fallbacks]);
  return {
    ...result,
    sources,
    sourcesUsed: [...new Set(sources.filter(isDirectProviderSource).map((source) => source.providerId))],
    fromCache: false,
  };
}

function dedupe(sources: EpisodeSource[]): EpisodeSource[] {
  const seen = new Set<string>();
  return sources.filter((source) => {
    /* Один URL у разных плееров не скрывает альтернативный источник. */
    const target = source.embedUrl ?? source.files?.[0]?.url ?? source.id;
    const key = `${source.providerId}:${target}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Demo-источник в конце списка — фолбэк плеера, но ТОЛЬКО если демо включено.
 *
 *  Аудит 2026-10 (ТЗ 1.6.3): прежняя проверка `!cfg.demo.listed && result.sources.length`
 *  означала, что при пустом списке источников демо-поток добавлялся всегда — даже с
 *  DEMO_PROVIDER_ENABLED=0. На проде пользователь нажимал «Смотреть» и получал
 *  Big Buck Bunny вместо аниме. Теперь флаг выключает демо полностью. */
function withDemo(result: EpisodeSources, ctx: ProviderContext): EpisodeSources {
  const cfg = getProvidersConfig();
  if (!cfg.demo.listed) return result;
  if (result.sources.some((s) => s.providerId === 'demo')) return result;
  return {
    ...result,
    sources: [...result.sources, ...demoSources(ctx)],
    skip: result.skip ?? DEMO_SKIP,
  };
}

export function contextFromTitle(
  title: {
    slug: string;
    anilistId: number;
    malId?: number | null;
    shikimori?: { id: number } | null;
    ru: string;
    romaji: string;
    year: number;
    type: string;
    episodes: number | null;
  },
  episode: number,
): ProviderContext {
  return {
    slug: title.slug,
    anilistId: title.anilistId,
    animeId: title.anilistId,
    malId: title.malId,
    shikimoriId: title.shikimori?.id,
    title: title.ru,
    originalTitle: title.romaji,
    year: title.year,
    format: title.type,
    /* ТЗ 1.2: episodes может быть null (итог не объявлен) — провайдеру достаточно 0,
       поиск идёт по id/названию, а не по числу серий. */
    episodesCount: title.episodes ?? 0,
    isAdult: false,
    episode,
    totalEpisodes: title.episodes ?? 0,
  };
}

export { providerLabel };
