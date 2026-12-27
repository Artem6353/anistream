/**
 * Типы публичного слоя Comics. Источник — представления comic_public_* (Supabase),
 * которые уже применяют права, публикацию, возрастной и языковой гейты.
 * Приложение читает ТОЛЬКО эти представления через anon REST (read-only).
 */

export type ComicKind =
  | 'manga'
  | 'manhwa'
  | 'manhua'
  | 'webtoon'
  | 'comic'
  | 'one_shot'
  | 'novel'
  | 'light_novel'
  | 'web_novel';
export type ComicPublishingStatus = 'ongoing' | 'completed' | 'hiatus' | 'cancelled' | 'unknown';
export type ComicCatalogRole = 'source' | 'comic-by-anime' | 'related';
export type ComicChapterKind = 'regular' | 'bonus' | 'special' | 'extra' | 'one_shot';
export type ComicReadingMode = 'external_link' | 'permitted_embed' | 'licensed_hosted';
/** Что именно показывает hosted-глава: изображения (страницы) или текст. */
export type ComicChapterContentType = 'images' | 'text';
export type ComicCreditRole = 'author' | 'writer' | 'artist' | 'illustrator' | 'original_creator';
export type ComicRelationType =
  | 'ADAPTED_FROM'
  | 'SEQUEL'
  | 'PREQUEL'
  | 'SPIN_OFF'
  | 'ALTERNATIVE'
  | 'SAME_FRANCHISE'
  | 'RELATED';
export type ComicAdaptationDirection = 'comic_is_source' | 'anime_is_source';

/** Работа из comic_public_works / comic_public_catalog (общие колонки). */
export interface ComicWork {
  id: string;
  slug: string;
  title_ru: string;
  kind: string;
  publication_year: number | null;
  publishing_status: string | null;
  description_ru: string | null;
  cover_url: string | null;
  total_chapters_known: number | null;
  volumes_known: number | null;
  genres: string[];
  release_date: string | null;
  release_date_precision: string | null;
  published_at: string | null;
  updated_at: string | null;
}

/** Строка каталога: работа + роль и счётчик подтверждённых аниме-адаптаций. */
export interface ComicCatalogItem extends ComicWork {
  country_code: string | null;
  search_aliases: string | null;
  source_anime_count: number;
  role: string;
}

export interface ComicChapter {
  id: string;
  work_id: string;
  chapter_number: number | null;
  chapter_number_text: string;
  chapter_kind: string;
  volume_number: number | null;
  volume_text: string | null;
  title_ru: string | null;
  language: string;
  page_count: number | null;
  published_at: string | null;
  reading_source_id: string | null;
  source_name: string | null;
  attribution_text: string | null;
  reading_mode: string;
  /** https-ссылка источника (source_url для external_link, embed_url для permitted_embed). */
  reading_url: string | null;
  /** Тип контента hosted-главы; null для внешних режимов и при неожиданном значении. */
  content_type: ComicChapterContentType | null;
  /** Число слов текстовой hosted-главы; для изображений и внешних режимов — null. */
  word_count: number | null;
}

/** Том работы (comic_public_volumes). */
export interface ComicVolume {
  id: string;
  work_id: string;
  volume_number: number;
  title_ru: string | null;
  description_ru: string | null;
  published_at: string | null;
}

/** Страница hosted-главы (comic_public_chapter_pages): без storage_path. */
export interface ComicChapterPage {
  id: string;
  chapter_id: string;
  page_number: number;
  width: number;
  height: number;
  format: string;
  byte_size: number;
  checksum_sha256: string;
}

/** Текст hosted-главы/новеллы (comic_public_chapter_texts), только ru. */
export interface ComicChapterText {
  chapter_id: string;
  work_id: string;
  language: string;
  format: 'markdown' | 'plain';
  content: string;
  char_count: number;
  word_count: number;
  updated_at: string | null;
}

/** Блок текста главы для безопасного рендера без HTML. */
export type ComicTextBlock =
  | { type: 'heading'; level: number; text: string }
  | { type: 'paragraph'; text: string }
  | { type: 'quote'; text: string }
  | { type: 'list'; ordered: boolean; items: string[] }
  | { type: 'divider' };

export interface ComicAlias {
  work_id: string;
  alias: string;
  alias_type: string;
}

export interface ComicCredit {
  work_id: string;
  name: string;
  role: string;
  billing_order: number | null;
}

export interface ComicRelation {
  work_id: string;
  related_work_id: string;
  relation_type: string;
  direction: string;
  slug: string;
  title_ru: string | null;
  kind: string | null;
  publication_year: number | null;
  cover_url: string | null;
}

/** Подтверждённая адаптация, сматченная с публичной страницей /anime/<slug>. */
export interface ComicAdaptationLink {
  animeId: number;
  slug: string;
  titleRu: string;
  direction: string;
  relationType: string;
  isPrimary: boolean;
}

export interface ComicsListParams {
  q: string;
  kind: ComicKind | '';
  genre: string;
  page: number;
}

export interface ComicsListResult {
  /** false — Supabase не настроен или публичные представления недоступны. */
  available: boolean;
  items: ComicCatalogItem[];
  total: number;
  page: number;
  pageSize: number;
  pages: number;
  hasMore: boolean;
}

export interface ComicsFacets {
  kinds: Array<{ kind: string; work_count: number }>;
  genres: Array<{ genre: string; work_count: number }>;
}

export interface ComicDetail {
  available: boolean;
  work: ComicCatalogItem | null;
  chapters: ComicChapter[];
  volumes: ComicVolume[];
  aliases: ComicAlias[];
  credits: ComicCredit[];
  relations: ComicRelation[];
  adaptations: ComicAdaptationLink[];
}

export interface ComicChapterView {
  available: boolean;
  work: ComicCatalogItem | null;
  chapter: ComicChapter | null;
  prev: ComicChapter | null;
  next: ComicChapter | null;
}

/** Строка user_comic_progress в форме, безопасной для клиента. */
export interface ComicProgressItem {
  chapterId: string;
  page: number;
  completed: boolean;
  lastReadAt: string | null;
}
