import type { EpisodeSource, ProviderContext, ResolveOutcome } from '../types';
import { bridgeResolve } from '../bridge';
import { getProvidersConfig } from '@/lib/config/providers.config';
import { providerLabel } from '../bridge';

/**
 * Kodik: ОСНОВНОЙ путь — локальный Python-bridge (anime-parsers,
 * KodikParser(token=None), with_episodes=true, поиск КОНКРЕТНОЙ серии,
 * episode-specific embed /seria/…). Запасной путь — прямой kodikwrapper
 * (если bridge выключен, но токен жив): файлы HLS или embed-фолбэк.
 */
export async function resolveKodik(ctx: ProviderContext): Promise<ResolveOutcome> {
  const cfg = getProvidersConfig();
  const errors: string[] = [];

  if (cfg.bridges.kodik.url) {
    const result = await bridgeResolve(
      { baseUrl: cfg.bridges.kodik.url, baseUrls: cfg.bridges.kodik.urls, timeoutMs: cfg.bridges.kodik.timeoutMs },
      'kodik',
      ctx,
    );
    if (result.sources.length) return { sources: result.sources };
    if (result.error) errors.push(result.error);
  }

  /* AnimeParsers / AnimegoParser.get_voices() exposes provider-specific Kodik embeds.
     This path does not require the separate Kodik API token. */
  if (cfg.bridges.multiplayer?.url) {
    const result = await bridgeResolve(
      { baseUrl: cfg.bridges.multiplayer.url, baseUrls: cfg.bridges.multiplayer.urls, timeoutMs: cfg.bridges.multiplayer.timeoutMs },
      'kodik',
      ctx,
    );
    if (result.sources.length) return { sources: result.sources };
    if (result.error) errors.push(result.error);
  }

  /* Direct Kodik API is only a final fallback when a token was explicitly configured. */
  if (cfg.kodik.enabled && cfg.kodik.token) {
    const { resolveKodikDirect } = await import('../kodik-direct');
    const direct = await resolveKodikDirect(ctx);
    if (direct.sources.length) return direct;
    if (direct.error) errors.push(direct.error);
  }

  return {
    sources: [],
    error: errors.length ? errors.join('; ') : 'Kodik: источники не найдены',
  };
}



/** Превращает прямой резолв kodikwrapper в EpisodeSource (озвучка + файлы/embed). */
export function directToSource(opts: {
  translation?: string | null;
  translationId?: string;
  files?: EpisodeSource['files'];
  embedUrl?: string;
}): EpisodeSource | null {
  if (!opts.files?.length && !opts.embedUrl) return null;
  const label = opts.translation ?? 'Оригинал';
  return {
    id: `kodik:${opts.translationId ?? label}:${opts.embedUrl ?? opts.files?.[0]?.url ?? ''}`.slice(0, 160),
    label,
    providerId: 'kodik',
    providerName: providerLabel('kodik'),
    kind: opts.files?.length ? 'file' : 'embed',
    embedUrl: opts.embedUrl,
    files: opts.files,
    translationId: opts.translationId,
    voice: 'voice',
  };
}
