import Link from 'next/link';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { isUuid, mapRpcError, roleLabel } from '@/lib/comics/admin';
import { loadComicsAdmin } from '@/lib/comics/admin-page';
import { Badge, ErrorPanel, Row, fmtJson, fmtTs } from '../../_ui';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Comics · журнал работы',
  robots: { index: false, follow: false },
};

interface AuditEvent {
  id?: string;
  entity_type?: string;
  entity_id?: string;
  action?: string;
  actor_key?: string;
  actor_role?: string;
  actor_display?: string;
  request_key?: string;
  from_state?: unknown;
  to_state?: unknown;
  reason?: string | null;
  details?: unknown;
  created_at?: string;
}

export default async function AdminComicsAuditPage({
  params,
  searchParams,
}: {
  params: Promise<{ workId: string }>;
  searchParams: Promise<{ import?: string }>;
}) {
  const { workId } = await params;
  const sp = await searchParams;
  const ctx = await loadComicsAdmin(`/admin/comics/audit/${workId}`);
  if (!isUuid(workId)) notFound();

  const backCard = isUuid(sp.import) ? `/admin/comics/${sp.import}` : null;

  let events: AuditEvent[] = [];
  let error: { code: string; message: string; detail: string | null } | null = null;
  try {
    const res = await ctx.supabase.rpc('comic_pipeline_audit', { p_work_id: workId, p_limit: 100 });
    if (res.error) {
      error = mapRpcError(res.error);
    } else {
      const data = (res.data ?? {}) as { events?: AuditEvent[] };
      events = Array.isArray(data.events) ? data.events : [];
    }
  } catch (e) {
    error = mapRpcError({ message: e instanceof Error ? e.message : 'rpc_failed' });
  }

  return (
    <div>
      <header className="page-head">
        <h1>Журнал работы</h1>
        <p>
          Работа <code>{workId}</code> · {ctx.email || ctx.userId} · роли:{' '}
          {ctx.whoami.roles.map((r) => roleLabel(r)).join(', ')}
        </p>
      </header>

      <p style={{ marginTop: 8, display: 'flex', gap: 16, fontSize: 13 }}>
        {backCard ? <Link href={backCard}>← К карточке импорта</Link> : null}
        <Link href="/admin/comics">← К очереди</Link>
      </p>

      {error ? (
        <ErrorPanel code={error.code} message={error.message} detail={error.detail} />
      ) : events.length === 0 ? (
        <section className="panel" style={{ marginTop: 12 }}>
          <p className="panel__note" style={{ margin: 0 }}>
            Событий пока нет.
          </p>
        </section>
      ) : (
        <section className="panel" style={{ marginTop: 12 }}>
          <h2 className="section-title">События ({events.length}, новые сверху)</h2>
          {events.map((ev) => (
            <article
              key={ev.id ?? `${ev.action}:${ev.created_at}`}
              style={{ marginTop: 12, paddingTop: 12, borderTop: '1px solid #2a2f3a' }}
            >
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <Badge>{ev.action ?? '—'}</Badge>
                <span className="panel__note">{fmtTs(ev.created_at)}</span>
                <span className="panel__note">
                  {ev.entity_type ?? '—'}
                  {ev.entity_id ? ` · ${ev.entity_id}` : ''}
                </span>
              </div>
              <Row k="Актор" v={`${ev.actor_display ?? '—'} (${ev.actor_role ?? '—'}${ev.actor_key ? `, ${ev.actor_key}` : ''})`} />
              {ev.reason ? <Row k="Причина" v={ev.reason} /> : null}
              <Row k="Из состояния" v={fmtJson(ev.from_state)} />
              <Row k="В состояние" v={fmtJson(ev.to_state)} />
              {ev.details !== null && ev.details !== undefined ? <Row k="Детали" v={fmtJson(ev.details)} /> : null}
              {ev.request_key ? <Row k="request_key" v={<code>{ev.request_key}</code>} /> : null}
            </article>
          ))}
        </section>
      )}
    </div>
  );
}