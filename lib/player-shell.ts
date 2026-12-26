/**
 * Чистые помощники плеера (P3, GB-06/GB-07).
 * Вынесены из PlayerShell.tsx, чтобы правила переключения качества/источников
 * и восстановления позиции были покрыты юнит-тестами без DOM.
 */

/** Сколько ждём onLoad встроенного iframe, прежде чем считать источник зависшим. */
export const EMBED_LOAD_TIMEOUT_MS = 15_000;

/**
 * Нужно ли восстанавливать позицию после смены источника/качества:
 * только если сохранили больше 5 секунд и до конца ещё остаётся >10 секунд
 * (иначе зритель почти досмотрел — возврат к концу бессмысленен).
 */
export function canRestorePosition(savedSeconds: number, duration: number): boolean {
  if (!Number.isFinite(savedSeconds) || !Number.isFinite(duration)) return false;
  return savedSeconds > 5 && savedSeconds < duration - 10;
}

/** Позиция, которую нужно запомнить перед сменой озвучки/качества/источника. */
export function capturePlaybackPosition(video: { currentTime?: number } | null | undefined): number {
  const t = video?.currentTime ?? 0;
  return Number.isFinite(t) && t > 0 ? t : 0;
}
