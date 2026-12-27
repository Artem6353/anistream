/**
 * Единая библиотека AniNova (направление A): аниме и комиксы в одной модели.
 *
 * Чистые типы, валидация и алгоритм слияния прогресса — без сети и React,
 * чтобы правила покрывались unit-тестами, а серверные API и SQL-функция
 * upsert_user_progress опирались на одни и те же контракты.
 */

export type WorkKind = 'anime' | 'comics';

export const WORK_KINDS: readonly WorkKind[] = ['anime', 'comics'];

/** Статусы библиотеки: общие для аниме (смотрю) и комиксов (читаю). */
export type LibraryStatus = 'watching' | 'reading' | 'completed' | 'planned' | 'on_hold' | 'rewatching' | 'dropped';

export const LIBRARY_STATUSES: readonly LibraryStatus[] = [
  'watching',
  'reading',
  'completed',
  'planned',
  'on_hold',
  'rewatching',
  'dropped',
];

export const LIBRARY_STATUS_LABEL: Record<LibraryStatus, string> = {
  watching: 'Смотрю',
  reading: 'Читаю',
  completed: 'Просмотрено / прочитано',
  planned: 'В планах',
  on_hold: 'Отложено',
  rewatching: 'Пересматриваю / перечитываю',
  dropped: 'Брошено',
};

export const WORK_KIND_LABEL: Record<WorkKind, string> = {
  anime: 'Аниме',
  comics: 'Комикс / книга',
};

export type ProgressUnit = 'episode' | 'chapter';

export interface LibraryItem {
  kind: WorkKind;
  work_id: string;
  status: LibraryStatus;
  is_favorite: boolean;
  created_at?: string;
  updated_at?: string;
}

export interface UserList {
  id: string;
  title: string;
  description: string;
  is_public: boolean;
  created_at?: string;
  updated_at?: string;
  items?: UserListEntry[];
}

export interface UserListEntry {
  kind: WorkKind;
  work_id: string;
  position: number;
  added_at?: string;
}

export interface ProgressRow {
  kind: WorkKind;
  work_id: string;
  unit: ProgressUnit;
  unit_number: number;
  position_seconds: number;
  duration_seconds: number;
  page: number;
  total_pages: number;
  completed: boolean;
  client_updated_at: string;
  updated_at?: string;
}

const WORK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

export function isValidKind(value: unknown): value is WorkKind {
  return value === 'anime' || value === 'comics';
}

export function isValidStatus(value: unknown): value is LibraryStatus {
  return typeof value === 'string' && (LIBRARY_STATUSES as readonly string[]).includes(value);
}

/** work_id — слаг или стабильный id произведения: безопасный набор символов, 1..160. */
export function isValidWorkId(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 160 && WORK_ID_RE.test(value);
}

/** Допустимая единица прогресса для типа произведения. */
export function unitForKind(kind: WorkKind): ProgressUnit {
  return kind === 'anime' ? 'episode' : 'chapter';
}

/** Статусы, допустимые для типа (нельзя «смотреть» комикс и «читать» аниме). */
export function statusesForKind(kind: WorkKind): LibraryStatus[] {
  return LIBRARY_STATUSES.filter((s) => (kind === 'anime' ? s !== 'reading' : s !== 'watching'));
}

export function defaultStatusForKind(kind: WorkKind): LibraryStatus {
  return kind === 'anime' ? 'planned' : 'planned';
}

export interface LibraryItemInput {
  kind: WorkKind;
  work_id: string;
  status?: LibraryStatus;
  is_favorite?: boolean;
}

/** Валидация элемента библиотеки; возвращает текст ошибки или null. */
export function validateLibraryItem(input: Partial<LibraryItemInput> & { kind?: unknown; work_id?: unknown }): string | null {
  if (!isValidKind(input.kind)) return 'Неизвестный тип произведения';
  if (!isValidWorkId(input.work_id)) return 'Некорректный идентификатор произведения';
  if (input.status !== undefined) {
    if (!isValidStatus(input.status)) return 'Неизвестный статус';
    if (!statusesForKind(input.kind).includes(input.status)) return 'Статус не подходит для этого типа произведения';
  }
  if (input.is_favorite !== undefined && typeof input.is_favorite !== 'boolean') return 'Некорректный признак избранного';
  return null;
}

export interface ListInput {
  title?: unknown;
  description?: unknown;
  is_public?: unknown;
}

export const LIST_TITLE_MAX = 80;
export const LIST_DESCRIPTION_MAX = 500;

/** Валидация пользовательского списка (создание/редактирование). */
export function validateListInput(input: ListInput, opts: { partial?: boolean } = {}): string | null {
  if (!opts.partial || input.title !== undefined) {
    if (typeof input.title !== 'string') return 'Укажите название списка';
    const title = input.title.trim();
    if (!title) return 'Укажите название списка';
    if (title.length > LIST_TITLE_MAX) return `Название — максимум ${LIST_TITLE_MAX} символов`;
    if (/[\u0000-\u001f\u007f]/.test(title)) return 'Недопустимые символы в названии';
  }
  if (input.description !== undefined) {
    if (typeof input.description !== 'string') return 'Некорректное описание';
    if (input.description.length > LIST_DESCRIPTION_MAX) return `Описание — максимум ${LIST_DESCRIPTION_MAX} символов`;
  }
  if (input.is_public !== undefined && typeof input.is_public !== 'boolean') return 'Некорректная видимость списка';
  return null;
}

export interface ProgressInput {
  kind: WorkKind;
  work_id: string;
  unit_number: number;
  position_seconds?: number;
  duration_seconds?: number;
  page?: number;
  total_pages?: number;
  completed?: boolean;
  client_updated_at?: string;
}

function isNonNegInt(value: unknown, max = 10_000_000): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max;
}

/** Валидация входящего прогресса (RPC сам ещё раз проверяет и применяет слияние). */
export function validateProgressInput(input: Record<string, unknown>): string | null {
  if (!isValidKind(input.kind)) return 'Неизвестный тип произведения';
  if (!isValidWorkId(input.work_id)) return 'Некорректный идентификатор произведения';
  if (!isNonNegInt(input.unit_number, 100_000)) return 'Некорректный номер серии/главы';
  for (const field of ['position_seconds', 'duration_seconds', 'page', 'total_pages'] as const) {
    if (input[field] !== undefined && !isNonNegInt(input[field])) return `Некорректное поле ${field}`;
  }
  if (input.completed !== undefined && typeof input.completed !== 'boolean') return 'Некорректный признак завершения';
  if (input.client_updated_at !== undefined) {
    if (typeof input.client_updated_at !== 'string' || Number.isNaN(Date.parse(input.client_updated_at))) {
      return 'Некорректная метка времени';
    }
  }
  return null;
}

/**
 * Чистая модель слияния прогресса — зеркало SQL-функции upsert_user_progress.
 * Используется в тестах и как документация контракта:
 *   • номер серии/главы никогда не откатывается назад;
 *   • внутри одной серии/главы побеждает более новый client_updated_at;
 *   • завершение «липкое» (true остаётся true);
 *   • будущее client_updated_at ограничивается now + 5 минут.
 */
export function mergeProgress(existing: ProgressRow | null, incoming: ProgressInput, nowMs: number = Date.now()): ProgressRow {
  const nowIso = new Date(nowMs).toISOString();
  const rawClient = Date.parse(incoming.client_updated_at ?? nowIso);
  const clientMs = Math.min(Number.isFinite(rawClient) ? rawClient : nowMs, nowMs + 5 * 60_000);
  const clientIso = new Date(clientMs).toISOString();
  const unit = unitForKind(incoming.kind);
  const pos = Math.max(0, Math.trunc(incoming.position_seconds ?? 0));
  const dur = Math.max(0, Math.trunc(incoming.duration_seconds ?? 0));
  const page = Math.max(0, Math.trunc(incoming.page ?? 0));
  const total = Math.max(0, Math.trunc(incoming.total_pages ?? 0));
  const done = Boolean(incoming.completed);

  if (!existing) {
    return {
      kind: incoming.kind,
      work_id: incoming.work_id,
      unit,
      unit_number: incoming.unit_number,
      position_seconds: pos,
      duration_seconds: dur,
      page,
      total_pages: total,
      completed: done,
      client_updated_at: clientIso,
      updated_at: nowIso,
    };
  }

  const exClientMs = Date.parse(existing.client_updated_at);
  const res: ProgressRow = { ...existing, unit, updated_at: nowIso };

  if (incoming.unit_number > existing.unit_number) {
    res.unit_number = incoming.unit_number;
    res.position_seconds = pos;
    res.duration_seconds = dur;
    res.page = page;
    res.total_pages = total;
    res.completed = done;
    res.client_updated_at = new Date(Math.max(Number.isFinite(exClientMs) ? exClientMs : 0, clientMs)).toISOString();
  } else if (incoming.unit_number === existing.unit_number) {
    res.completed = existing.completed || done;
    res.total_pages = Math.max(existing.total_pages, total);
    if (clientMs >= (Number.isFinite(exClientMs) ? exClientMs : 0)) {
      res.position_seconds = pos;
      res.duration_seconds = dur;
      res.page = page;
      res.client_updated_at = clientIso;
    }
  } else {
    res.completed = existing.completed || done;
    res.total_pages = Math.max(existing.total_pages, total);
  }
  return res;
}

/** Прогресс «продолжить»: не завершён и есть ненулевая позиция/страница. */
export function isContinueable(row: ProgressRow): boolean {
  if (row.completed) return false;
  if (row.kind === 'anime') return row.position_seconds > 0 || row.unit_number > 0;
  return row.page > 1 || row.unit_number > 1;
}

/** Доля прогресса 0..1 для полоски «продолжить». */
export function progressRatio(row: ProgressRow): number {
  if (row.kind === 'anime') {
    if (row.duration_seconds > 0) return Math.max(0, Math.min(1, row.position_seconds / row.duration_seconds));
    return 0;
  }
  if (row.total_pages > 0) return Math.max(0, Math.min(1, row.page / row.total_pages));
  if (row.unit_number > 0) return Math.max(0, Math.min(1, row.page / 20));
  return 0;
}

/** Публичный профиль (проекция public_profiles): без user_id, email, настроек. */
export interface PublicProfileView {
  username: string;
  display_name: string | null;
  avatar_url: string | null;
  banner_url: string | null;
  bio: string | null;
  visibility: 'public' | 'private';
  language: string | null;
  created_at: string | null;
  updated_at: string | null;
}

/** Строка публичной библиотеки (проекция public_library_items). */
export interface PublicLibraryItem {
  username?: string;
  kind: WorkKind;
  work_id: string;
  status: LibraryStatus;
  is_favorite: boolean;
  updated_at?: string | null;
}
