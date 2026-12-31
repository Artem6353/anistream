import Link from 'next/link';
import type { Metadata } from 'next';
import { hasAnyRole, mapRpcError, roleLabel } from '@/lib/comics/admin';
import { loadComicsAdmin } from '@/lib/comics/admin-page';
import { Badge, ErrorPanel, fmtTs } from './_ui';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Comics · очередь пайплайна',
  robots: { index: false, follow: false },
};

interface QueueItem {
  work_id?: string;
  import_id?: string;
  slug?: string;
  title_ru?: string;
  import_status?: string;
  publication_status?: string;
  metadata_review_status?: string;
  rights_pending?: number;
  rights_approved?: number;
  rights_rejected?: number;
  terms_pending?: number;
  chapters_verified?: number;
  chapters_pending?: number;
  chapters_total?: number;
  updated_at?: string;
}

const FILTERS = [
  ['review', 'На проверке'],
  ['published', 'Опубликованные'],
  ['all', 'Все'],
] as const;

function publicationTone(status: string | undefined): 'neutral' | 'ok' | 'warn' | 'danger' {
  if (status === 'approved') return 'ok';
  if (status === 'rejected' || status === 'expired') return 'danger';
  if (status === 'pending_verification') return 'warn';
  return 'neutral';
}

export default async function AdminComicsQueuePage({
  searchParams,
}: {
  searchParams: Promise<{ filter?: string; flash?: string; action?: string }>;
}) {
  const sp = await searchParams;
  const ctx = await loadComicsAdmin('/admin/comics');
  const filterParam = typeof sp.filter === 'string' ? sp.filter : 'review';
  const filter = FILTERS.some(([f]) => f === filterParam) ? filterParam : 'review';
  const canQueue = hasAnyRole(ctx.whoami, ['rights_reviewer', 'publisher']);

  let items: QueueItem[] = [];
  let total = 0;
  let error: { code: string; message: string; detail: string | null } | null = null;

  if (canQueue) {
    try {
      const res = await ctx.supabase.rpc('comic_pipeline_queue', { p_filter: filter, p_limit: 100 });
      if (res.error) {
        error = mapRpcError(res.error);
      } else {
        const data = (res.data ?? {}) as { items?: QueueItem[]; total?: number };
        items = Array.isArray(data.items) ? data.items : [];
        total = typeof data.total === 'number' ? data.total : items.length;
      }
    } catch (e) {
      error = mapRpcError({ message: e instanceof Error ? e.message : 'rpc_failed' });
    }
  }

  return (
    <div>
      <header className="page-head">
        <h1>Comics · очередь пайплайна</h1>
        <p>
          {ctx.email || ctx.userId} · роли:{' '}
          {ctx.whoami.roles.map((r) => roleLabel(r)).join(', ') || 'нет'}
        </p>
      </header>

      {sp.flash === 'ok' ? (
        <div className="panel" role="status" style={{ marginTop: 12, borderColor: '#2a6b47' }}>
          <p style={{ margin: 0 }}>Действие выполнено{sp.action ? `: ${sp.action}` : ''}.</p>
        </div>
      ) : null}

      {!canQueue ? (
        <div className="panel" style={{ marginTop: 16 }}>
          <p style={{ margin: 0 }}>
            Очередь импортов доступна ролям «Проверяющий права» и «Публикатор». У вашей учётной записи роль:{' '}
            {ctx.whoami.roles.map((r) => roleLabel(r)).join(', ')}.
          </p>
        </div>
      ) : (
        <>
          <nav aria-label="Фильтр очереди" style={{ display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
            {FILTERS.map(([value, label]) => (
              <Link
                key={value}
                href={value === 'review' ? '/admin/comics' : `/admin/comics?filter=${value}`}
                className={`btn btn--md${filter === value ? ' btn--primary' : ''}`}
                aria-current={filter === value ? 'page' : undefined}
              >
                {label}
              </Link>
            ))}
          </nav>

          {error ? (
            <ErrorPanel code={error.code} message={error.message} detail={error.detail} />
          ) : (
            <section className="panel" style={{ marginTop: 16, overflowX: 'auto' }}>
              <h2 className="section-title">
                Импорты ({items.length}
                {total !== items.length ? ` из ${total}` : ''})
              </h2>
              {items.length === 0 ? (
                <p className="panel__note">Пусто — в этом фильтре импортов нет.</p>
              ) : (
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                  <thead>
                    <tr style={{ textAlign: 'left', color: '#9aa3b2' }}>
                      <th style={th}>Работа</th>
                      <th style={th}>Импорт</th>
                      <th style={th}>Публикация</th>
                      <th style={th}>Права (ожид./одобр./откл.)</th>
                      <th style={th}>Условия (ожид.)</th>
                      <th style={th}>Главы (пров./ожид./всего)</th>
                      <th style={th}>Обновлён</th>
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((it) => (
                      <tr key={it.import_id ?? it.work_id ?? it.slug} style={{ borderTop: '1px solid #2a2f3a' }}>
                        <td style={td}>
                          {it.import_id ? (
                            <Link href={`/admin/comics/${it.import_id}`}>
                              {it.title_ru || it.slug || it.import_id}
                            </Link>
                          ) : (
                            it.title_ru || it.slug || '—'
                          )}
                          <div className="panel__note">{it.slug}</div>
                        </td>
                        <td style={td}>
                          <Badge>{it.import_status ?? '—'}</Badge>
                          <div className="panel__note">метаданные: {it.metadata_review_status ?? '—'}</div>
                        </td>
                        <td style={td}>
                          <Badge tone={publicationTone(it.publication_status)}>
                            {it.publication_status ?? '—'}
                          </Badge>
                        </td>
                        <td style={td}>
                          {it.rights_pending ?? 0} / {it.rights_approved ?? 0} / {it.rights_rejected ?? 0}
                        </td>
                        <td style={td}>{it.terms_pending ?? 0}</td>
                        <td style={td}>
                          {it.chapters_verified ?? 0} / {it.chapters_pending ?? 0} / {it.chapters_total ?? 0}
                        </td>
                        <td style={td}>{fmtTs(it.updated_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </section>
          )}
        </>
      )}
    </div>
  );
}

const th: React.CSSProperties = { padding: '6px 8px', fontWeight: 500, whiteSpace: 'nowrap' };
const td: React.CSSProperties = { padding: '8px', verticalAlign: 'top' };