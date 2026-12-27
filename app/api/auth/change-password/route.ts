import { supabaseConfigured } from '@/lib/supabase/env';
import { humanizeAuthError, validatePassword } from '@/lib/auth/validation';
import { apiError, apiOk, decodeJwtPayload, getAuthContext, readJson } from '@/lib/auth/route-helpers';

export const dynamic = 'force-dynamic';

/**
 * POST /api/auth/change-password — смена/установка пароля.
 *
 *  • обычная сессия с паролем: требуется текущий пароль (проверяется повторным входом);
 *  • сессия восстановления (JWT amr содержит recovery): текущий пароль не нужен;
 *  • OAuth-аккаунт без пароля: можно установить новый пароль без текущего.
 * Пароли не логируются и не сохраняются приложением.
 */
export async function POST(request: Request) {
  const body = await readJson(request);
  if (!body) return apiError(400, 'Некорректный запрос');
  const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';
  const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : '';

  const passwordError = validatePassword(newPassword);
  if (passwordError) return apiError(400, passwordError, { fields: { newPassword: passwordError } });
  if (currentPassword && currentPassword === newPassword) return apiError(400, 'Новый пароль совпадает с текущим');

  if (!supabaseConfigured()) return apiError(503, 'Смена пароля не настроена на сервере');
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Нужно войти в аккаунт');

  const { supabase, user } = ctx;
  const email = user.email ?? '';
  const isEmailUser = (user.identities ?? []).some((identity) => identity.provider === 'email');

  let isRecovery = false;
  try {
    const { data } = await supabase.auth.getSession();
    const payload = decodeJwtPayload(data.session?.access_token);
    const amr = Array.isArray(payload?.amr) ? (payload.amr as Array<{ method?: string }>) : [];
    isRecovery = amr.some((entry) => entry?.method === 'recovery') || payload?.amr === 'recovery';
  } catch {
    isRecovery = false;
  }

  if (isEmailUser && !isRecovery) {
    if (!currentPassword) {
      return apiError(400, 'Укажите текущий пароль', { fields: { currentPassword: 'Укажите текущий пароль' } });
    }
    try {
      const { error: verifyError } = await supabase.auth.signInWithPassword({ email, password: currentPassword });
      if (verifyError) {
        return apiError(400, 'Текущий пароль неверный', { fields: { currentPassword: 'Неверный пароль' } });
      }
    } catch {
      return apiError(502, 'Нет связи с сервером авторизации');
    }
  }

  try {
    const { error } = await supabase.auth.updateUser({ password: newPassword });
    if (error) {
      const text = `${error.message} ${error.code ?? ''}`.toLowerCase();
      if (text.includes('should be different') || text.includes('same password')) {
        return apiError(400, 'Новый пароль должен отличаться от текущего');
      }
      if (text.includes('rate limit') || text.includes('too many')) {
        return apiError(429, 'Слишком много попыток. Подождите минуту');
      }
      return apiError(400, humanizeAuthError(error.message, error.code));
    }
    return apiOk({ message: 'Пароль обновлён' });
  } catch {
    return apiError(502, 'Нет связи с сервером авторизации');
  }
}
