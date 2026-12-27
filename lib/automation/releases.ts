/**
 * Направление C: чистая логика релиз-автоматизации каталога.
 *
 * Аниме: серии, фильмы, OVA/ONA/specials, новые сезоны/работы, ожидаемые релизы
 * и изменения расписания. Комиксы: главы, тома, работы и текстовые обновления —
 * только после всех гейтов (ru, публикация, права, публичность, не удалено).
 * Discovery (ожидаемый релиз/анонс) отличается от факта релиза.
 */
import type { NotificationCategory, NotificationType } from '@/lib/notifications/types';

export type WorkKind = 'anime' | 'comics';
export type ReleaseUnitType = 'episode' | 'season' | 'movie' | 'ova' | 'ona' | 'special' | 'chapter' | 'volume' | 'work' | 'text';
export type ReleaseEventType = 'release' | 'expected' | 'schedule_change' | 'new_work' | 'text_update';

export const RELEASE_DIFF_DEFAULTS = {
  lookbackDays: 3,
  horizonDays: 14,
  scheduleChangeThresholdMs: 6 * 3600_000,
} as const;

export interface ReleaseCandidate {
  workKind: WorkKind;
  workId: string;
  unitType: ReleaseUnitType;
  unitNumber: number | null;
  eventType: ReleaseEventType;
  title: string;
  link: string | null;
  scheduledFor: string;
  eventKey: string;
  source: 'catalog';
  payload: Record<string, unknown>;
}

export interface ReleaseDiffOptions {
  now: Date;
  lookbackDays?: number;
  horizonDays?: number;
  scheduleChangeThresholdMs?: number;
  /** Уже известные ожидаемые события каталога (для обнаружения переноса). */
  knownAnimeSchedule?: readonly { workId: string; unitNumber: number; scheduledForMs: number; eventKey?: string | null }[];
}

export interface AnimeReleaseInput {
  slug: string;
  title: string;
  romaji?: string | null;
  en?: string | null;
  type: 'tv' | 'movie' | 'ova' | 'ona' | 'special';
  status: 'ongoing' | 'finished' | 'upcoming';
  year?: number | null;
  episodes?: number | null;
  episodesReleased?: number | null;
  epdates?: Record<string, number> | null;
  airing?: readonly { ep: number; at: number }[] | null;
  hidden?: boolean;
}

export interface ComicsReleaseInput {
  workId: string;
  slug?: string | null;
  title: string;
  language: string;
  isPublic: boolean;
  published: boolean;
  rightsCleared: boolean;
  deleted?: boolean;
  chapters?: readonly { number: number; at?: number | null }[] | null;
  volumes?: readonly { number: number; at?: number | null }[] | null;
  workAnnouncedAt?: number | null;
  textUpdatedAt?: number | null;
}

const DAY_MS = 24 * 3600_000;

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function inLookback(at: number, now: number, lookbackMs: number): boolean {
  return at <= now && at >= now - lookbackMs;
}

function inHorizon(at: number, now: number, horizonMs: number): boolean {
  return at > now && at <= now + horizonMs;
}

function finitePositive(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

/** Единый формат момента релиза (UTC) для тел уведомлений. */
export function formatReleaseMoment(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getUTCDate())}.${pad(d.getUTCMonth() + 1)}.${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

/** Номер сезона из названия («2nd Season», «Season 2», «2 сезон», «2-й сезон»), иначе null. */
export function seasonNumberFromTitle(...titles: Array<string | null | undefined>): number | null {
  for (const raw of titles) {
    if (!raw) continue;
    const m =
      /(\d+)\s*(?:st|nd|rd|th)?\s*season\b/i.exec(raw) ??
      /\bseason\s*(\d+)\b/i.exec(raw) ??
      /(\d+)\s*(?:-?(?:й|ой|ый|ий))?\s*сезон/i.exec(raw) ??
      /(?:^|[^А-Яа-яЁё])сезон\s*(\d+)/i.exec(raw);
    if (m) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n >= 2 && n <= 99) return n;
    }
  }
  return null;
}

function animeUnitType(type: AnimeReleaseInput['type']): ReleaseUnitType {
  switch (type) {
    case 'movie':
      return 'movie';
    case 'ova':
      return 'ova';
    case 'ona':
      return 'ona';
    case 'special':
      return 'special';
    default:
      return 'episode';
  }
}

/** Времена серий из airing и epdates: airing приоритетнее, дубли номеров серий убираются. */
export function collectAnimeEpisodeTimes(input: Pick<AnimeReleaseInput, 'airing' | 'epdates'>): Map<number, number> {
  const map = new Map<number, number>();
  if (input.epdates) {
    for (const [key, value] of Object.entries(input.epdates)) {
      const ep = Number(key);
      const at = finitePositive(value);
      if (Number.isInteger(ep) && ep >= 1 && at !== null) map.set(ep, at);
    }
  }
  if (input.airing) {
    for (const item of input.airing) {
      const ep = Number(item?.ep);
      const at = finitePositive(item?.at);
      if (Number.isInteger(ep) && ep >= 0 && at !== null) map.set(ep, at);
    }
  }
  return map;
}

function unitTitle(unitType: ReleaseUnitType): string {
  switch (unitType) {
    case 'movie':
      return 'фильм';
    case 'ova':
      return 'OVA';
    case 'ona':
      return 'ONA';
    case 'special':
      return 'спешл';
    default:
      return 'серия';
  }
}

function episodeSuffix(unitType: ReleaseUnitType, ep: number): string {
  if (unitType === 'episode') return ` Серия ${ep}`;
  if (unitType === 'movie') return '';
  return ` (${unitTitle(unitType)}${ep > 0 ? ' ' + ep : ''})`;
}

function animeEventKey(unitType: ReleaseUnitType, slug: string, ep: number, kind: 'release' | 'expected'): string {
  return unitType === 'episode' ? `anime:episode:${slug}:${ep}:${kind}` : `anime:${unitType}:${slug}:${ep}:${kind}`;
}

/**
 * Diff каталога аниме → релиз-события. Чистая и детерминированная: повторный
 * вызов на тех же данных возвращает те же event_key (дедупликация в БД).
 */
export function diffAnimeReleases(titles: readonly AnimeReleaseInput[], options: ReleaseDiffOptions): ReleaseCandidate[] {
  const nowMs = options.now.getTime();
  const lookbackMs = (options.lookbackDays ?? RELEASE_DIFF_DEFAULTS.lookbackDays) * DAY_MS;
  const horizonMs = (options.horizonDays ?? RELEASE_DIFF_DEFAULTS.horizonDays) * DAY_MS;
  const threshold = options.scheduleChangeThresholdMs ?? RELEASE_DIFF_DEFAULTS.scheduleChangeThresholdMs;

  const known = new Map<string, { scheduledForMs: number; eventKey: string | null }>();
  for (const item of options.knownAnimeSchedule ?? []) {
    if (!item.workId || !Number.isFinite(item.scheduledForMs)) continue;
    known.set(`${item.workId}:${item.unitNumber}`, { scheduledForMs: item.scheduledForMs, eventKey: item.eventKey ?? null });
  }

  const out: ReleaseCandidate[] = [];
  const seen = new Set<string>();
  const push = (candidate: ReleaseCandidate): void => {
    if (seen.has(candidate.eventKey)) return;
    seen.add(candidate.eventKey);
    out.push(candidate);
  };

  for (const title of titles) {
    if (title.hidden) continue;
    const slug = (title.slug ?? '').trim();
    const name = (title.title ?? '').trim();
    if (!slug || !name) continue;
    const unitType = animeUnitType(title.type);
    const link = `/anime/${slug}`;
    const basePayload = { workTitle: name, animeType: title.type, slug };

    const airingTimes = new Map<number, number>();
    if (title.airing) {
      for (const item of title.airing) {
        const ep = Number(item?.ep);
        const at = finitePositive(item?.at);
        if (Number.isInteger(ep) && ep >= 0 && at !== null) airingTimes.set(ep, at);
      }
    }
    const epdatesTimes = new Map<number, number>();
    if (title.epdates) {
      for (const [key, value] of Object.entries(title.epdates)) {
        const ep = Number(key);
        const at = finitePositive(value);
        if (Number.isInteger(ep) && ep >= 1 && at !== null) epdatesTimes.set(ep, at);
      }
    }
    const times = collectAnimeEpisodeTimes(title);

    for (const [ep, at] of [...times.entries()].sort((a, b) => a[0] - b[0])) {
      if (inLookback(at, nowMs, lookbackMs)) {
        push({
          workKind: 'anime',
          workId: slug,
          unitType,
          unitNumber: ep,
          eventType: 'release',
          title: title.type === 'tv' ? `Вышла серия ${ep} — «${name}»` : `Вышел релиз (${unitTitle(unitType)}) — «${name}»`,
          link,
          scheduledFor: iso(at),
          eventKey: animeEventKey(unitType, slug, ep, 'release'),
          source: 'catalog',
          payload: { ...basePayload, episode: ep, releasedAt: at },
        });
      } else if (inHorizon(at, nowMs, horizonMs)) {
        push({
          workKind: 'anime',
          workId: slug,
          unitType,
          unitNumber: ep,
          eventType: 'expected',
          title: title.type === 'tv' ? `Ожидается серия ${ep} — «${name}»` : `Ожидается релиз (${unitTitle(unitType)}) — «${name}»`,
          link,
          scheduledFor: iso(at),
          eventKey: animeEventKey(unitType, slug, ep, 'expected'),
          source: 'catalog',
          payload: { ...basePayload, episode: ep, expectedAt: at },
        });
      }

      // Перенос относительно известного ожидаемого события.
      const prev = known.get(`${slug}:${ep}`);
      if (prev && Math.abs(prev.scheduledForMs - at) > threshold) {
        const prevInWindow = inLookback(prev.scheduledForMs, nowMs, lookbackMs) || inHorizon(prev.scheduledForMs, nowMs, horizonMs);
        const nextInWindow = inLookback(at, nowMs, lookbackMs) || inHorizon(at, nowMs, horizonMs);
        if (prevInWindow || nextInWindow) {
          push({
            workKind: 'anime',
            workId: slug,
            unitType,
            unitNumber: ep,
            eventType: 'schedule_change',
            title: `Изменение расписания — «${name}»`,
            link,
            scheduledFor: iso(nowMs),
            eventKey: `anime:${unitType}:${slug}:${ep}:schedule:${at}`,
            source: 'catalog',
            payload: {
              ...basePayload,
              episode: ep,
              previousAt: prev.scheduledForMs,
              newAt: at,
              previousEventKey: prev.eventKey ?? animeEventKey(unitType, slug, ep, 'expected'),
            },
          });
        }
      } else if (!prev && airingTimes.has(ep) && epdatesTimes.has(ep)) {
        // Расхождение между источниками расписания внутри каталога.
        const fromAiring = airingTimes.get(ep) as number;
        const fromEpdates = epdatesTimes.get(ep) as number;
        if (Math.abs(fromAiring - fromEpdates) > threshold) {
          const nextInWindow = inLookback(fromAiring, nowMs, lookbackMs) || inHorizon(fromAiring, nowMs, horizonMs);
          if (nextInWindow) {
            push({
              workKind: 'anime',
              workId: slug,
              unitType,
              unitNumber: ep,
              eventType: 'schedule_change',
              title: `Изменение расписания — «${name}»`,
              link,
              scheduledFor: iso(nowMs),
              eventKey: `anime:${unitType}:${slug}:${ep}:schedule:${fromAiring}`,
              source: 'catalog',
              payload: {
                ...basePayload,
                episode: ep,
                previousAt: fromEpdates,
                newAt: fromAiring,
                previousEventKey: animeEventKey(unitType, slug, ep, 'expected'),
              },
            });
          }
        }
      }
    }

    // Анонсы: новый сезон (эвристика по названию) или новая работа без дат.
    const firstAt = times.size ? Math.min(...times.values()) : null;
    if (title.status === 'upcoming') {
      const seasonNumber = seasonNumberFromTitle(title.title, title.romaji, title.en);
      if (seasonNumber !== null) {
        push({
          workKind: 'anime',
          workId: slug,
          unitType: 'season',
          unitNumber: seasonNumber,
          eventType: 'new_work',
          title: `Новый сезон — «${name}»`,
          link,
          scheduledFor: iso(firstAt !== null && firstAt > nowMs ? firstAt : nowMs),
          eventKey: `anime:season:${slug}:announce`,
          source: 'catalog',
          payload: { ...basePayload, seasonNumber, premiereAt: firstAt, announcement: true },
        });
      } else if (times.size === 0) {
        push({
          workKind: 'anime',
          workId: slug,
          unitType: title.type === 'tv' ? 'work' : unitType,
          unitNumber: null,
          eventType: 'new_work',
          title: title.type === 'movie' ? `Новый фильм — «${name}»` : `Новая работа — «${name}»`,
          link,
          scheduledFor: iso(nowMs),
          eventKey: `anime:work:${slug}:announce`,
          source: 'catalog',
          payload: { ...basePayload, year: title.year ?? null, announcement: true },
        });
      }
    }
  }

  return out.sort((a, b) => a.scheduledFor.localeCompare(b.scheduledFor) || a.eventKey.localeCompare(b.eventKey));
}

/** Гейты комиксов: только ru-работы, опубликованные, с подтверждёнными правами и публичные. */
export function isComicsReleaseEligible(work: ComicsReleaseInput): boolean {
  return Boolean(work && !work.deleted && work.isPublic && work.published && work.rightsCleared && work.language === 'ru');
}

/**
 * Diff каталога комиксов → релиз-события. Работы, не прошедшие гейты, полностью
 * игнорируются. Ссылки строятся только переданным билдером (на базе A публичных
 * маршрутов комиксов нет — link остаётся null).
 */
export function diffComicsReleases(
  works: readonly ComicsReleaseInput[],
  options: ReleaseDiffOptions & { linkBuilder?: (work: ComicsReleaseInput) => string | null },
): ReleaseCandidate[] {
  const nowMs = options.now.getTime();
  const lookbackMs = (options.lookbackDays ?? RELEASE_DIFF_DEFAULTS.lookbackDays) * DAY_MS;
  const horizonMs = (options.horizonDays ?? RELEASE_DIFF_DEFAULTS.horizonDays) * DAY_MS;
  const out: ReleaseCandidate[] = [];
  const seen = new Set<string>();
  const push = (candidate: ReleaseCandidate): void => {
    if (seen.has(candidate.eventKey)) return;
    seen.add(candidate.eventKey);
    out.push(candidate);
  };

  for (const work of works) {
    if (!isComicsReleaseEligible(work)) continue;
    const id = (work.workId ?? '').trim();
    const name = (work.title ?? '').trim();
    if (!id || !name) continue;
    const link = options.linkBuilder ? options.linkBuilder(work) : null;
    const basePayload = { workTitle: name, workId: id };

    for (const chapter of work.chapters ?? []) {
      const num = Number(chapter?.number);
      const at = finitePositive(chapter?.at);
      if (!Number.isInteger(num) || num < 0 || at === null) continue;
      if (inLookback(at, nowMs, lookbackMs)) {
        push({
          workKind: 'comics',
          workId: id,
          unitType: 'chapter',
          unitNumber: num,
          eventType: 'release',
          title: `Вышла глава ${num} — «${name}»`,
          link,
          scheduledFor: iso(at),
          eventKey: `comics:chapter:${id}:${num}:release`,
          source: 'catalog',
          payload: { ...basePayload, chapter: num, releasedAt: at },
        });
      } else if (inHorizon(at, nowMs, horizonMs)) {
        push({
          workKind: 'comics',
          workId: id,
          unitType: 'chapter',
          unitNumber: num,
          eventType: 'expected',
          title: `Ожидается глава ${num} — «${name}»`,
          link,
          scheduledFor: iso(at),
          eventKey: `comics:chapter:${id}:${num}:expected`,
          source: 'catalog',
          payload: { ...basePayload, chapter: num, expectedAt: at },
        });
      }
    }

    for (const volume of work.volumes ?? []) {
      const num = Number(volume?.number);
      const at = finitePositive(volume?.at);
      if (!Number.isInteger(num) || num < 0 || at === null) continue;
      if (inLookback(at, nowMs, lookbackMs)) {
        push({
          workKind: 'comics',
          workId: id,
          unitType: 'volume',
          unitNumber: num,
          eventType: 'release',
          title: `Вышел том ${num} — «${name}»`,
          link,
          scheduledFor: iso(at),
          eventKey: `comics:volume:${id}:${num}:release`,
          source: 'catalog',
          payload: { ...basePayload, volume: num, releasedAt: at },
        });
      } else if (inHorizon(at, nowMs, horizonMs)) {
        push({
          workKind: 'comics',
          workId: id,
          unitType: 'volume',
          unitNumber: num,
          eventType: 'expected',
          title: `Ожидается том ${num} — «${name}»`,
          link,
          scheduledFor: iso(at),
          eventKey: `comics:volume:${id}:${num}:expected`,
          source: 'catalog',
          payload: { ...basePayload, volume: num, expectedAt: at },
        });
      }
    }

    const announcedAt = finitePositive(work.workAnnouncedAt);
    if (announcedAt !== null && inLookback(announcedAt, nowMs, lookbackMs)) {
      push({
        workKind: 'comics',
        workId: id,
        unitType: 'work',
        unitNumber: null,
        eventType: 'new_work',
        title: `Новая работа — «${name}»`,
        link,
        scheduledFor: iso(announcedAt),
        eventKey: `comics:work:${id}:announce`,
        source: 'catalog',
        payload: { ...basePayload, announcedAt },
      });
    }
    const textAt = finitePositive(work.textUpdatedAt);
    if (textAt !== null && inLookback(textAt, nowMs, lookbackMs)) {
      push({
        workKind: 'comics',
        workId: id,
        unitType: 'text',
        unitNumber: null,
        eventType: 'text_update',
        title: `Обновлён текст — «${name}»`,
        link,
        scheduledFor: iso(textAt),
        eventKey: `comics:text:${id}:${textAt}`,
        source: 'catalog',
        payload: { ...basePayload, updatedAt: textAt },
      });
    }
  }

  return out.sort((a, b) => a.scheduledFor.localeCompare(b.scheduledFor) || a.eventKey.localeCompare(b.eventKey));
}

export interface NotificationDraft {
  type: NotificationType;
  category: NotificationCategory;
  title: string;
  body: string;
  link: string | null;
  entityKind: string;
  entityId: string;
  dedupeKey: string;
  priority: 'normal' | 'urgent';
}

/** Релиз-событие → черновик уведомления (тип/категория/текст/ключ дедупликации). */
export function notificationForRelease(candidate: ReleaseCandidate): NotificationDraft {
  const workTitle = String(candidate.payload.workTitle ?? candidate.title);
  const dedupeKey = `release:${candidate.eventKey}`;
  const entityKind = candidate.unitType;
  const entityId = candidate.unitNumber !== null ? `${candidate.workId}:${candidate.unitNumber}` : candidate.workId;

  if (candidate.workKind === 'comics') {
    const category: NotificationCategory = candidate.eventType === 'schedule_change' ? 'schedule' : 'comics_releases';
    if (candidate.eventType === 'new_work') {
      return { type: 'new_work', category, title: candidate.title, body: `В каталоге комиксов появилась работа «${workTitle}»`, link: candidate.link, entityKind, entityId, dedupeKey, priority: 'normal' };
    }
    if (candidate.eventType === 'text_update') {
      return { type: 'text_update', category, title: candidate.title, body: `Текст работы «${workTitle}» обновлён`, link: candidate.link, entityKind, entityId, dedupeKey, priority: 'normal' };
    }
    if (candidate.unitType === 'volume') {
      return {
        type: 'new_volume',
        category,
        title: candidate.title,
        body:
          candidate.eventType === 'release'
            ? `Том ${candidate.unitNumber} работы «${workTitle}» уже доступен`
            : `Том ${candidate.unitNumber} работы «${workTitle}» ожидается ${formatReleaseMoment(new Date(candidate.scheduledFor).getTime())}`,
        link: candidate.link,
        entityKind,
        entityId,
        dedupeKey,
        priority: 'normal',
      };
    }
    return {
      type: 'new_chapter',
      category,
      title: candidate.title,
      body:
        candidate.eventType === 'release'
          ? `Глава ${candidate.unitNumber} работы «${workTitle}» уже доступна`
          : `Глава ${candidate.unitNumber} работы «${workTitle}» ожидается ${formatReleaseMoment(new Date(candidate.scheduledFor).getTime())}`,
      link: candidate.link,
      entityKind,
      entityId,
      dedupeKey,
      priority: 'normal',
    };
  }

  // Аниме
  const animeType = String(candidate.payload.animeType ?? 'tv');
  const ep = candidate.unitNumber;
  const suffix = ep !== null ? episodeSuffix(candidate.unitType, ep) : '';
  const when = formatReleaseMoment(new Date(candidate.scheduledFor).getTime());

  if (candidate.eventType === 'schedule_change') {
    const prev = finitePositive(candidate.payload.previousAt);
    const next = finitePositive(candidate.payload.newAt) ?? new Date(candidate.scheduledFor).getTime();
    const move = prev !== null ? ` ${formatReleaseMoment(prev)} → ${formatReleaseMoment(next)}` : ` ${formatReleaseMoment(next)}`;
    return {
      type: 'schedule_change',
      category: 'schedule',
      title: candidate.title,
      body: `«${workTitle}»${suffix}:${move}`,
      link: candidate.link,
      entityKind: 'episode',
      entityId,
      dedupeKey,
      priority: 'normal',
    };
  }
  if (candidate.unitType === 'season') {
    return {
      type: 'new_season',
      category: 'anime_releases',
      title: candidate.title,
      body: `Анонсирован новый сезон «${workTitle}»${when ? ' · премьера ' + when : ''}`,
      link: candidate.link,
      entityKind: 'episode',
      entityId,
      dedupeKey,
      priority: 'normal',
    };
  }
  if (candidate.eventType === 'new_work') {
    const type: NotificationType = animeType === 'movie' ? 'new_movie' : 'new_work';
    return {
      type,
      category: 'anime_releases',
      title: candidate.title,
      body: `В каталоге аниме появилась новинка «${workTitle}»`,
      link: candidate.link,
      entityKind: 'episode',
      entityId,
      dedupeKey,
      priority: 'normal',
    };
  }
  if (candidate.eventType === 'expected') {
    return {
      type: 'expected_release',
      category: 'anime_releases',
      title: candidate.title,
      body: `«${workTitle}»${suffix} ожидается ${when}`,
      link: candidate.link,
      entityKind: 'episode',
      entityId,
      dedupeKey,
      priority: 'normal',
    };
  }
  if (candidate.unitType === 'movie') {
    return {
      type: 'new_movie',
      category: 'anime_releases',
      title: candidate.title,
      body: `Фильм «${workTitle}» уже доступен`,
      link: candidate.link,
      entityKind: 'episode',
      entityId,
      dedupeKey,
      priority: 'normal',
    };
  }
  if (candidate.unitType === 'episode') {
    return {
      type: 'new_episode',
      category: 'anime_releases',
      title: candidate.title,
      body: `«${workTitle}» — серия ${ep} уже доступна`,
      link: candidate.link,
      entityKind: 'episode',
      entityId,
      dedupeKey,
      priority: 'normal',
    };
  }
  return {
    type: 'new_work',
    category: 'anime_releases',
    title: candidate.title,
    body: `«${workTitle}»${suffix} — релиз уже доступен`,
    link: candidate.link,
    entityKind: 'episode',
    entityId,
    dedupeKey,
    priority: 'normal',
  };
}
