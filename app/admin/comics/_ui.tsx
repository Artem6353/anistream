import type { ReactNode } from 'react';

/** Форматирование значений карточки импорта/аудита для серверного рендера. */

export function fmtTs(value: unknown): string {
  if (typeof value !== 'string' || !value) return '—';
  return value.replace('T', ' ').slice(0, 19);
}

export function fmtJson(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function fmtText(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  if (Array.isArray(value)) return value.length ? value.join(', ') : '—';
  if (typeof value === 'boolean') return value ? 'да' : 'нет';
  return String(value);
}

type Tone = 'neutral' | 'ok' | 'warn' | 'danger';
const TONE_COLORS: Record<Tone, { bg: string; fg: string }> = {
  neutral: { bg: '#2a2f3a', fg: '#cfd5df' },
  ok: { bg: '#173d2b', fg: '#8ce3b0' },
  warn: { bg: '#463a12', fg: '#f1d27a' },
  danger: { bg: '#4a1d22', fg: '#ff9aa5' },
};

export function Badge({ children, tone = 'neutral' }: { children: ReactNode; tone?: Tone }) {
  const c = TONE_COLORS[tone];
  return (
    <span
      style={{
        display: 'inline-block',
        padding: '1px 8px',
        borderRadius: 999,
        fontSize: 12,
        lineHeight: '18px',
        background: c.bg,
        color: c.fg,
        whiteSpace: 'nowrap',
      }}
    >
      {children}
    </span>
  );
}

export function Field({
  label,
  children,
  hint,
}: {
  label: string;
  children: ReactNode;
  hint?: string;
}) {
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13, minWidth: 0 }}>
      <span style={{ color: '#9aa3b2' }}>{label}</span>
      {children}
      {hint ? <span style={{ color: '#7d8696', fontSize: 12 }}>{hint}</span> : null}
    </label>
  );
}

export function Hidden(props: Record<string, string>) {
  return (
    <>
      {Object.entries(props).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
    </>
  );
}

export function Row({ k, v }: { k: string; v: ReactNode }) {
  return (
    <div style={{ display: 'flex', gap: 8, fontSize: 13, alignItems: 'baseline' }}>
      <span style={{ minWidth: 150, flexShrink: 0, color: '#9aa3b2' }}>{k}</span>
      <span style={{ wordBreak: 'break-word', minWidth: 0 }}>{v}</span>
    </div>
  );
}

export function ErrorPanel({ code, message, detail }: { code: string; message: string; detail?: string | null }) {
  return (
    <div
      className="panel"
      role="alert"
      style={{ marginTop: 16, borderColor: '#7a2a33', background: '#23161a' }}
    >
      <p style={{ margin: 0, fontWeight: 600 }}>{message}</p>
      <p className="panel__note" style={{ margin: '6px 0 0' }}>
        Код: <code>{code}</code>
        {detail ? (
          <>
            {' '}
            · Подробности: <code>{detail}</code>
          </>
        ) : null}
      </p>
    </div>
  );
}

const FORM_STYLE: React.CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
  gap: 10,
  marginTop: 10,
};

export const formStyle = FORM_STYLE;