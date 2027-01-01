/**
 * Название серии для UI: реальное из источника (таблица `episodes` / `episodeNames`),
 * иначе русское «Серия N». Раньше везде было «Episode N» — англицизм без данных (ТЗ 1.3).
 */
export function episodeName(names: Record<string, string> | undefined, ep: number): string {
  const real = names ? names[String(ep)] : undefined;
  return real && real.trim() ? real.trim() : `Серия ${ep}`;
}
