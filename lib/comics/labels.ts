import { genreLabel } from '@/lib/labels';
import type { ComicCatalogRole } from './types';

/** Подписи публичного Comics-слоя (русский UI; сайт только RU). */

export const COMIC_KIND_ORDER: readonly string[] = [
  'manga',
  'manhwa',
  'manhua',
  'webtoon',
  'comic',
  'one_shot',
  'novel',
  'light_novel',
  'web_novel',
];

export const COMIC_KIND_LABELS: Record<string, string> = {
  manga: 'Манга',
  manhwa: 'Манхва',
  manhua: 'Маньхуа',
  webtoon: 'Вебтун',
  comic: 'Комикс',
  one_shot: 'Ваншот',
  novel: 'Роман',
  light_novel: 'Ранобэ',
  web_novel: 'Сетевой роман',
};

export const COMIC_STATUS_LABELS: Record<string, string> = {
  ongoing: 'Выходит',
  completed: 'Завершён',
  hiatus: 'На паузе',
  cancelled: 'Отменён',
  unknown: 'Статус неизвестен',
};

export const COMIC_CHAPTER_KIND_LABELS: Record<string, string> = {
  regular: 'Глава',
  bonus: 'Бонус',
  special: 'Спешл',
  extra: 'Экстра',
  one_shot: 'Ваншот',
};

export const COMIC_ROLE_LABELS: Record<ComicCatalogRole, string> = {
  source: 'Первоисточник для аниме',
  'comic-by-anime': 'Создано по аниме',
  related: 'Связанная работа',
};

export const COMIC_RELATION_LABELS: Record<string, string> = {
  ADAPTED_FROM: 'Адаптация',
  SEQUEL: 'Сиквел',
  PREQUEL: 'Приквел',
  SPIN_OFF: 'Спин-офф',
  ALTERNATIVE: 'Альтернативная версия',
  SAME_FRANCHISE: 'Общая франшиза',
  RELATED: 'Связанная работа',
};

export const COMIC_CREDIT_ROLE_LABELS: Record<string, string> = {
  author: 'Автор',
  writer: 'Сценарист',
  artist: 'Художник',
  illustrator: 'Иллюстратор',
  original_creator: 'Оригинальный создатель',
};

export const COMIC_ALIAS_TYPE_LABELS: Record<string, string> = {
  alternative_title: 'Альтернативное название',
  official_russian: 'Официальное название',
  transliteration: 'Транслитерация',
};

export const COMIC_ADAPTATION_DIRECTION_LABELS: Record<string, string> = {
  comic_is_source: 'Первоисточник для аниме',
  anime_is_source: 'Создано по аниме',
};

/** Жанр: общий словарь аниме-жанров (action → Экшен), неизвестные значения — как есть. */
export const comicGenreLabel = (genre: string): string => genreLabel(genre);

export const comicKindLabel = (kind: string | null | undefined): string =>
  (kind && COMIC_KIND_LABELS[kind]) || 'Комикс';

export const comicStatusLabel = (status: string | null | undefined): string =>
  (status && COMIC_STATUS_LABELS[status]) || '';

export const comicChapterKindLabel = (kind: string | null | undefined): string =>
  (kind && COMIC_CHAPTER_KIND_LABELS[kind]) || 'Глава';

/**
 * Заголовок главы: «Глава 1», «Бонус 1», «Спешл 10». Если chapter_number_text уже
 * начинается с подписи типа («Бонус 1» при kind=bonus), префикс не дублируем.
 */
export function comicChapterLabel(ch: { chapter_kind?: string | null; chapter_number_text?: string | null }): string {
  const kind = comicChapterKindLabel(ch.chapter_kind);
  const num = (ch.chapter_number_text ?? '').trim();
  if (!num) return kind;
  return num.toLowerCase().startsWith(kind.toLowerCase()) ? num : `${kind} ${num}`;
}

/** 1234567 → «1 234 567» (детерминированно, без locale-зависимости SSR/CSR). */
export function comicNumberLabel(value: number): string {
  const n = Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
}

function pluralRu(n: number, forms: readonly [string, string, string]): string {
  const abs = Math.abs(Math.trunc(n)) % 100;
  const last = abs % 10;
  if (abs > 10 && abs < 20) return forms[2];
  if (last > 1 && last < 5) return forms[1];
  if (last === 1) return forms[0];
  return forms[2];
}

/** «1 слово», «2 слова», «12 345 слов». */
export function comicWordCountLabel(count: number): string {
  const safe = Number.isFinite(count) && count > 0 ? Math.trunc(count) : 0;
  return `${comicNumberLabel(safe)} ${pluralRu(safe, ['слово', 'слова', 'слов'])}`;
}

/** «1 знак», «2 знака», «12 345 знаков». */
export function comicCharCountLabel(count: number): string {
  const safe = Number.isFinite(count) && count > 0 ? Math.trunc(count) : 0;
  return `${comicNumberLabel(safe)} ${pluralRu(safe, ['знак', 'знака', 'знаков'])}`;
}

/** Номер тома без хвостовых нулей: 1 → «1», 1.5 → «1.5», 1.50 → «1.5». */
export function comicVolumeNumberLabel(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '';
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(2)));
}

export const comicVolumeLabel = (value: number): string => {
  const num = comicVolumeNumberLabel(value);
  return num ? `Том ${num}` : '';
};

/**
 * Содержательная метка главы: для текстовых hosted-глав — число слов, для
 * остальных — число страниц (если оно известно и больше нуля).
 */
export function comicChapterContentLabel(ch: {
  reading_mode?: string | null;
  content_type?: string | null;
  page_count?: number | null;
  word_count?: number | null;
}): string {
  if (ch.reading_mode === 'licensed_hosted' && ch.content_type === 'text') {
    return typeof ch.word_count === 'number' && ch.word_count > 0 ? comicWordCountLabel(ch.word_count) : '';
  }
  return typeof ch.page_count === 'number' && ch.page_count > 0 ? `${ch.page_count} стр.` : '';
}

export const comicRoleLabel = (role: string | null | undefined): string =>
  (role && COMIC_ROLE_LABELS[role as ComicCatalogRole]) || '';

export const comicRelationLabel = (type: string | null | undefined): string =>
  (type && COMIC_RELATION_LABELS[type]) || 'Связанная работа';

export const comicCreditRoleLabel = (role: string | null | undefined): string =>
  (role && COMIC_CREDIT_ROLE_LABELS[role]) || '';

export const comicAliasTypeLabel = (type: string | null | undefined): string =>
  (type && COMIC_ALIAS_TYPE_LABELS[type]) || '';

export const comicAdaptationDirectionLabel = (direction: string | null | undefined): string =>
  (direction && COMIC_ADAPTATION_DIRECTION_LABELS[direction]) || '';

const MONTHS_RU = [
  'января', 'февраля', 'марта', 'апреля', 'мая', 'июня',
  'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря',
];

/** Дата релиза с учётом точности: год / месяц год / день месяца год. */
export function comicReleaseLabel(
  releaseDate: string | null | undefined,
  precision: string | null | undefined,
  year: number | null | undefined,
): string | null {
  const y = typeof year === 'number' && Number.isFinite(year) ? String(year) : '';
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(releaseDate ?? '');
  if (!m) return y || null;
  const [, ys, ms, ds] = m;
  if (precision === 'day') {
    const month = MONTHS_RU[Number(ms) - 1];
    if (month) return `${Number(ds)} ${month} ${ys}`;
  }
  if (precision === 'month' || precision === 'day') {
    const month = MONTHS_RU[Number(ms) - 1];
    if (month) return `${month} ${ys}`;
  }
  return ys || y || null;
}
