'use client';

import { useState } from 'react';

const REASONS: Array<{ value: string; label: string }> = [
  { value: 'spam', label: 'Спам или реклама' },
  { value: 'abuse', label: 'Оскорбления и травля' },
  { value: 'spoilers', label: 'Спойлеры без пометки' },
  { value: 'copyright', label: 'Нарушение прав' },
  { value: 'other', label: 'Другое' },
];

/** Жалоба на отзыв, комментарий, профиль, клуб или сообщение клуба. */
export function ReportForm({
  targetType,
  targetId,
  label = 'Пожаловаться',
}: {
  targetType: 'review' | 'comment' | 'profile' | 'club' | 'club_post';
  targetId: string;
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('spam');
  const [details, setDetails] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/reports', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target_type: targetType, target_id: targetId, reason, details }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setError(data.error ?? 'Не удалось отправить жалобу');
        return;
      }
      setDone(true);
      setOpen(false);
      setDetails('');
    } catch {
      setError('Сеть недоступна. Попробуйте ещё раз.');
    } finally {
      setBusy(false);
    }
  };

  if (done) return <span className="sp-muted" role="status">Жалоба отправлена</span>;

  if (!open) {
    return (
      <button
        type="button"
        className="sp-btn sp-btn--sm"
        onClick={(event) => {
          event.stopPropagation();
          setOpen(true);
        }}
        aria-label={`${label}: ${targetType}`}
      >
        {label}
      </button>
    );
  }

  return (
    <form className="sp-form" onSubmit={submit} style={{ flexBasis: '100%' }}>
      <label className="sp-label">
        Причина жалобы
        <select className="sp-select" value={reason} onChange={(e) => setReason(e.target.value)} disabled={busy}>
          {REASONS.map((r) => (
            <option key={r.value} value={r.value}>
              {r.label}
            </option>
          ))}
        </select>
      </label>
      <label className="sp-label">
        Подробности (необязательно)
        <textarea
          className="sp-textarea"
          value={details}
          onChange={(e) => setDetails(e.target.value)}
          maxLength={500}
          rows={3}
          disabled={busy}
          placeholder="Что именно нарушает правила?"
        />
      </label>
      {error ? <p className="sp-error" role="alert">{error}</p> : null}
      <div className="sp-row">
        <button type="submit" className="sp-btn sp-btn--primary sp-btn--sm" disabled={busy}>
          {busy ? 'Отправляем…' : 'Отправить жалобу'}
        </button>
        <button type="button" className="sp-btn sp-btn--sm" onClick={() => setOpen(false)} disabled={busy}>
          Отмена
        </button>
      </div>
    </form>
  );
}
