import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { hasAnyRole, hasRole, isUuid, mapRpcError, roleLabel, type Whoami } from '@/lib/comics/admin';
import { loadComicsAdmin } from '@/lib/comics/admin-page';
import { Badge, ErrorPanel, Field, Hidden, Row, fmtJson, fmtText, fmtTs, formStyle } from '../_ui';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Comics · карточка импорта',
  robots: { index: false, follow: false },
};

interface SourceRow {
  source_id?: string;
  source_key?: string;
  source_name?: string;
  reading_mode?: string;
  language?: string;
  source_url?: string | null;
  terms_url?: string | null;
  terms_review_status?: string;
  terms_checked_at?: string | null;
  terms_reviewed_by?: string | null;
  attribution_text?: string | null;
  is_active?: boolean;
}

interface ChapterRow {
  chapter_id?: string;
  chapter_key?: string;
  source_id?: string;
  chapter_number_text?: string;
  chapter_kind?: string;
  title_ru?: string | null;
  published_at?: string | null;
  availability?: string;
  content_kind?: string;
  content_registered?: boolean;
  verification?: { id?: string; status?: string; rejection_code?: string | null } | null;
}

interface RightRow {
  right_id?: string;
  right_key?: string;
  permission?: string;
  reading_source_id?: string | null;
  status?: string;
  rights_holder?: string | null;
  legal_basis?: string | null;
  evidence_ref?: string | null;
  valid_from?: string | null;
  valid_until?: string | null;
  territories?: string[] | null;
  chapters_all?: boolean;
  allowed_chapter_keys?: string[] | null;
  language?: string | null;
  notes_internal?: string | null;
  reviewed_by?: string | null;
  reviewed_at?: string | null;
}

interface PageRow {
  chapter_key?: string;
  chapter_id?: string;
  page_number?: number;
  storage_path?: string;
  sha256?: string;
  width?: number;
  height?: number;
  format?: string;
  byte_size?: number;
}

interface ImportView {
  import?: Record<string, unknown>;
  work?: Record<string, unknown>;
  sources?: SourceRow[];
  chapters?: ChapterRow[];
  rights?: RightRow[];
  pages?: PageRow[];
}

const KINDS = ['manga', 'manhwa', 'manhua', 'webtoon', 'comic', 'one_shot', 'novel', 'light_novel', 'web_novel'];
const PUBLISHING = ['ongoing', 'completed', 'hiatus', 'cancelled', 'unknown'];
const TITLE_STATUS = ['', 'editorially_verified', 'source_verified'];
const RATING_STATUS = ['', 'unknown', 'verified_non_adult'];

function statusTone(status: string | undefined): 'neutral' | 'ok' | 'warn' | 'danger' {
  if (status === 'approved' || status === 'confirmed' || status === 'published') return 'ok';
  if (status === 'pending_review' || status === 'pending' || status === 'needs_review' || status === 'submitted') return 'warn';
  if (status === 'rejected' || status === 'cancelled' || status === 'expired') return 'danger';
  return 'neutral';
}

function sv(record: Record<string, unknown> | undefined, key: string): string {
  const v = record?.[key];
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') return fmtJson(v);
  return String(v);
}

function actionForm(action: string, children: React.ReactNode) {
  return (
    <form
      method="post"
      action={`/api/admin/comics/${action}`}
      style={{ marginTop: 12, paddingTop: 12, borderTop: '1px solid #2a2f3a' }}
    >
      {children}
    </form>
  );
}

export default async function AdminComicsCardPage({
  params,
  searchParams,
}: {
  params: Promise<{ importId: string }>;
  searchParams: Promise<{ flash?: string; action?: string }>;
}) {
  const { importId } = await params;
  const sp = await searchParams;
  const ctx = await loadComicsAdmin(`/admin/comics/${importId}`);
  if (!isUuid(importId)) notFound();

  const roles: Whoami = ctx.whoami;
  const canReview = hasRole(roles, 'rights_reviewer');
  const canPublish = hasRole(roles, 'publisher');
  const canRevoke = hasAnyRole(roles, ['rights_reviewer', 'publisher']);

  let view: ImportView | null = null;
  let error: { code: string; message: string; detail: string | null } | null = null;
  try {
    const res = await ctx.supabase.rpc('comic_import_view', { p_import_id: importId });
    if (res.error) error = mapRpcError(res.error);
    else view = (res.data ?? {}) as ImportView;
  } catch (e) {
    error = mapRpcError({ message: e instanceof Error ? e.message : 'rpc_failed' });
  }

  const imp = view?.import ?? {};
  const work = view?.work ?? {};
  const workId = sv(work, 'id');
  const sources = Array.isArray(view?.sources) ? view!.sources! : [];
  const chapters = Array.isArray(view?.chapters) ? view!.chapters! : [];
  const rights = Array.isArray(view?.rights) ? view!.rights! : [];
  const pages = Array.isArray(view?.pages) ? view!.pages! : [];
  const importStatus = sv(imp, 'status');
  const pubStatus = sv(work, 'publication_status');
  const canReviewImport = canReview && (importStatus === 'staged' || importStatus === 'submitted');

  return (
    <div>
      <header className="page-head">
        <h1>Импорт · {sv(work, 'title_ru') || '—'}</h1>
        <p>
          {ctx.email || ctx.userId} · роли: {roles.roles.map((r) => roleLabel(r)).join(', ')}
        </p>
      </header>

      {sp.flash === 'ok' ? (
        <div className="panel" role="status" style={{ marginTop: 12, borderColor: '#2a6b47' }}>
          <p style={{ margin: 0 }}>Действие выполнено{sp.action ? `: ${sp.action}` : ''}.</p>
        </div>
      ) : null}

      {error ? (
        <ErrorPanel code={error.code} message={error.message} detail={error.detail} />
      ) : (
        <>
          <section className="panel" style={{ marginTop: 12 }}>
            <h2 className="section-title">Сводка</h2>
            <Row k="Импорт" v={<code>{importId}</code>} />
            <Row k="Ключ импорта" v={sv(imp, 'import_key') || '—'} />
            <Row k="Статус импорта" v={<Badge tone={statusTone(importStatus)}>{importStatus || '—'}</Badge>} />
            <Row k="Работа" v={`${sv(work, 'slug') || '—'} · ${sv(work, 'kind') || '—'}`} />
            <Row k="Публикация" v={<Badge tone={statusTone(pubStatus)}>{pubStatus || '—'}</Badge>} />
            <Row k="Метаданные" v={sv(work, 'metadata_review_status') || '—'} />
            <Row k="Отправлен" v={fmtTs(imp.submitted_at)} />
            <Row k="Импортирован" v={fmtTs(imp.imported_at)} />
            {sv(imp, 'rejected_at') ? <Row k="Отклонён" v={`${fmtTs(imp.rejected_at)} — ${sv(imp, 'rejection_reason')}`} /> : null}
            <Row
              k="Журнал работы"
              v={
                isUuid(workId) ? (
                  <Link href={`/admin/comics/audit/${workId}?import=${importId}`}>Открыть журнал событий</Link>
                ) : (
                  '—'
                )
              }
            />
            <Row k="Назад" v={<Link href="/admin/comics">← К очереди</Link>} />
          </section>

          {canReviewImport || canPublish ? (
            <section className="panel" style={{ marginTop: 16 }}>
              <h2 className="section-title">Решение по импорту и публикации</h2>

              {canReviewImport ? (
                <div>
                  <p className="panel__note" style={{ margin: 0 }}>
                    Отклонить импорт целиком: все ожидающие права станут rejected, ожидающие верификации — cancelled.
                  </p>
                  {actionForm(
                    'reject-import',
                    <>
                      <Hidden import_id={importId} request_key={randomUUID()} />
                      <Field label="Причина отклонения (8…500 символов)">
                        <textarea className="input" name="reason" required minLength={8} maxLength={500} rows={2} />
                      </Field>
                      <button className="btn btn--md" type="submit" style={{ marginTop: 8 }}>
                        Отклонить импорт
                      </button>
                    </>,
                  )}
                </div>
              ) : null}

              {canPublish && pubStatus !== 'approved' && isUuid(workId) ? (
                <div>
                  <p className="panel__note" style={{ margin: '12px 0 0' }}>
                    Публикация пройдёт только для глав, готовых по всем гейтам; остальные останутся скрытыми.
                  </p>
                  {actionForm(
                    'publish',
                    <>
                      <Hidden work_id={workId} import_id={importId} request_key={randomUUID()} />
                      <button className="btn btn--primary btn--md" type="submit">
                        Опубликовать работу
                      </button>
                    </>,
                  )}
                </div>
              ) : null}

              {canPublish && pubStatus === 'approved' && isUuid(workId) ? (
                <div>
                  <p className="panel__note" style={{ margin: '12px 0 0' }}>
                    Снять публикацию: статус прав и контент не меняются, все главы станут hidden.
                  </p>
                  {actionForm(
                    'withdraw',
                    <>
                      <Hidden work_id={workId} import_id={importId} request_key={randomUUID()} />
                      <Field label="Причина снятия (8…500 символов)">
                        <textarea className="input" name="reason" required minLength={8} maxLength={500} rows={2} />
                      </Field>
                      <button className="btn btn--md" type="submit" style={{ marginTop: 8 }}>
                        Снять публикацию
                      </button>
                    </>,
                  )}
                </div>
              ) : null}
            </section>
          ) : null}

          <section className="panel" style={{ marginTop: 16 }}>
            <h2 className="section-title">Метаданные работы</h2>
            <Row k="title_ru" v={sv(work, 'title_ru') || '—'} />
            <Row k="title_ru_status" v={sv(work, 'title_ru_status') || '—'} />
            <Row k="kind / год" v={`${sv(work, 'kind') || '—'} · ${sv(work, 'publication_year') || '—'}`} />
            <Row k="publishing_status" v={sv(work, 'publishing_status') || '—'} />
            <Row k="country_code" v={sv(work, 'country_code') || '—'} />
            <Row k="genres" v={fmtText(work.genres)} />
            <Row k="description_ru" v={sv(work, 'description_ru') || '—'} />
            <Row k="cover_url" v={sv(work, 'cover_url') || '—'} />
            <Row k="content_rating" v={`${sv(work, 'content_rating_status') || '—'} · ${sv(work, 'content_rating_source') || '—'}`} />

            {canReview ? (
              <form method="post" action="/api/admin/comics/metadata" style={formStyle}>
                <Hidden import_id={importId} request_key={randomUUID()} />
                <Field label="Решение">
                  <select className="input" name="decision" defaultValue="approve">
                    <option value="approve">approve — одобрить</option>
                    <option value="needs_review">needs_review — на доработку</option>
                    <option value="reject">reject — отклонить</option>
                  </select>
                </Field>
                <Field label="title_ru">
                  <input className="input" name="title_ru" defaultValue={sv(work, 'title_ru')} maxLength={300} />
                </Field>
                <Field label="title_ru_status">
                  <select className="input" name="title_ru_status" defaultValue="">
                    {TITLE_STATUS.map((s) => (
                      <option key={s} value={s}>
                        {s || '— не менять —'}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="kind">
                  <select className="input" name="kind" defaultValue="">
                    <option value="">— не менять —</option>
                    {KINDS.map((k) => (
                      <option key={k} value={k}>
                        {k}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="publication_year">
                  <input className="input" name="publication_year" defaultValue={sv(work, 'publication_year')} inputMode="numeric" />
                </Field>
                <Field label="publishing_status">
                  <select className="input" name="publishing_status" defaultValue="">
                    <option value="">— не менять —</option>
                    {PUBLISHING.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="country_code">
                  <input className="input" name="country_code" defaultValue={sv(work, 'country_code')} maxLength={2} />
                </Field>
                <Field label="genres (через запятую)">
                  <input className="input" name="genres" defaultValue={Array.isArray(work.genres) ? (work.genres as string[]).join(', ') : ''} />
                </Field>
                <Field label="content_rating_status">
                  <select className="input" name="content_rating_status" defaultValue="">
                    {RATING_STATUS.map((s) => (
                      <option key={s} value={s}>
                        {s || '— не менять —'}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="content_rating_source">
                  <input className="input" name="content_rating_source" defaultValue="" placeholder="editorial_review" />
                </Field>
                <Field label="content_rating_evidence_url (https)">
                  <input className="input" name="content_rating_evidence_url" defaultValue="" />
                </Field>
                <Field label="cover_url (https)">
                  <input className="input" name="cover_url" defaultValue="" />
                </Field>
                <Field label="description_ru">
                  <textarea className="input" name="description_ru" defaultValue="" rows={3} maxLength={8000} />
                </Field>
                <div style={{ gridColumn: '1 / -1' }}>
                  <Field label="Причина / комментарий (обязателен для reject и needs_review, 8…500)">
                    <textarea className="input" name="reason" rows={2} maxLength={500} />
                  </Field>
                  <button className="btn btn--primary btn--md" type="submit" style={{ marginTop: 8 }}>
                    Сохранить решение по метаданным
                  </button>
                </div>
              </form>
            ) : null}
          </section>

          <section className="panel" style={{ marginTop: 16 }}>
            <h2 className="section-title">Условия источников ({sources.length})</h2>
            {sources.length === 0 ? <p className="panel__note">Источников нет.</p> : null}
            {sources.map((s) => (
              <div key={s.source_id ?? s.source_key} style={{ marginTop: 12, paddingTop: 12, borderTop: '1px solid #2a2f3a' }}>
                <Row k="Источник" v={`${s.source_name ?? '—'} (${s.source_key ?? '—'})`} />
                <Row k="Режим / язык" v={`${s.reading_mode ?? '—'} · ${s.language ?? '—'}`} />
                <Row k="source_url" v={s.source_url ?? '—'} />
                <Row k="terms_url" v={s.terms_url ?? '—'} />
                <Row k="Атрибуция" v={s.attribution_text ?? '—'} />
                <Row k="Статус условий" v={<Badge tone={statusTone(s.terms_review_status)}>{s.terms_review_status ?? '—'}</Badge>} />
                <Row k="Проверено" v={`${fmtTs(s.terms_checked_at)} · ${s.terms_reviewed_by ?? '—'} · active: ${fmtText(s.is_active)}`} />

                {canReview && isUuid(s.source_id) ? (
                  <form method="post" action="/api/admin/comics/terms" style={formStyle}>
                    <Hidden source_id={s.source_id} import_id={importId} request_key={randomUUID()} />
                    <Field label="Решение">
                      <select className="input" name="decision" defaultValue="approve">
                        <option value="approve">approve — условия проверены</option>
                        <option value="reject">reject — отклонить</option>
                      </select>
                    </Field>
                    <Field label="terms_url (https, обязателен для approve)">
                      <input className="input" name="terms_url" defaultValue={s.terms_url ?? ''} maxLength={500} />
                    </Field>
                    <Field label="Причина (обязательна для reject, 8…500)">
                      <input className="input" name="reason" maxLength={500} />
                    </Field>
                    <div style={{ gridColumn: '1 / -1' }}>
                      <button className="btn btn--md" type="submit">
                        Сохранить решение по условиям
                      </button>
                    </div>
                  </form>
                ) : null}
              </div>
            ))}
          </section>

          <section className="panel" style={{ marginTop: 16 }}>
            <h2 className="section-title">Права ({rights.length})</h2>
            {rights.length === 0 ? <p className="panel__note">Прав нет.</p> : null}
            {rights.map((r) => (
              <div key={r.right_id ?? r.right_key} style={{ marginTop: 12, paddingTop: 12, borderTop: '1px solid #2a2f3a' }}>
                <Row k="Право" v={`${r.permission ?? '—'} · ${r.right_key ?? '—'} · ${r.status ?? '—'}`} />
                <Row k="Статус" v={<Badge tone={statusTone(r.status)}>{r.status ?? '—'}</Badge>} />
                <Row k="Правообладатель" v={r.rights_holder ?? '—'} />
                <Row k="Основание" v={r.legal_basis ?? '—'} />
                <Row k="Доказательство" v={r.evidence_ref ?? '—'} />
                <Row k="Срок" v={`${r.valid_from ?? '—'} … ${r.valid_until ?? '—'}`} />
                <Row k="Территории" v={fmtText(r.territories)} />
                <Row k="Главы" v={`chapters_all: ${fmtText(r.chapters_all)}${Array.isArray(r.allowed_chapter_keys) && r.allowed_chapter_keys.length ? ` · ${r.allowed_chapter_keys.join(', ')}` : ''}`} />
                <Row k="Язык / источник" v={`${r.language ?? '—'} · ${r.reading_source_id ?? '—'}`} />
                <Row k="Ревью" v={`${fmtTs(r.reviewed_at)} · ${r.reviewed_by ?? '—'}`} />
                {r.notes_internal ? <Row k="Заметка" v={r.notes_internal} /> : null}

                {canReview && r.status === 'pending_review' && isUuid(r.right_id) ? (
                  <form method="post" action="/api/admin/comics/rights" style={formStyle}>
                    <Hidden right_id={r.right_id} import_id={importId} request_key={randomUUID()} />
                    <Field label="Решение">
                      <select className="input" name="decision" defaultValue="approve">
                        <option value="approve">approve — одобрить</option>
                        <option value="reject">reject — отклонить</option>
                      </select>
                    </Field>
                    <Field label="chapters_all">
                      <select className="input" name="chapters_all" defaultValue="">
                        <option value="">— не менять —</option>
                        <option value="true">true — все главы</option>
                        <option value="false">false — только перечисленные</option>
                      </select>
                    </Field>
                    <Field label="allowed_chapter_keys (через запятую)">
                      <input className="input" name="allowed_chapter_keys" defaultValue={Array.isArray(r.allowed_chapter_keys) ? r.allowed_chapter_keys.join(', ') : ''} />
                    </Field>
                    <Field label="territories (RU, WORLDWIDE)">
                      <input className="input" name="territories" defaultValue={Array.isArray(r.territories) ? r.territories.join(', ') : ''} />
                    </Field>
                    <Field label="valid_from (YYYY-MM-DD)">
                      <input className="input" name="valid_from" defaultValue={r.valid_from ?? ''} />
                    </Field>
                    <Field label="valid_until (YYYY-MM-DD)">
                      <input className="input" name="valid_until" defaultValue={r.valid_until ?? ''} />
                    </Field>
                    <Field label="rights_holder">
                      <input className="input" name="rights_holder" defaultValue={r.rights_holder ?? ''} maxLength={300} />
                    </Field>
                    <Field label="legal_basis">
                      <input className="input" name="legal_basis" defaultValue={r.legal_basis ?? ''} maxLength={1000} />
                    </Field>
                    <Field label="evidence_ref">
                      <input className="input" name="evidence_ref" defaultValue={r.evidence_ref ?? ''} maxLength={500} />
                    </Field>
                    <Field label="language">
                      <input className="input" name="language" defaultValue={r.language ?? ''} maxLength={16} />
                    </Field>
                    <Field label="notes_internal">
                      <textarea className="input" name="notes_internal" defaultValue={r.notes_internal ?? ''} rows={2} maxLength={4000} />
                    </Field>
                    <Field label="Причина (обязательна для reject, 8…500)">
                      <input className="input" name="reason" maxLength={500} />
                    </Field>
                    <div style={{ gridColumn: '1 / -1' }}>
                      <button className="btn btn--md" type="submit">
                        Сохранить решение по праву
                      </button>
                    </div>
                  </form>
                ) : null}

                {canRevoke && r.status === 'approved' && isUuid(r.right_id) ? (
                  <form method="post" action="/api/admin/comics/revoke-right" style={{ marginTop: 8 }}>
                    <Hidden right_id={r.right_id} import_id={importId} request_key={randomUUID()} />
                    <Field label="Отзыв права — причина (8…500 символов)">
                      <textarea className="input" name="reason" required minLength={8} maxLength={500} rows={2} />
                    </Field>
                    <button className="btn btn--md" type="submit" style={{ marginTop: 8 }}>
                      Отозвать право
                    </button>
                  </form>
                ) : null}
              </div>
            ))}
          </section>

          <section className="panel" style={{ marginTop: 16 }}>
            <h2 className="section-title">Главы ({chapters.length})</h2>
            {chapters.length === 0 ? (
              <p className="panel__note">Глав нет.</p>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                  <thead>
                    <tr style={{ textAlign: 'left', color: '#9aa3b2' }}>
                      <th style={th}>chapter_key</th>
                      <th style={th}>Номер / название</th>
                      <th style={th}>Доступность</th>
                      <th style={th}>Контент</th>
                      <th style={th}>Верификация</th>
                      <th style={th}>Дата</th>
                    </tr>
                  </thead>
                  <tbody>
                    {chapters.map((c) => (
                      <tr key={c.chapter_id ?? c.chapter_key} style={{ borderTop: '1px solid #2a2f3a' }}>
                        <td style={td}>{c.chapter_key ?? '—'}</td>
                        <td style={td}>
                          {c.chapter_number_text ?? '—'} · {c.title_ru ?? '—'}
                        </td>
                        <td style={td}>
                          <Badge tone={c.availability === 'public' ? 'ok' : 'neutral'}>{c.availability ?? '—'}</Badge>
                        </td>
                        <td style={td}>
                          {c.content_kind ?? '—'} · зарегистрирован: {fmtText(c.content_registered)}
                        </td>
                        <td style={td}>
                          {c.verification ? (
                            <>
                              <Badge tone={statusTone(c.verification.status)}>{c.verification.status ?? '—'}</Badge>
                              {c.verification.rejection_code ? ` · ${c.verification.rejection_code}` : ''}
                              <div className="panel__note">{c.verification.id}</div>
                            </>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td style={td}>{c.published_at ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="panel" style={{ marginTop: 16 }}>
            <h2 className="section-title">План загрузки страниц ({pages.length})</h2>
            {pages.length === 0 ? (
              <p className="panel__note">Страниц нет (текстовые главы или пустой импорт).</p>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                  <thead>
                    <tr style={{ textAlign: 'left', color: '#9aa3b2' }}>
                      <th style={th}>Глава</th>
                      <th style={th}>Стр.</th>
                      <th style={th}>Формат</th>
                      <th style={th}>Размер</th>
                      <th style={th}>Ширина×высота</th>
                      <th style={th}>storage_path</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pages.map((p) => (
                      <tr key={`${p.chapter_key}:${p.page_number}`} style={{ borderTop: '1px solid #2a2f3a' }}>
                        <td style={td}>{p.chapter_key ?? '—'}</td>
                        <td style={td}>{p.page_number ?? '—'}</td>
                        <td style={td}>{p.format ?? '—'}</td>
                        <td style={td}>{p.byte_size ?? '—'}</td>
                        <td style={td}>
                          {p.width ?? '—'}×{p.height ?? '—'}
                        </td>
                        <td style={{ ...td, wordBreak: 'break-all' }}>
                          {p.storage_path ?? '—'}
                          <div className="panel__note">{p.sha256 ? `${p.sha256.slice(0, 16)}…` : ''}</div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}

const th: React.CSSProperties = { padding: '6px 8px', fontWeight: 500, whiteSpace: 'nowrap' };
const td: React.CSSProperties = { padding: '8px', verticalAlign: 'top' };