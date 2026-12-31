/**
 * Единая политика ISR и data-кэша (P0: инцидент Vercel ISR Writes, 2026-12).
 *
 * Правило Next.js: эффективный интервал ISR-страницы = min(export const revalidate
 * маршрута, все next.revalidate у fetch, выполненных во время рендера). Поэтому
 * короткий fetch (300–600 с) внутри страницы с revalidate = 86400 незаметно
 * превращал её в 5–10-минутную: каждые 5–10 минут Vercel перезаписывал HTML и RSC
 * (ISR Write Units + Fluid Active CPU + Fast Origin Transfer).
 *
 * Здесь собраны интервалы в одном месте, чтобы data-кэш никогда не опускался ниже
 * намеренного интервала страницы. export const revalidate в page.tsx обязан быть
 * числовым литералом (Next не принимает импортированную переменную), поэтому
 * tests/vercel-isr-optimization.test.ts сверяет литералы страниц с этим файлом.
 */

/** Намеренные интервалы ISR страниц (секунды). */
export const ISR_REVALIDATE = {
  /** Главная: расписание «Новые эпизоды» + рельсы каталога. */
  home: 3600,
  /** Страница тайтла: описание/связи/персонажи меняются редко. */
  title: 86400,
  /** Страница серии: статичный контент, источники подтягиваются клиентом. */
  episode: 86400,
  /** Расписание: сетка обновляется воркером каждые 30 минут. */
  schedule: 600,
  /** Жанровые списки зависят только от каталога (обновление — при деплое). */
  genre: 21600,
  /** Топ и сезоны — срезы каталога; страницы тяжёлые (до ~1,7 МБ HTML+RSC). */
  top: 21600,
  season: 21600,
  /** Подборки — статичный курируемый контент. */
  collections: 3600,
  /** Каталог (динамический из-за searchParams; оставлено для полноты политики). */
  catalog: 1800,
  /** OG-картинки. */
  opengraph: 86400,
} as const;

/** Интервалы data-кэша fetch (секунды). Каждый ≥ интервала страницы, где используется. */
export const DATA_REVALIDATE = {
  /** Названия/даты серий из таблицы episodes (страницы тайтла и серии). */
  episodeData: ISR_REVALIDATE.episode,
  /** Прогресс онгоингов по умолчанию (EPISODES_DB_REVALIDATE_SEC). */
  ongoingProgressDefault: 3600,
  /** Наличие источников (titleHasSources) на страницах серий и в sitemap. */
  episodeSources: ISR_REVALIDATE.episode,
  /** Узкий режим для /api/availability (у маршрута свой s-maxage=600). */
  availability: 600,
  /** Расписание по умолчанию (/schedule, /api/schedule). */
  schedule: ISR_REVALIDATE.schedule,
  /** Расписание для главной: не опускает revalidate главной (3600) до 600. */
  scheduleHome: ISR_REVALIDATE.home,
  /** Связи франшизы и персонажи (ensureTitleExtras в DB-режиме). */
  titleExtras: ISR_REVALIDATE.title,
} as const;

export type EnvLike = Record<string, string | undefined>;

/**
 * Интервал обновления «сколько серий вышло» у онгоингов.
 * Раньше по умолчанию 300 с — это опускало ISR страниц онгоингов до 5 минут.
 * Теперь по умолчанию 3600 с; env EPISODES_DB_REVALIDATE_SEC по-прежнему
 * переопределяет значение (минимум 60 с, чтобы защититься от нуля/мусора).
 */
export function ongoingProgressRevalidate(env: EnvLike = process.env): number {
  const raw = (env.EPISODES_DB_REVALIDATE_SEC ?? '').trim();
  if (!raw) return DATA_REVALIDATE.ongoingProgressDefault;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DATA_REVALIDATE.ongoingProgressDefault;
  return Math.max(60, Math.floor(n));
}

/** Эффективный интервал ISR = min(интервал маршрута, интервалы fetch). */
export function effectiveRevalidate(routeRevalidate: number, fetchRevalidates: readonly number[] = []): number {
  let out = routeRevalidate;
  for (const r of fetchRevalidates) {
    if (Number.isFinite(r) && r > 0 && r < out) out = r;
  }
  return out;
}

/** Проверка для тестов/аудита: не опускает ли data-кэш интервал страницы. */
export function dataCacheRespects(routeRevalidate: number, fetchRevalidates: readonly number[]): boolean {
  return fetchRevalidates.every((r) => r >= routeRevalidate);
}
