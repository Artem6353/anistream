/**
 * AniNova Comics — CLI library (spec docs/superpowers/specs/2026-12-30-comics-content-pipeline-design.md, 7.1–7.4).
 *
 * Pure, dependency-free helpers plus thin HTTP wrappers with injectable
 * fetch, so everything here is testable offline without network or Supabase.
 * Never logs tokens; never stores tokens in state.
 */
import { createHash, randomUUID } from 'node:crypto';

export const STATE_DIR = '.comics-state';
export const SINGLE_UPLOAD_LIMIT = 6 * 1024 * 1024; // 6 MiB (spec 7.2)
export const MAX_PAGE_BYTES = 20_971_520; // bucket file_size_limit
export const MAX_MANIFEST_BYTES = 262_144;
export const MAX_TEXT_BYTES = 8_000_000;
export const BUCKET = 'comic-pages';

/* ------------------------------------------------------------------ */
/* Canonical JSON + hashing                                            */
/* ------------------------------------------------------------------ */

/** Canonical JSON: recursively sorted object keys, no extra whitespace, UTF-8 (spec 7.1). */
export function canonicalJson(value) {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (t === 'string' || t === 'boolean') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return '[' + value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',') + ']';
  }
  if (t === 'object') {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
  }
  return 'null';
}

export function sha256Hex(input) {
  const h = createHash('sha256');
  if (typeof input === 'string') h.update(input, 'utf8');
  else h.update(input);
  return h.digest('hex');
}

/* ------------------------------------------------------------------ */
/* Text normalization (spec 4.3.8 step 4)                              */
/* ------------------------------------------------------------------ */

const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

/** Normalize text exactly like the DB: strip leading BOM, unify newlines, one trailing newline. */
export function normalizeText(text) {
  let v = String(text);
  if (v.length > 0 && v.charCodeAt(0) === 0xfeff) v = v.slice(1);
  v = v.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  v = v.replace(/\n+$/, '');
  return v + '\n';
}

/** Validate normalized text; returns null when valid, otherwise an error message. */
export function validateNormalizedText(normalized) {
  /* Mirrors PostgreSQL btrim(v_norm, E' \t\r\n'). */
  const trimmed = normalized.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
  const chars = [...trimmed].length;
  if (chars < 1 || chars > 2_000_000) return 'text must be 1..2000000 non-space characters after normalization';
  if (CONTROL_CHARS_RE.test(normalized)) return 'text contains forbidden control characters';
  return null;
}

/* ------------------------------------------------------------------ */
/* Manifest validation (mirror of public.comic_stage_import, 4.3.1)   */
/* ------------------------------------------------------------------ */

const RE_IMPORT_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const RE_INTERNAL_KEY = /^comic:[a-z0-9_]+:[A-Za-z0-9._:-]+$/;
const RE_SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const RE_DATE = /^\d{4}-\d{2}-\d{2}$/;
const RE_HEX64 = /^[a-f0-9]{64}$/;
const RE_COUNTRY = /^[A-Z]{2}$/;
const RE_LANG = /^[a-z]{2,3}(-[A-Z]{2})?$/;

export const WORK_KINDS = ['manga', 'manhwa', 'manhua', 'webtoon', 'comic', 'one_shot', 'novel', 'light_novel', 'web_novel'];
export const PUBLISHING_STATUSES = ['ongoing', 'completed', 'hiatus', 'cancelled', 'unknown'];
export const CHAPTER_KINDS = ['bonus', 'special', 'extra', 'one_shot']; // plus 'regular'
export const PAGE_FORMATS = ['webp', 'avif', 'jpeg', 'png'];
export const TEXT_FORMATS = ['markdown', 'plain'];
export const RIGHT_PERMISSIONS = ['metadata', 'cover', 'translation', 'hosting'];
export const TERRITORIES = ['RU', 'WORLDWIDE'];

export function isIsoDate(value) {
  if (typeof value !== 'string' || !RE_DATE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function todayIso(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function isObj(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function isStr(v) {
  return typeof v === 'string';
}
function isNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}
function strLen(s) {
  return [...s].length;
}
function trimmedLen(s) {
  return strLen(s.replace(/^ +| +$/g, ''));
}
function isAbsentOrNull(obj, key) {
  return !(key in obj) || obj[key] === null || obj[key] === undefined;
}
function hasOnlyKeys(obj, allowed) {
  return Object.keys(obj).every((k) => allowed.includes(k));
}

/**
 * Validate a manifest locally against schema v1. Returns a list of
 * { path, message } issues (empty list = valid). `opts.today` is an ISO date.
 */
export function validateManifest(manifest, opts = {}) {
  const today = opts.today ?? todayIso();
  const issues = [];
  const fail = (path, message) => issues.push({ path, message });

  if (!isObj(manifest)) {
    return [{ path: 'manifest', message: 'manifest must be a JSON object' }];
  }
  if (Buffer.byteLength(canonicalJson(manifest), 'utf8') > MAX_MANIFEST_BYTES) {
    fail('manifest', 'manifest exceeds 262144 bytes');
  }
  if (manifest.schema_version !== 1) fail('schema_version', 'must be 1');
  if (!isStr(manifest.import_key) || !RE_IMPORT_KEY.test(manifest.import_key)) {
    fail('import_key', 'must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$');
  }

  /* work */
  const work = manifest.work;
  if (!isObj(work)) {
    fail('work', 'must be an object');
  } else {
    if (!isStr(work.internal_key) || !RE_INTERNAL_KEY.test(work.internal_key)) {
      fail('work.internal_key', 'must match ^comic:[a-z0-9_]+:[A-Za-z0-9._:-]+$');
    }
    if (!isStr(work.slug) || !RE_SLUG.test(work.slug) || strLen(work.slug) > 120) {
      fail('work.slug', 'must match ^[a-z0-9]+(-[a-z0-9]+)*$ and be <= 120 chars');
    }
    if (!isStr(work.title_ru) || trimmedLen(work.title_ru) < 1 || strLen(work.title_ru) > 300) {
      fail('work.title_ru', 'must be 1..300 characters');
    }
    if (!isStr(work.kind) || !WORK_KINDS.includes(work.kind)) {
      fail('work.kind', `must be one of ${WORK_KINDS.join(', ')}`);
    }
    if (!isAbsentOrNull(work, 'description_ru')) {
      if (!isStr(work.description_ru) || strLen(work.description_ru) > 8000) {
        fail('work.description_ru', 'must be a string <= 8000 characters');
      }
    }
    if (!isAbsentOrNull(work, 'publication_year')) {
      const y = work.publication_year;
      if (!isNum(y) || !Number.isInteger(y) || y < 1900 || y > 2100) {
        fail('work.publication_year', 'must be an integer 1900..2100');
      }
    }
    if (!isAbsentOrNull(work, 'publishing_status')) {
      if (!isStr(work.publishing_status) || !PUBLISHING_STATUSES.includes(work.publishing_status)) {
        fail('work.publishing_status', `must be one of ${PUBLISHING_STATUSES.join(', ')}`);
      }
    }
    if (!isAbsentOrNull(work, 'country_code')) {
      if (!isStr(work.country_code) || !RE_COUNTRY.test(work.country_code)) {
        fail('work.country_code', 'must be two uppercase letters');
      }
    }
    if (!isAbsentOrNull(work, 'genres')) {
      const g = work.genres;
      if (!Array.isArray(g) || g.length > 32 || g.some((x) => !isStr(x) || trimmedLen(x) < 1 || strLen(x) > 64)) {
        fail('work.genres', 'must be an array of <= 32 non-empty strings (<= 64 chars)');
      }
    }
    if (!isAbsentOrNull(work, 'cover_url')) {
      if (!isStr(work.cover_url) || !work.cover_url.startsWith('https://') || strLen(work.cover_url) > 1000) {
        fail('work.cover_url', 'must be an https URL <= 1000 chars');
      }
    }
    if (!isAbsentOrNull(work, 'is_adult')) {
      if (typeof work.is_adult !== 'boolean' || work.is_adult === true) {
        fail('work.is_adult', 'adult content is not allowed in MVP (is_adult must be false)');
      }
    }
  }

  /* sources */
  const sourceKeys = new Set();
  const sources = manifest.sources;
  if (!Array.isArray(sources) || sources.length < 1 || sources.length > 8) {
    fail('sources', 'must be an array of 1..8 items');
  } else {
    sources.forEach((src, i) => {
      const p = `sources[${i}]`;
      if (!isObj(src)) {
        fail(p, 'must be an object');
        return;
      }
      if (!isStr(src.source_key) || !RE_IMPORT_KEY.test(src.source_key)) {
        fail(`${p}.source_key`, 'invalid source_key');
      } else if (sourceKeys.has(src.source_key)) {
        fail(`${p}.source_key`, 'duplicate source_key');
      } else {
        sourceKeys.add(src.source_key);
      }
      if (src.reading_mode !== 'licensed_hosted') fail(`${p}.reading_mode`, 'must be licensed_hosted');
      if (src.language !== 'ru') fail(`${p}.language`, 'must be ru');
      if (!isStr(src.source_name) || trimmedLen(src.source_name) < 1 || trimmedLen(src.source_name) > 120) {
        fail(`${p}.source_name`, 'must be 1..120 characters');
      }
      if (!isStr(src.terms_url) || !src.terms_url.startsWith('https://') || strLen(src.terms_url) > 500) {
        fail(`${p}.terms_url`, 'must be an https URL <= 500 chars');
      }
      if (!isAbsentOrNull(src, 'source_url')) {
        if (!isStr(src.source_url) || !src.source_url.startsWith('https://')) {
          fail(`${p}.source_url`, 'must be an https URL');
        }
      }
      if (!isAbsentOrNull(src, 'attribution_text')) {
        if (!isStr(src.attribution_text) || strLen(src.attribution_text) > 500) {
          fail(`${p}.attribution_text`, 'must be a string <= 500 characters');
        }
      }
    });
  }

  /* chapters */
  const chapterKeys = new Set();
  const chapterSource = new Map();
  const chapters = manifest.chapters;
  if (!Array.isArray(chapters) || chapters.length < 1 || chapters.length > 2000) {
    fail('chapters', 'must be an array of 1..2000 items');
  } else {
    chapters.forEach((ch, i) => {
      const p = `chapters[${i}]`;
      if (!isObj(ch)) {
        fail(p, 'must be an object');
        return;
      }
      if (!isStr(ch.chapter_key) || !RE_IMPORT_KEY.test(ch.chapter_key)) {
        fail(`${p}.chapter_key`, 'invalid chapter_key');
      } else if (chapterKeys.has(ch.chapter_key)) {
        fail(`${p}.chapter_key`, 'duplicate chapter_key');
      } else {
        chapterKeys.add(ch.chapter_key);
        chapterSource.set(ch.chapter_key, ch.source_key);
      }
      if (!isStr(ch.source_key) || !sourceKeys.has(ch.source_key)) {
        fail(`${p}.source_key`, 'must reference an existing source_key');
      }
      if (!isAbsentOrNull(ch, 'language') && ch.language !== 'ru') {
        fail(`${p}.language`, 'must be ru');
      }
      if (!isStr(ch.chapter_number_text) || trimmedLen(ch.chapter_number_text) < 1 || trimmedLen(ch.chapter_number_text) > 32) {
        fail(`${p}.chapter_number_text`, 'must be 1..32 characters');
      }
      const kind = isAbsentOrNull(ch, 'chapter_kind') ? 'regular' : ch.chapter_kind;
      if (kind !== 'regular' && !CHAPTER_KINDS.includes(kind)) {
        fail(`${p}.chapter_kind`, `must be regular or one of ${CHAPTER_KINDS.join(', ')}`);
      }
      if (kind === 'regular') {
        if (!isNum(ch.chapter_number) || ch.chapter_number <= 0) {
          fail(`${p}.chapter_number`, 'regular chapter requires chapter_number > 0');
        }
      } else if (!isAbsentOrNull(ch, 'chapter_number')) {
        fail(`${p}.chapter_number`, 'non-regular chapter must not set chapter_number');
      }
      if (!isAbsentOrNull(ch, 'title_ru')) {
        if (!isStr(ch.title_ru) || trimmedLen(ch.title_ru) < 1 || trimmedLen(ch.title_ru) > 300) {
          fail(`${p}.title_ru`, 'must be 1..300 characters');
        }
      }
      if (!isAbsentOrNull(ch, 'published_at')) {
        if (!isValidDateField(ch.published_at)) fail(`${p}.published_at`, 'must be a valid YYYY-MM-DD date');
      }
      const contentKind = ch.content_kind;
      if (contentKind !== 'images' && contentKind !== 'text') {
        fail(`${p}.content_kind`, 'must be images or text');
        return;
      }
      if (contentKind === 'images') {
        if (!isAbsentOrNull(ch, 'text')) fail(`${p}.text`, 'images chapter must not define text');
        const pages = ch.pages;
        if (!Array.isArray(pages) || pages.length < 1 || pages.length > 5000) {
          fail(`${p}.pages`, 'must be an array of 1..5000 pages');
          return;
        }
        const nums = new Set();
        pages.forEach((pg, j) => {
          const pp = `${p}.pages[${j}]`;
          if (!isObj(pg)) {
            fail(pp, 'must be an object');
            return;
          }
          if (!hasOnlyKeys(pg, ['page_number', 'sha256', 'width', 'height', 'format', 'byte_size'])) {
            fail(pp, 'unexpected keys (allowed: page_number, sha256, width, height, format, byte_size)');
          }
          if (!isNum(pg.page_number) || !Number.isInteger(pg.page_number) || pg.page_number < 1 || pg.page_number > 5000) {
            fail(`${pp}.page_number`, 'must be an integer 1..5000');
          } else if (nums.has(pg.page_number)) {
            fail(`${pp}.page_number`, 'duplicate page_number');
          } else {
            nums.add(pg.page_number);
          }
          if (!isStr(pg.sha256) || !RE_HEX64.test(pg.sha256)) fail(`${pp}.sha256`, 'must be 64 lowercase hex chars');
          if (!isNum(pg.width) || !Number.isInteger(pg.width) || pg.width < 1 || pg.width > 20000) {
            fail(`${pp}.width`, 'must be an integer 1..20000');
          }
          if (!isNum(pg.height) || !Number.isInteger(pg.height) || pg.height < 1 || pg.height > 20000) {
            fail(`${pp}.height`, 'must be an integer 1..20000');
          }
          if (!isStr(pg.format) || !PAGE_FORMATS.includes(pg.format)) {
            fail(`${pp}.format`, `must be one of ${PAGE_FORMATS.join(', ')}`);
          }
          if (!isNum(pg.byte_size) || !Number.isInteger(pg.byte_size) || pg.byte_size < 1 || pg.byte_size > MAX_PAGE_BYTES) {
            fail(`${pp}.byte_size`, `must be an integer 1..${MAX_PAGE_BYTES}`);
          }
        });
        if (nums.size > 0) {
          const min = Math.min(...nums);
          const max = Math.max(...nums);
          if (min !== 1 || max !== nums.size) {
            fail(`${p}.pages`, 'page numbering must be 1..N without gaps');
          }
        }
      } else {
        if (!isAbsentOrNull(ch, 'pages') && !(Array.isArray(ch.pages) && ch.pages.length === 0)) {
          fail(`${p}.pages`, 'text chapter must not define pages');
        }
        const text = ch.text;
        if (!isObj(text) || !hasOnlyKeys(text, ['format', 'sha256'])) {
          fail(`${p}.text`, 'text chapter requires text = {format, sha256}');
        } else {
          if (!isStr(text.format) || !TEXT_FORMATS.includes(text.format)) {
            fail(`${p}.text.format`, `must be one of ${TEXT_FORMATS.join(', ')}`);
          }
          if (!isStr(text.sha256) || !RE_HEX64.test(text.sha256)) fail(`${p}.text.sha256`, 'must be 64 lowercase hex chars');
        }
      }
    });
  }

  /* rights */
  const rightKeys = new Set();
  const hostingSources = new Set();
  let hasMetadata = false;
  let hasTranslation = false;
  const rights = manifest.rights;
  if (!Array.isArray(rights) || rights.length < 1 || rights.length > 16) {
    fail('rights', 'must be an array of 1..16 items');
  } else {
    rights.forEach((r, i) => {
      const p = `rights[${i}]`;
      if (!isObj(r)) {
        fail(p, 'must be an object');
        return;
      }
      if (!isStr(r.right_key) || !RE_IMPORT_KEY.test(r.right_key)) {
        fail(`${p}.right_key`, 'invalid right_key');
      } else if (rightKeys.has(r.right_key)) {
        fail(`${p}.right_key`, 'duplicate right_key');
      } else {
        rightKeys.add(r.right_key);
      }
      const perm = r.permission;
      if (!isStr(perm) || !RIGHT_PERMISSIONS.includes(perm)) {
        fail(`${p}.permission`, `must be one of ${RIGHT_PERMISSIONS.join(', ')}`);
      }
      if (!isStr(r.rights_holder) || trimmedLen(r.rights_holder) < 1 || trimmedLen(r.rights_holder) > 300) {
        fail(`${p}.rights_holder`, 'must be 1..300 characters');
      }
      if (!isStr(r.legal_basis) || trimmedLen(r.legal_basis) < 1 || trimmedLen(r.legal_basis) > 1000) {
        fail(`${p}.legal_basis`, 'must be 1..1000 characters');
      }
      if (!isStr(r.evidence_ref) || trimmedLen(r.evidence_ref) < 1 || trimmedLen(r.evidence_ref) > 500) {
        fail(`${p}.evidence_ref`, 'must be 1..500 characters');
      }
      let validFrom = null;
      if (!isAbsentOrNull(r, 'valid_from')) {
        if (!isValidDateField(r.valid_from)) fail(`${p}.valid_from`, 'must be a valid YYYY-MM-DD date');
        else validFrom = r.valid_from;
      }
      if (!isValidDateField(r.valid_until)) {
        fail(`${p}.valid_until`, 'must be a valid YYYY-MM-DD date');
      } else if (r.valid_until < today || (validFrom !== null && r.valid_until < validFrom)) {
        fail(`${p}.valid_until`, `must be >= today (${today}) and >= valid_from`);
      }
      const terr = r.territories;
      if (
        !Array.isArray(terr) ||
        terr.length < 1 ||
        terr.length > 2 ||
        terr.some((t) => !isStr(t) || !TERRITORIES.includes(t)) ||
        new Set(terr).size !== terr.length
      ) {
        fail(`${p}.territories`, 'must be a non-empty array without duplicates of RU / WORLDWIDE');
      }
      if (!isAbsentOrNull(r, 'chapters_all') && typeof r.chapters_all !== 'boolean') {
        fail(`${p}.chapters_all`, 'must be a boolean');
      }
      let allowed = [];
      if (!isAbsentOrNull(r, 'allowed_chapter_keys')) {
        if (!Array.isArray(r.allowed_chapter_keys) || r.allowed_chapter_keys.length > 5000) {
          fail(`${p}.allowed_chapter_keys`, 'must be an array of <= 5000 chapter keys');
        } else {
          allowed = r.allowed_chapter_keys;
          if (allowed.some((k) => !isStr(k) || !chapterKeys.has(k))) {
            fail(`${p}.allowed_chapter_keys`, 'must reference existing chapter_key values');
          } else if (new Set(allowed).size !== allowed.length) {
            fail(`${p}.allowed_chapter_keys`, 'duplicate chapter keys');
          }
        }
      }
      const chaptersAll = r.chapters_all === true;
      if (!chaptersAll && (perm === 'hosting' || perm === 'translation') && allowed.length === 0) {
        fail(`${p}.allowed_chapter_keys`, 'required when chapters_all = false');
      }
      if (perm === 'translation') {
        if (r.language !== 'ru') fail(`${p}.language`, 'translation right requires language = ru');
      } else if (!isAbsentOrNull(r, 'language')) {
        if (!isStr(r.language) || !RE_LANG.test(r.language)) fail(`${p}.language`, 'invalid language code');
      }
      if (perm === 'hosting') {
        if (!isStr(r.source_key) || !sourceKeys.has(r.source_key)) {
          fail(`${p}.source_key`, 'hosting right requires an existing source_key');
        } else {
          hostingSources.add(r.source_key);
        }
      } else if (!isAbsentOrNull(r, 'source_key')) {
        fail(`${p}.source_key`, 'source_key is only allowed for hosting rights');
      }
      if (perm === 'metadata') hasMetadata = true;
      if (perm === 'translation') hasTranslation = true;
    });
  }

  if (Array.isArray(rights) && rights.length >= 1 && rights.length <= 16) {
    if (!hasMetadata) fail('rights', 'metadata right is required');
    if (!hasTranslation) fail('rights', 'translation right is required');
    for (const sk of new Set(chapterSource.values())) {
      if (isStr(sk) && sourceKeys.has(sk) && !hostingSources.has(sk)) {
        fail('rights', `hosting right is required for source ${sk}`);
      }
    }
  }

  return issues;
}

function isValidDateField(value) {
  return isIsoDate(value);
}

/* ------------------------------------------------------------------ */
/* Argument parsing                                                    */
/* ------------------------------------------------------------------ */

export function parseArgs(argv) {
  const flags = {};
  const positional = [];
  const args = [...argv];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (typeof a === 'string' && a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
        continue;
      }
      const name = a.slice(2);
      const next = args[i + 1];
      if (next === undefined || (typeof next === 'string' && next.startsWith('--'))) {
        flags[name] = true;
      } else {
        flags[name] = next;
        i++;
      }
    } else {
      positional.push(a);
    }
  }
  return { command: positional[0] ?? '', positional: positional.slice(1), flags };
}

/* ------------------------------------------------------------------ */
/* Idempotency state                                                   */
/* ------------------------------------------------------------------ */

export function statePath(dir, importId) {
  return `${dir.replace(/[\\/]+$/, '')}/${importId}.json`;
}

export function loadState(fs, dir, importId) {
  const file = statePath(dir, importId);
  try {
    if (!fs.existsSync(file)) return { requests: {} };
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isObj(parsed) || !isObj(parsed.requests)) return { requests: {} };
    return parsed;
  } catch {
    return { requests: {} };
  }
}

export function saveState(fs, dir, importId, state) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(statePath(dir, importId), JSON.stringify(state, null, 2) + '\n', 'utf8');
}

/**
 * Resolve a request_key for an operation (spec 7.1): an explicit key wins;
 * otherwise the same operation with the same canonical body reuses the stored
 * key (retry after a network failure → deduped: true), and a different body
 * gets a fresh UUID. Mutates `state.requests[opKey]`.
 * @param {Record<string, any>} state
 * @param {string} opKey
 * @param {string} bodyHash
 * @param {string|null|undefined} explicitKey
 * @param {() => string} [gen]
 */
export function resolveRequest(state, opKey, bodyHash, explicitKey, gen = randomUUID) {
  if (!isObj(state.requests)) state.requests = {};
  const explicit = typeof explicitKey === 'string' && explicitKey.length > 0 ? explicitKey : null;
  const prev = state.requests[opKey];
  if (explicit) {
    state.requests[opKey] = { key: explicit, hash: bodyHash };
    return { key: explicit, hash: bodyHash, reused: false };
  }
  if (prev && prev.hash === bodyHash && typeof prev.key === 'string') {
    return { key: prev.key, hash: bodyHash, reused: true };
  }
  const key = gen();
  state.requests[opKey] = { key, hash: bodyHash };
  return { key, hash: bodyHash, reused: false };
}

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

export class CliError extends Error {
  constructor(message, exitCode = 1, extra = {}) {
    super(message);
    this.name = 'CliError';
    this.exitCode = exitCode;
    Object.assign(this, extra);
  }
}

export class RpcCallError extends CliError {
  constructor(message, code, details = null, httpStatus = 0) {
    super(message, 1, { code, details, httpStatus });
    this.name = 'RpcCallError';
  }
}

export const ERROR_HINTS = {
  AUTH_REQUIRED: 'нужен JWT оператора (COMICS_OPERATOR_ACCESS_TOKEN или --token-file)',
  ROLE_REQUIRED: 'у пользователя нет требуемой активной роли в comic_pipeline_actors',
  SELF_REVIEW_FORBIDDEN: 'нельзя проверять собственное действие',
  FORBIDDEN_OWNERSHIP: 'объект принадлежит другому оператору',
  FORBIDDEN: 'действие запрещено',
  INVALID_ARGUMENT: 'некорректные аргументы запроса',
  MANIFEST_INVALID: 'манифест не прошёл валидацию (см. detail — путь поля)',
  INVALID_STATE: 'текущее состояние импорта/главы не допускает действие',
  ALREADY_REVIEWED: 'право уже проверено и неизменяемо',
  ALREADY_PUBLISHED: 'работа уже опубликована',
  NOT_PUBLISHED: 'работа не опубликована',
  GATE_FAILED: 'не выполнены гейты публикации/проверки (см. detail)',
  CONTENT_LOCKED: 'зарегистрированный контент неизменяем',
  CONTENT_REJECTED: 'фактический контент не совпал с манифестом',
  REQUEST_KEY_CONFLICT: 'request_key уже использован с другим телом запроса; нужен новый ключ (--request-key или новая команда)',
  LEGACY_RIGHT: 'legacy-право нельзя менять этим контуром',
  WORK_LIVE_EDIT_FORBIDDEN: 'опубликованную работу нельзя менять через импорт',
  NOT_FOUND: 'объект не найден',
};

export function formatError(error) {
  if (error instanceof RpcCallError) {
    const hint = ERROR_HINTS[error.code];
    let out = `RPC error ${error.code}: ${error.message}`;
    if (error.details) out += ` (detail: ${typeof error.details === 'string' ? error.details : JSON.stringify(error.details)})`;
    if (hint) out += `\n  ${hint}`;
    return out;
  }
  return error instanceof Error ? error.message : String(error);
}

/* ------------------------------------------------------------------ */
/* HTTP: PostgREST, Storage, verifier                                  */
/* ------------------------------------------------------------------ */

export function createRpcClient({ url, anonKey, token, fetchImpl = fetch }) {
  const base = String(url).replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) throw new CliError('Supabase URL must start with http(s)://', 2);
  if (!anonKey) throw new CliError('Supabase anon key is required', 2);
  if (!token) throw new CliError('operator access token is required', 2);

  async function rpc(name, args) {
    let res;
    try {
      res = await fetchImpl(`${base}/rest/v1/rpc/${name}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          apikey: anonKey,
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(args ?? {}),
      });
    } catch (e) {
      throw new CliError(`network error calling ${name}: ${e instanceof Error ? e.message : String(e)}`, 1, { network: true });
    }
    const text = await res.text();
    let body = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    }
    if (!res.ok) {
      const err = isObj(body) ? body : {};
      throw new RpcCallError(
        typeof err.message === 'string' && err.message ? err.message : `HTTP ${res.status}`,
        typeof err.code === 'string' && err.code ? err.code : String(res.status),
        err.details ?? null,
        res.status,
      );
    }
    return body;
  }

  return { base, rpc };
}

export function mimeForFormat(format) {
  switch (String(format).toLowerCase()) {
    case 'png':
      return 'image/png';
    case 'jpeg':
    case 'jpg':
      return 'image/jpeg';
    case 'webp':
      return 'image/webp';
    case 'avif':
      return 'image/avif';
    default:
      return null;
  }
}

export function encodeStoragePath(objectName) {
  return String(objectName).split('/').map(encodeURIComponent).join('/');
}

function toBytes(data) {
  if (data instanceof Uint8Array) return data;
  if (typeof data === 'string') return new TextEncoder().encode(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return new Uint8Array(data ?? []);
}

async function storageError(res, prefix) {
  let detail = '';
  try {
    const text = await res.text();
    if (text) {
      try {
        const j = JSON.parse(text);
        detail = j && (j.message || j.error || j.statusCode) ? String(j.message || j.error || j.statusCode) : text.slice(0, 200);
      } catch {
        detail = text.slice(0, 200);
      }
    }
  } catch {
    /* ignore body read errors */
  }
  return new CliError(`${prefix}: HTTP ${res.status}${detail ? ' — ' + detail : ''}`, 1, { httpStatus: res.status });
}

/** Single-request upload (files <= 6 MiB): POST /storage/v1/object/<bucket>/<path>, x-upsert: false. */
export async function uploadSingle({ url, anonKey, token, bucket = BUCKET, objectName, bytes, contentType, fetchImpl = fetch }) {
  const base = String(url).replace(/\/+$/, '');
  const body = toBytes(bytes);
  const res = await fetchImpl(`${base}/storage/v1/object/${bucket}/${encodeStoragePath(objectName)}`, {
    method: 'POST',
    headers: {
      apikey: anonKey,
      Authorization: `Bearer ${token}`,
      'Content-Type': contentType,
      'x-upsert': 'false',
    },
    body,
  });
  if (!res.ok) throw await storageError(res, `upload failed for ${objectName}`);
  const text = await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  return { method: 'single', objectName, status: res.status, response: parsed };
}

function b64(value) {
  return Buffer.from(String(value), 'utf8').toString('base64');
}

/**
 * Resumable TUS upload (files > 6 MiB) per spec 7.2:
 * endpoint /storage/v1/upload/resumable, metadata bucketName/objectName/contentType,
 * Authorization: Bearer <operator JWT>, x-upsert: false, PATCH chunks of 6 MiB.
 */
export async function uploadTus({
  url,
  anonKey,
  token,
  bucket = BUCKET,
  objectName,
  bytes,
  contentType,
  fetchImpl = fetch,
  chunkSize = SINGLE_UPLOAD_LIMIT,
}) {
  const base = String(url).replace(/\/+$/, '');
  const body = toBytes(bytes);
  const metadata = [
    `bucketName ${b64(bucket)}`,
    `objectName ${b64(objectName)}`,
    `contentType ${b64(contentType)}`,
  ].join(',');

  const create = await fetchImpl(`${base}/storage/v1/upload/resumable`, {
    method: 'POST',
    headers: {
      apikey: anonKey,
      Authorization: `Bearer ${token}`,
      'tus-resumable': '1.0.0',
      'upload-length': String(body.length),
      'upload-metadata': metadata,
      'x-upsert': 'false',
    },
  });
  if (!create.ok) throw await storageError(create, `TUS create failed for ${objectName}`);
  const location = create.headers.get('location') || create.headers.get('Location');
  if (!location) throw new CliError(`TUS create for ${objectName}: missing Location header`, 1);
  const uploadUrl = new URL(location, base + '/').toString();

  let offset = 0;
  let guard = 0;
  while (offset < body.length) {
    guard += 1;
    if (guard > 10_000) throw new CliError(`TUS upload for ${objectName}: too many chunks`, 1);
    const chunk = body.subarray(offset, Math.min(offset + chunkSize, body.length));
    const patch = await fetchImpl(uploadUrl, {
      method: 'PATCH',
      headers: {
        apikey: anonKey,
        Authorization: `Bearer ${token}`,
        'tus-resumable': '1.0.0',
        'upload-offset': String(offset),
        'Content-Type': 'application/offset+octet-stream',
      },
      body: chunk,
    });
    if (patch.status === 409) {
      const serverOffset = Number(patch.headers.get('upload-offset'));
      if (Number.isFinite(serverOffset) && serverOffset >= 0 && serverOffset <= body.length) {
        offset = serverOffset;
        continue;
      }
      throw await storageError(patch, `TUS upload conflict for ${objectName}`);
    }
    if (patch.status !== 204 && patch.status !== 200) throw await storageError(patch, `TUS upload failed for ${objectName}`);
    const next = Number(patch.headers.get('upload-offset'));
    offset = Number.isFinite(next) ? next : offset + chunk.length;
  }
  return { method: 'tus', objectName, status: 200, response: null };
}

/** Choose single upload (<= 6 MiB) or resumable TUS (> 6 MiB). */
export async function uploadObject(opts) {
  const body = toBytes(opts.bytes);
  const contentType = opts.contentType ?? mimeForFormat(opts.format ?? '');
  if (!contentType) throw new CliError(`unsupported page format: ${opts.format}`, 2);
  const params = { ...opts, bytes: body, contentType };
  if (body.length > SINGLE_UPLOAD_LIMIT) return uploadTus(params);
  return uploadSingle(params);
}

/** Call the trusted verifier route with the operator JWT. */
export async function callVerify({ baseUrl, token, verificationId, fetchImpl = fetch, timeoutMs = 60_000 }) {
  const base = String(baseUrl).replace(/\/+$/, '');
  let res;
  try {
    res = await fetchImpl(`${base}/api/comics/pipeline/verify-content`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ verification_id: verificationId }),
      signal: timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined,
    });
  } catch (e) {
    throw new CliError(`verifier request failed: ${e instanceof Error ? e.message : String(e)}`, 1, { network: true });
  }
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!res.ok) {
    const err = isObj(body) ? body : {};
    throw new RpcCallError(
      typeof err.error === 'string' && err.error ? err.error : `HTTP ${res.status}`,
      typeof err.error === 'string' && err.error ? err.error : String(res.status),
      err.detail ?? null,
      res.status,
    );
  }
  return body;
}

/* ------------------------------------------------------------------ */
/* View helpers                                                        */
/* ------------------------------------------------------------------ */

export function findChapter(view, chapterKey) {
  const chapters = Array.isArray(view?.chapters) ? view.chapters : [];
  return chapters.find((c) => c && c.chapter_key === chapterKey) ?? null;
}

/** @param {any} view @param {string|null} [chapterKey] */
export function buildUploadPlan(view, chapterKey = null) {
  const pages = Array.isArray(view?.pages) ? view.pages : [];
  const chapters = Array.isArray(view?.chapters) ? view.chapters : [];
  const byKey = new Map(chapters.map((c) => [c.chapter_key, c]));
  const filtered = pages.filter((p) => (chapterKey ? p.chapter_key === chapterKey : true));
  const groups = new Map();
  for (const p of filtered) {
    const ch = byKey.get(p.chapter_key) ?? null;
    const verification = ch?.verification ?? null;
    if (!groups.has(p.chapter_key)) {
      groups.set(p.chapter_key, {
        chapter_key: p.chapter_key,
        chapter_id: p.chapter_id ?? ch?.chapter_id ?? null,
        verification,
        content_registered: ch?.content_registered ?? false,
        pages: [],
      });
    }
    groups.get(p.chapter_key).pages.push({
      page_number: p.page_number,
      storage_path: p.storage_path,
      format: p.format,
      byte_size: p.byte_size,
      sha256: p.sha256,
    });
  }
  return [...groups.values()];
}

export function summarizeImport(view) {
  const imp = view?.import ?? {};
  const chapters = Array.isArray(view?.chapters) ? view.chapters : [];
  const rights = Array.isArray(view?.rights) ? view.rights : [];
  const sources = Array.isArray(view?.sources) ? view.sources : [];
  const count = (arr, pred) => arr.filter(pred).length;
  return {
    import: {
      id: imp.id,
      import_key: imp.import_key,
      status: imp.status,
      manifest_sha256: imp.manifest_sha256,
      submitted_at: imp.submitted_at ?? null,
      rejected_at: imp.rejected_at ?? null,
      rejection_reason: imp.rejection_reason ?? null,
    },
    work: {
      id: view?.work?.id ?? imp.work_id ?? null,
      slug: view?.work?.slug ?? null,
      title_ru: view?.work?.title_ru ?? null,
      publication_status: view?.work?.publication_status ?? null,
      published_at: view?.work?.published_at ?? null,
      metadata_review_status: view?.work?.metadata_review_status ?? null,
    },
    sources: sources.map((s) => ({
      source_key: s.source_key,
      source_name: s.source_name,
      terms_review_status: s.terms_review_status,
      is_active: s.is_active,
    })),
    rights: {
      total: rights.length,
      pending: count(rights, (r) => r.status === 'pending_review'),
      approved: count(rights, (r) => r.status === 'approved'),
      rejected: count(rights, (r) => r.status === 'rejected'),
    },
    chapters: chapters.map((c) => ({
      chapter_key: c.chapter_key,
      content_kind: c.content_kind,
      content_registered: c.content_registered,
      availability: c.availability,
      verification: c.verification ?? null,
    })),
  };
}