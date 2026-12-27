/**
 * Направление C: email-адаптер с безопасным disabled-фолбэком.
 *
 * Реальные письма в рамках этой задачи НЕ отправляются: адаптер включается
 * только если EMAIL_ENABLED==='true', заданы EMAIL_PROVIDER/EMAIL_FROM/EMAIL_API_KEY
 * И передан транспорт (транспорт провайдера подключает владелец при развёртывании).
 * Без транспорта адаптер находится в состоянии disabled и возвращает {status:'disabled'}.
 */

export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  /** Логический ключ для идемпотентности у провайдера (без секретов). */
  idempotencyKey?: string;
}

export interface EmailTransportResult {
  id?: string;
}

export interface EmailTransport {
  send(message: EmailMessage): Promise<EmailTransportResult>;
}

export interface EmailSendResult {
  status: 'sent' | 'disabled';
  id?: string;
  disabledReason?: string;
}

export interface EmailAdapter {
  enabled: boolean;
  disabledReason: string | null;
  provider: string | null;
  send(message: EmailMessage): Promise<EmailSendResult>;
}

export interface EmailEnv {
  EMAIL_ENABLED?: string;
  EMAIL_PROVIDER?: string;
  EMAIL_FROM?: string;
  EMAIL_API_KEY?: string;
}

/** Достаточно ли env-настроек (без проверки транспорта). */
export function emailEnvReady(env: EmailEnv): boolean {
  return (
    env.EMAIL_ENABLED === 'true' &&
    Boolean(env.EMAIL_PROVIDER && env.EMAIL_PROVIDER.trim()) &&
    Boolean(env.EMAIL_FROM && env.EMAIL_FROM.trim()) &&
    Boolean(env.EMAIL_API_KEY && env.EMAIL_API_KEY.trim())
  );
}

export function createEmailAdapter(
  env: EmailEnv = process.env as unknown as EmailEnv,
  options: { transport?: EmailTransport | null } = {},
): EmailAdapter {
  const provider = env.EMAIL_PROVIDER?.trim() || null;
  let disabledReason: string | null = null;
  if (env.EMAIL_ENABLED !== 'true') disabledReason = 'email_disabled';
  else if (!emailEnvReady(env)) disabledReason = 'email_not_configured';
  else if (!options.transport) disabledReason = 'transport_not_configured';

  const transport = options.transport ?? null;
  if (disabledReason || !transport) {
    return {
      enabled: false,
      disabledReason: disabledReason ?? 'email_disabled',
      provider,
      async send() {
        return { status: 'disabled', disabledReason: disabledReason ?? 'email_disabled' };
      },
    };
  }
  return {
    enabled: true,
    disabledReason: null,
    provider,
    async send(message: EmailMessage) {
      const res = await transport.send(message);
      return { status: 'sent', ...(res?.id ? { id: String(res.id).slice(0, 200) } : {}) };
    },
  };
}

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch] ?? ch);
}

function safeSiteOrigin(siteUrl: string | null | undefined): string {
  try {
    const url = new URL(siteUrl ?? 'https://aninova.local');
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.origin;
  } catch {
    /* fallthrough */
  }
  return 'https://aninova.local';
}

export interface EmailRenderInput {
  title: string;
  body?: string | null;
  link?: string | null;
  siteUrl?: string | null;
}

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

function absoluteLink(origin: string, link: string | null | undefined): string {
  if (!link || !link.startsWith('/') || link.startsWith('//') || link.includes('\\')) return origin;
  return `${origin}${link}`;
}

/** Письмо-уведомление: все пользовательские строки экранируются. */
export function renderNotificationEmail(input: EmailRenderInput): RenderedEmail {
  const origin = safeSiteOrigin(input.siteUrl);
  const title = String(input.title || 'Уведомление AniNova').slice(0, 160);
  const body = String(input.body ?? '').slice(0, 400);
  const href = absoluteLink(origin, input.link);
  const subject = `AniNova: ${title}`;
  const html = [
    '<div style="font-family:Arial,sans-serif;background:#0f1117;color:#e8eaf2;padding:24px;border-radius:12px">',
    '<p style="margin:0 0 8px;color:#8b93a7;font-size:12px">AniNova</p>',
    `<h1 style="margin:0 0 12px;font-size:20px;color:#fff">${escapeHtml(title)}</h1>`,
    body ? `<p style="margin:0 0 18px;line-height:1.5">${escapeHtml(body)}</p>` : '',
    `<a href="${escapeHtml(href)}" style="display:inline-block;background:#6366f1;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none">Открыть на AniNova</a>`,
    '<p style="margin:18px 0 0;color:#8b93a7;font-size:12px">Вы получили это письмо, потому что включили email-уведомления в настройках профиля.</p>',
    '</div>',
  ].join('');
  const text = [title, '', body, '', `Открыть: ${href}`, '', 'Настроить уведомления: ' + origin + '/profile/settings'].join('\n');
  return { subject, html, text };
}

export interface DigestEmailItem {
  title: string;
  body?: string | null;
  link?: string | null;
}

/** Дайджест: список уведомлений с экранированием и абсолютными ссылками. */
export function renderDigestEmail(input: { items: readonly DigestEmailItem[]; siteUrl?: string | null }): RenderedEmail {
  const origin = safeSiteOrigin(input.siteUrl);
  const items = input.items.slice(0, 50);
  const subject = `AniNova: дайджест уведомлений (${items.length})`;
  const rows = items
    .map((item) => {
      const href = escapeHtml(absoluteLink(origin, item.link));
      const body = item.body ? `<div style="color:#b6bccd;font-size:13px;margin-top:4px">${escapeHtml(item.body)}</div>` : '';
      return `<li style="margin:0 0 14px"><a href="${href}" style="color:#a5b4fc;font-weight:600;text-decoration:none">${escapeHtml(item.title)}</a>${body}</li>`;
    })
    .join('');
  const html = [
    '<div style="font-family:Arial,sans-serif;background:#0f1117;color:#e8eaf2;padding:24px;border-radius:12px">',
    '<p style="margin:0 0 8px;color:#8b93a7;font-size:12px">AniNova · дайджест</p>',
    `<h1 style="margin:0 0 16px;font-size:20px;color:#fff">События за период</h1>`,
    `<ul style="margin:0;padding:0 0 0 18px">${rows}</ul>`,
    `<p style="margin:18px 0 0;font-size:12px"><a href="${escapeHtml(origin + '/notifications')}" style="color:#a5b4fc">Все уведомления</a> · <a href="${escapeHtml(origin + '/profile/settings')}" style="color:#8b93a7">Настройки</a></p>`,
    '</div>',
  ].join('');
  const text = items
    .map((item) => `- ${String(item.title).slice(0, 160)}${item.body ? ': ' + String(item.body).slice(0, 200) : ''} ${absoluteLink(origin, item.link)}`)
    .join('\n');
  return { subject, html, text };
}
