import type { WorkKind } from '@/lib/account/library';
import type { FeedbackAction } from '@/lib/social/validation';

/**
 * Детерминированный гибридный ранкер рекомендаций (не ML).
 * Компоненты: контентная жанровая аффинность по истории/оценкам/избранному,
 * коллаборативный сигнал по похожим пользователям, качество/популярность каталога,
 * штраф за однообразие жанров (diversity). Каждый результат объясним причинами.
 */

export interface RecoCandidate {
  kind: WorkKind;
  id: string;
  title: string;
  genres: string[];
  score: number; // 0..10
  popularity: number; // 0..100000
  year?: number | null;
  poster?: string | null;
  /** Для комиксов: публичная проекция, русский текст, публикация и права подтверждены. */
  isPublic?: boolean;
  language?: string | null;
  published?: boolean;
  rightsCleared?: boolean;
  deleted?: boolean;
}

export interface RecoSignal {
  kind: WorkKind;
  id: string;
  weight: number; // 1..5 (история=2, избранное=3, высокая оценка=4)
}

export interface RecoFeedback {
  kind: WorkKind;
  work_id: string;
  action: FeedbackAction;
  genres?: string[];
}

export interface RecoUserProfile {
  signals: RecoSignal[];
  /** Оценки пользователя: work key -> 1..10. */
  ratings?: Array<{ kind: WorkKind; id: string; rating: number }>;
  /** История других пользователей: uid -> список ключей kind:id. */
  otherHistories?: Record<string, string[]>;
  /** Ключи kind:id, которые нужно исключить (просмотрено, скрыто, заблокировано, удалено). */
  excluded?: string[];
  feedback?: RecoFeedback[];
  /** Владелец профиля (для логов/детерминизма; в выдачу не попадает). */
  userId?: string;
}

export interface RecoReason {
  code: 'genre_affinity' | 'similar_users' | 'quality' | 'popular' | 'cold_start' | 'diversity';
  text: string;
}

export interface RecoItem {
  kind: WorkKind;
  id: string;
  title: string;
  genres: string[];
  poster: string | null;
  score: number;
  reasons: RecoReason[];
}

export interface RecoResult {
  algorithm: 'hybrid-v1-deterministic';
  mode: 'personalized' | 'cold_start';
  items: RecoItem[];
}

export interface RecoOptions {
  limit?: number;
  excludeKeys?: string[];
  /** Максимум целей рекомендаций; по умолчанию 24. */
  maxPerGenre?: number;
}

export function workKey(kind: string, id: string): string {
  return `${kind}:${id}`;
}

/** Комиксы попадают в рекомендации только при выполнении всех публичных гейтов. */
export function isComicsEligible(c: RecoCandidate): boolean {
  if (c.kind !== 'comics') return true;
  return Boolean(c.isPublic === true && c.language === 'ru' && c.published === true && c.rightsCleared === true && c.deleted !== true);
}

/** Публичные и нескрытые кандидаты без дублей: первый по порядку каталога побеждает. */
export function filterCandidates(candidates: RecoCandidate[]): RecoCandidate[] {
  const seen = new Set<string>();
  const out: RecoCandidate[] = [];
  for (const c of candidates) {
    if (!c || !c.id || c.deleted === true) continue;
    if (c.kind !== 'anime' && c.kind !== 'comics') continue;
    if (!isComicsEligible(c)) continue;
    const key = workKey(c.kind, c.id);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
  }
  return out;
}

function normGenres(genres: string[] | undefined | null): string[] {
  return [...new Set((genres ?? []).map((g) => String(g).trim().toLowerCase()).filter(Boolean))];
}

function primaryGenre(genres: string[]): string {
  return [...genres].sort()[0] ?? '';
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Ранжирование. Полностью детерминировано: одинаковый вход → одинаковый выход
 * (сортировка по score desc, затем по kind/id asc). Никаких случайных величин.
 */
export function recommend(candidates: RecoCandidate[], profile: RecoUserProfile | null | undefined, options: RecoOptions = {}): RecoResult {
  const limit = Math.max(1, Math.min(50, options.limit ?? 12));
  const maxPerGenre = Math.max(1, options.maxPerGenre ?? 3);
  const pool = filterCandidates(candidates);
  const byKey = new Map(pool.map((c) => [workKey(c.kind, c.id), c]));

  const signals = profile?.signals ?? [];
  const feedback = profile?.feedback ?? [];
  const excluded = new Set<string>([...(profile?.excluded ?? []), ...(options.excludeKeys ?? [])]);
  for (const s of signals) excluded.add(workKey(s.kind, s.id));
  for (const f of feedback) {
    if (f.action === 'not_interested' || f.action === 'hide' || f.action === 'already_watched') excluded.add(workKey(f.kind, f.work_id));
  }
  const dislikedGenres = new Map<string, number>();
  for (const f of feedback) {
    if (f.action !== 'less_like_this') continue;
    excluded.add(workKey(f.kind, f.work_id));
    const gs = f.genres?.length ? normGenres(f.genres) : normGenres(byKey.get(workKey(f.kind, f.work_id))?.genres);
    for (const g of gs) dislikedGenres.set(g, (dislikedGenres.get(g) ?? 0) + 1);
  }
  for (const r of profile?.ratings ?? []) {
    excluded.add(workKey(r.kind, r.id));
    if (r.rating <= 4) {
      const gs = normGenres(byKey.get(workKey(r.kind, r.id))?.genres);
      for (const g of gs) dislikedGenres.set(g, (dislikedGenres.get(g) ?? 0) + 0.5);
    }
  }

  // Жанровая аффинность из сигналов и высоких оценок.
  const genreWeights = new Map<string, number>();
  const sourceByGenre = new Map<string, string>();
  const addGenres = (kind: WorkKind, id: string, weight: number) => {
    const c = byKey.get(workKey(kind, id));
    if (!c) return;
    for (const g of normGenres(c.genres)) {
      genreWeights.set(g, (genreWeights.get(g) ?? 0) + weight);
      if (!sourceByGenre.has(g)) sourceByGenre.set(g, c.title);
    }
  };
  for (const s of signals) addGenres(s.kind, s.id, Math.max(0, Math.min(5, s.weight)));
  for (const r of profile?.ratings ?? []) {
    if (r.rating >= 8) addGenres(r.kind, r.id, (r.rating - 7) / 2 + 1);
  }

  // Коллаборативный сигнал: похожие пользователи по пересечению сигналов.
  const collab = new Map<string, number>();
  const similarUsers = new Set<string>();
  const mine = [...new Set(signals.map((s) => workKey(s.kind, s.id)))];
  if (mine.length >= 1 && profile?.otherHistories) {
    const mineSet = new Set(mine);
    for (const uid of Object.keys(profile.otherHistories).sort()) {
      if (profile.userId && uid === profile.userId) continue;
      const theirs = [...new Set(profile.otherHistories[uid])].filter((k) => byKey.has(k) || mineSet.has(k));
      let inter = 0;
      for (const k of theirs) if (mineSet.has(k)) inter += 1;
      if (inter < 1) continue;
      const denom = Math.max(1, Math.sqrt(mineSet.size) * Math.sqrt(theirs.length));
      const sim = inter / denom;
      // один общий тайтл при большой истории — слабый сигнал; порог 0.15
      if (sim < 0.15) continue;
      similarUsers.add(uid);
      for (const k of theirs) {
        if (mineSet.has(k)) continue;
        collab.set(k, (collab.get(k) ?? 0) + sim);
      }
    }
  }

  const totalGenreWeight = [...genreWeights.values()].reduce((a, b) => a + b, 0);
  const hasPersonalSignals = totalGenreWeight > 0 || collab.size > 0;

  interface Scored {
    c: RecoCandidate;
    score: number;
    reasons: RecoReason[];
    primary: string;
  }
  const scored: Scored[] = [];
  for (const c of pool) {
    const key = workKey(c.kind, c.id);
    if (excluded.has(key)) continue;
    const gs = normGenres(c.genres);
    const quality = Math.max(0, Math.min(10, c.score)) * 1.6; // 0..16
    const popularity = Math.log10(1 + Math.max(0, c.popularity)) * 1.1; // ~0..6
    let genrePart = 0;
    const matched: Array<{ g: string; w: number }> = [];
    if (totalGenreWeight > 0) {
      for (const g of gs) {
        const w = genreWeights.get(g);
        if (w && w > 0) {
          // Нормируем на число жанров кандидата, чтобы многожанровые не доминировали.
          const contribution = (w / totalGenreWeight) * 14;
          genrePart += contribution;
          matched.push({ g, w });
        }
      }
      genrePart = Math.min(22, genrePart);
    }
    const collabRaw = collab.get(key) ?? 0;
    const collabPart = Math.min(12, collabRaw * 8);
    const penalty = gs.reduce((acc, g) => acc + (dislikedGenres.get(g) ?? 0), 0) * 3.5;
    if (hasPersonalSignals && genrePart === 0 && collabPart === 0) continue; // нерелевантно профилю

    const score = genrePart + collabPart + quality + popularity - penalty;
    if (score <= 0) continue;
    const reasons: RecoReason[] = [];
    if (matched.length) {
      const top = matched.sort((a, b) => b.w - a.w || a.g.localeCompare(b.g))[0];
      const source = sourceByGenre.get(top.g);
      reasons.push({
        code: 'genre_affinity',
        text: source ? `Жанр «${top.g}» — как в «${source}», который вам близок` : `Ваш жанр «${top.g}»`,
      });
    }
    if (collabPart > 0) {
      reasons.push({ code: 'similar_users', text: `Похожие пользователи (${similarUsers.size}) тоже добавляют это в подборки` });
    }
    if (quality >= 12) reasons.push({ code: 'quality', text: `Высокий рейтинг: ${round2(c.score)} из 10` });
    if (popularity >= 4.2) reasons.push({ code: 'popular', text: 'Популярно в сообществе AniNova' });
    if (!reasons.length) reasons.push({ code: hasPersonalSignals ? 'quality' : 'cold_start', text: hasPersonalSignals ? 'Хорошо сочетается с вашей подборкой' : 'Популярное в каталоге — начните с него' });
    scored.push({ c, score, reasons, primary: primaryGenre(gs) });
  }

  // Холодный старт: без сигналов — по качеству и популярности.
  if (!hasPersonalSignals) {
    for (const s of scored) {
      s.reasons = [
        { code: 'cold_start', text: 'Холодный старт: популярное и высоко оценённое в каталоге' },
        ...(s.c.score >= 7.5 ? [{ code: 'quality' as const, text: `Рейтинг ${round2(s.c.score)} из 10` }] : []),
      ];
    }
  }

  scored.sort((a, b) => b.score - a.score || a.c.kind.localeCompare(b.c.kind) || a.c.id.localeCompare(b.c.id));

  // Diversity: не более maxPerGenre в выдаче для одного основного жанра.
  const picked: Scored[] = [];
  const genreCount = new Map<string, number>();
  for (const s of scored) {
    if (picked.length >= limit) break;
    const used = genreCount.get(s.primary) ?? 0;
    if (s.primary && used >= maxPerGenre) continue;
    if (s.primary) genreCount.set(s.primary, used + 1);
    picked.push(s);
  }

  const items: RecoItem[] = picked.map((s) => ({
    kind: s.c.kind,
    id: s.c.id,
    title: s.c.title,
    genres: s.c.genres,
    poster: s.c.poster ?? null,
    score: round2(s.score),
    reasons: s.reasons,
  }));
  return { algorithm: 'hybrid-v1-deterministic', mode: hasPersonalSignals ? 'personalized' : 'cold_start', items };
}

/** Комиксы в API рекомендаций: только публичная проекция и все гейты. */
export function comicsCandidatesFromPublic(rows: Array<Record<string, unknown>>): RecoCandidate[] {
  const out: RecoCandidate[] = [];
  for (const r of rows) {
    const title = typeof r.title === 'string' ? r.title : '';
    const id = typeof r.slug === 'string' ? r.slug : typeof r.work_id === 'string' ? r.work_id : '';
    if (!id || !title) continue;
    const c: RecoCandidate = {
      kind: 'comics',
      id,
      title,
      genres: Array.isArray(r.genres) ? (r.genres as unknown[]).filter((g): g is string => typeof g === 'string') : [],
      score: typeof r.score === 'number' ? r.score : 0,
      popularity: typeof r.popularity === 'number' ? r.popularity : 0,
      year: typeof r.year === 'number' ? r.year : null,
      poster: typeof r.poster === 'string' ? r.poster : null,
      isPublic: r.is_public === true,
      language: typeof r.language === 'string' ? r.language : null,
      published: r.published === true,
      rightsCleared: r.rights_cleared === true,
      deleted: r.deleted === true,
    };
    if (isComicsEligible(c)) out.push(c);
  }
  return out;
}
