# AniNova 3.0 — отчёт о выполнении MASTER EXECUTION PROMPT «User Platform»

Дата отчёта: 2026-12-27
Репозиторий: Artem6353/anistream
Область: направления **A** (аккаунт/профиль/библиотека/прогресс), **B** (соцграф/отзывы/лента/клубы/рекомендации), **C** (центр уведомлений/настройки/Web Push/email-адаптер/автоматизация релизов/задания).

---

## A. Резюме

- Все три направления реализованы в отдельных ветках и worktree, закоммичены и запушены в `origin`. PR не созданы: в окружении нет `gh` CLI и токена GitHub, поэтому для каждого направления подготовлены compare-ссылки (раздел G).
- **A** — `feat/account-profile-foundation`, коммит `07da867` (39 файлов).
- **B** — `feat/social-recommendations` (стек на A), коммит `a001c40` (38 файлов).
- **C** — `feat/notifications-automation` (база A, без зависимости от B-кода), коммит `de89965` (34 файла) + этот отчёт отдельным docs-коммитом.
- Код, SQL-миграции, API, UI, Service Worker и тесты C написаны; финальные проверки C зелёные:
  `npx tsc --noEmit` — exit 0, ESLint по файлам C — 0 ошибок и 0 предупреждений, 121 тест C пройден, полный Vitest в ветке C — 543 теста (537 passed, 0 failed, 6 pending), `npm run build` — успешно.
- **Live-изменений нет**: миграции A/B/C на `aninova-staging` не применялись, production `zroevqmqnsyglyodgunz` не трогался (даже не читался), реальные письма и пуши не отправлялись, VAPID-ключи не менялись, legacy push-подсистема не изменялась.
- Осталось за владельцем: создать/смержить PR в порядке A → B → C; сделать бэкап staging и применить 3 миграции в порядке номеров; задать секреты/расписание cron; при желании включить email-транспорт (раздел I).

---

## B. Аудит исходного состояния

Что было на `origin/main` (`0f9e99d`) и что показал аудит перед началом работ:

- Next.js 16 (webpack), React, TypeScript strict; сборка через `node scripts/build.mjs` (`npm run build`); Vitest 4.1.12 (`tests/**/*.test.ts`, node-окружение, alias `@`).
- ESLint strict: `react-hooks/set-state-in-effect`, `react-hooks/preserve-manual-memoization`, `react-hooks/rules-of-hooks`, `@next/next/no-img-element`, `@next/next/no-location-assign-relative-destination`; Prettier: printWidth 140, singleQuote, semi, trailingComma all.
- Не было полноценного слоя пользовательской платформы:
  - **A**: отсутствовали серверные сценарии аккаунта (регистрация/логин/recovery/смена пароля/удаление/экспорт), профиля, библиотеки (статусы/списки/избранное), прогресса просмотра/чтения и настроек аккаунта.
  - **B**: отсутствовали соцграф (подписки/заявки/блокировки/приватность), отзывы с реакциями и комментариями, жалобы, лента активности, клубы, рекомендации с обратной связью.
  - **C**: отсутствовали центр уведомлений, настройки категорий/каналов, Web Push-подписки нового поколения, очередь доставки с ретраями и DLQ, автоматизация релизов аниме/комиксов, задания по расписанию и мониторинг.
- Каталог: `titles.json` / `loadTitles()` / таблицы `titles`, `episodes(anime_id, number, aired_at)`, `airing_schedule(anime_id, episode, airing_at)`. Публичного каталога комиксов на базе A нет.
- Legacy push-подсистема (`push_subs`, `send-push.mjs`, `/api/push/*`, `app/api/push/vapid/route.ts`) существует отдельно; в рамках A/B/C она **не изменялась** и не переиспользовалась для новых подписок.
- Ограничения среды, зафиксированные в работе:
  - разрешён только Supabase-проект `aninova-staging` (`lbuqkcwlvqfyfzwgokdu`); production `zroevqmqnsyglyodgunz` запрещён;
  - нет `gh` CLI и `GITHUB_TOKEN`/`GH_TOKEN`; Chrome-инструменты в сессии недоступны (таймауты) → PR создаются владельцем по compare-ссылкам;
  - `.env.local` и секреты не читались и не печатались.

---

## C. Архитектура

### C.1. Направление A — фундамент аккаунта, профиля, библиотеки и прогресса

- **БД**: `supabase/migrations/20261227010000_user_platform_foundation.sql` — таблицы пользовательской платформы, RLS, definer-RPC для атомарных операций, триггеры.
- **API** (`lib/auth/route-helpers.ts` — единый контракт `{ok:true,...}` / `{error}`):
  - `/api/auth/register|login|recovery|resend|change-password`
  - `/api/account/export|delete`
  - `/api/profile`, `/api/users/[username]`, `/api/users/[username]/library`
  - `/api/library/items`, `/api/lists`, `/api/lists/[id]`, `/api/lists/[id]/items`
  - `/api/progress` (в B расширен под прогресс чтения комиксов)
- **UI**: `/profile`, `/profile/[username]`, `/profile/library`, `/profile/settings`, `/auth/reset`; компоненты `components/auth/*`, `components/profile/*`.
- **Библиотека кода**: `lib/account/{avatar,data,library,validation}.ts`, `lib/profile/data.ts`, `lib/rateLimit.ts` (правила лимитов), `lib/supabase/{admin,middleware}.ts`.

### C.2. Направление B — соцграф, отзывы, лента, клубы, рекомендации

- **БД**: `supabase/migrations/20261227020000_social_recommendations.sql`.
- **API**: `/api/social/follow`, `/api/social/follow/requests`, `/api/social/block`, `/api/social/graph`, `/api/reviews`, `/api/reviews/[id]`, `/api/reviews/[id]/reactions`, `/api/reviews/[id]/comments`, `/api/reports`, `/api/feed`, `/api/social/clubs`, `/api/social/clubs/[slug]`, `/api/social/clubs/[slug]/membership`, `/api/recommendations`, `/api/recommendations/feedback`, `/api/progress` (расширен), `/api/profile/[username]`-расширения.
- **UI**: `/feed`, `/feed/recommended`, `/reviews`, `/clubs`, `/clubs/[slug]`; компоненты `components/social/*`, `components/pages/ClubPageClient.tsx`, `components/pages/ClubsPageClient.tsx`.
- **Движок**: `lib/reco/{candidates,engine}.ts`, `lib/social/{activity,validation}.ts`.

### C.3. Направление C — уведомления, доставка и автоматизация релизов

**БД** (`supabase/migrations/20261227030000_notifications_automation.sql`), 11 таблиц:
- `notification_preferences`, `user_notification_settings` — настройки категория × канал × режим + тихие часы/таймзона/дайджест/лимиты;
- `notifications`, `notification_digests`, `notification_deliveries` — центр уведомлений, дайджесты и очередь доставки;
- `push_subscriptions` — Web Push-устройства (новое поколение, отдельно от legacy `push_subs`);
- `release_events` — релиз-события каталога (дедупликация по ключу события);
- `automation_runs`, `automation_locks`, `automation_checkpoints`, `automation_dead_letters` — запуски, блокировки, чекпоинты, DLQ.

**Слои кода C**:
- `lib/notifications/` (чистые модули): `types.ts` (категории/каналы/режимы), `schedule.ts` (тихие часы, дайджест-окно, таймзоны и DST), `preferences.ts` (нормализация и дефолты настроек), `retry.ts` (классификация ошибок, exp backoff + jitter, безопасные сообщения), `format.ts` (DTO, санитизация ссылок), `push.ts` (валидация подписок, payload, `MAX_PUSH_SUBSCRIPTIONS=10`), `push-sender.ts` (отправка через существующие `VAPID_PUBLIC`/`VAPID_PRIVATE`/`PUSH_CONTACT`, без генерации/смены ключей), `email.ts` (адаптер с disabled-фолбэком и шаблоны), `digest.ts` (дайджест-payload/группировка), `client.ts` (клиентские хелперы Web Push).
- `lib/automation/`: `releases.ts` (диффы аниме/комиксов, `seasonNumberFromTitle`, `notificationForRelease`), `sources.ts` (реальный каталог аниме + честный гейт комиксов), `store.ts` (интерфейс `AutomationStore` и Supabase-реализация), `runner.ts` (задания `releases`/`deliveries`/`digests`/`cleanup`, блокировки, ретраи, DLQ, таймауты), `jobs.ts` (сборка зависимостей из окружения), `status.ts` (сводка здоровья), `cron-auth.ts` (проверка секрета).
- **API**: `/api/notifications` (GET/PATCH/DELETE), `/api/notifications/preferences` (GET/PATCH), `/api/notifications/push/subscriptions` (GET/POST/DELETE), `/api/cron/[job]` (POST), `/api/automation/status` (GET).
- **UI**: `/notifications` (`components/notifications/NotificationCenter.tsx`), `components/notifications/NotificationSettings.tsx` (встроен в `components/profile/dashboard/AccountSettings.tsx`), ссылка на центр в `components/layout/SiteHeader.tsx`, стили `app/user-platform.css`.
- **Service Worker**: `public/sw.js` — `push`, `notificationclick` (фокус существующей вкладки/навигация на внутреннюю ссылку/`openWindow`), `pushsubscriptionchange`.

**Поток данных заданий**:

```
POST /api/cron/<job>  (AUTOMATION_CRON_SECRET: x-cron-secret или Authorization: Bearer)
        │
        ├─ releases:  каталог аниме (loadTitles)  ──►  diffAnimeReleases ──►  release_events (upsert по event_key)
        │             комиксы: source.available=false → событий нет (гейт закрыт)
        │             событие → findReleaseSubscribers → notifications_ingest (dedupe: userId|dedupeKey)
        │             расписание изменилось → schedule_change + отмена устаревшего expected
        │
        ├─ deliveries: automation_claim_deliveries (pending/failed с scheduled_for<=now, просроченный sending)
        │             push: sendWebPush (VAPID) / email: emailAdapter (сейчас disabled без транспорта)
        │             ok → sent; 5xx/сеть → failed + backoff(exp+jitter); 410 → dead + подписка expired;
        │             400 → dead + DLQ; max_attempts → dead + DLQ; disabled → skipped
        │
        ├─ digests:   listDueDigests → сбор уведомлений → push digest payload / email digest
        │             5 попыток → failed/delivery_failed; пустой → skipped/empty; disabled → skipped
        │
        └─ cleanup:   notifications_cancel_stale (отмена устаревших) + очистка старых runs/dead_letters
```

**Зависимость миграции C от схемы B**: миграция C создаёт триггеры уведомлений на таблицы соцграфа из миграции B (`follows` — insert/update, `review_reactions` — insert/update kind, `reviews` — insert, `club_posts` — insert). Эти триггеры создаются безусловно, поэтому миграция C применяется **после** миграции B (порядок A → B → C). Код C (релиз-автоматизация, доставка, центр уведомлений, настройки) от B-кода не зависит и на ветке C (база A) собирается и проходит тесты без B. Проверка блокировок `notifications_blocked` использует `to_regclass('public.user_blocks')`.

---

## D. Фичи по направлениям (с файлами)

### D.1. Направление A — аккаунт, профиль, библиотека, прогресс

| Фича | Реализация |
|---|---|
| Регистрация, вход, восстановление, повторная отправка письма, смена пароля | `app/api/auth/*`, `components/auth/AuthPageClient.tsx`, `components/auth/ResetPasswordClient.tsx`, `app/auth/reset/page.tsx` |
| Профиль (свой и публичный), аватар, валидация | `app/api/profile/route.ts`, `app/api/users/[username]/route.ts`, `lib/account/{avatar,validation,data}.ts`, `lib/profile/data.ts`, `components/profile/ProfileHeader.tsx`, `app/profile/[username]/page.tsx` |
| Библиотека: статусы, избранное, пользовательские списки | `app/api/library/items/route.ts`, `app/api/lists*`, `lib/account/library.ts`, `components/profile/LibraryHub.tsx`, `app/profile/library/page.tsx` |
| Прогресс просмотра/чтения с разрешением конфликтов | `app/api/progress/route.ts` |
| Настройки аккаунта, экспорт и удаление аккаунта | `app/api/account/export/route.ts`, `app/api/account/delete/route.ts`, `components/profile/dashboard/AccountSettings.tsx`, `components/profile/dashboard/ProfileDashboard.tsx`, `app/profile/settings/page.tsx` |
| Лимиты запросов, Supabase admin/middleware | `lib/rateLimit.ts`, `lib/supabase/admin.ts`, `lib/supabase/middleware.ts`, `lib/auth/route-helpers.ts` |
| БД, RLS, RPC | `supabase/migrations/20261227010000_user_platform_foundation.sql` |

### D.2. Направление B — соцграф, отзывы, лента, клубы, рекомендации

| Фича | Реализация |
|---|---|
| Подписки, заявки на подписку (приватные профили), блокировки, граф связей | `app/api/social/follow/route.ts`, `app/api/social/follow/requests/route.ts`, `app/api/social/block/route.ts`, `app/api/social/graph/route.ts`, `components/social/ProfileSocialControls.tsx` |
| Отзывы: создание/редактирование/удаление, реакции, комментарии | `app/api/reviews/route.ts`, `app/api/reviews/[id]/route.ts`, `app/api/reviews/[id]/reactions/route.ts`, `app/api/reviews/[id]/comments/route.ts`, `components/social/ReviewsHub.tsx`, `app/reviews/page.tsx` |
| Жалобы на контент | `app/api/reports/route.ts`, `components/social/ReportForm.tsx` |
| Лента активности и персональная лента | `app/api/feed/route.ts`, `lib/social/activity.ts`, `components/social/FeedClient.tsx`, `app/feed/page.tsx` |
| Клубы: список, страница, членство | `app/api/social/clubs/route.ts`, `app/api/social/clubs/[slug]/route.ts`, `app/api/social/clubs/[slug]/membership/route.ts`, `components/pages/ClubsPageClient.tsx`, `components/pages/ClubPageClient.tsx`, `app/clubs/page.tsx`, `app/clubs/[slug]/page.tsx` |
| Рекомендации и обратная связь («нравится/не нравится/уже смотрел») | `app/api/recommendations/route.ts`, `app/api/recommendations/feedback/route.ts`, `lib/reco/candidates.ts`, `lib/reco/engine.ts`, `components/social/RecommendationsClient.tsx`, `app/feed/recommended/page.tsx` |
| Валидация, лимиты | `lib/social/validation.ts`, `lib/rateLimit.ts` |
| БД, RLS, RPC | `supabase/migrations/20261227020000_social_recommendations.sql` |

### D.3. Направление C — уведомления, доставка, автоматизация релизов

| Фича | Реализация |
|---|---|
| Категории: `follows`, `interactions`, `clubs`, `anime_releases`, `comics_releases`, `schedule`, `system`; каналы `in_app / push / email`; режимы `instant / digest` | `lib/notifications/types.ts`, `lib/notifications/preferences.ts` |
| События-источники уведомлений: подписчик, заявка, принятие, реакция, комментарий, ответ, сообщение клуба, новая серия/сезон/глава/том, ожидаемый релиз, изменение расписания | триггеры в `20261227030000_notifications_automation.sql` (follows insert+update, review_reactions, reviews, club_posts) → definer `notifications_ingest`; релизы — `lib/automation/releases.ts` |
| Центр уведомлений: список, фильтры «все/непрочитанные/архив», счётчик непрочитанных, прочитать одно/все, вернуть в непрочитанные, архив/распаковать, пагинация курсором (`created_at`, limit 1..50), внутренние ссылки, состояния загрузки/пусто/ошибки | `components/notifications/NotificationCenter.tsx`, `app/notifications/page.tsx`, `app/api/notifications/route.ts`, `lib/notifications/format.ts` |
| Настройки: матрица категория × канал, мастер-переключатели Web Push/Email, тихие часы (вкл/выкл + интервал), дайджест (время + таймзона IANA), частотные лимиты (в час 1..1000, в день 1..5000), список устройств Web Push | `components/notifications/NotificationSettings.tsx`, `components/profile/dashboard/AccountSettings.tsx`, `app/api/notifications/preferences/route.ts`, `lib/notifications/schedule.ts`, `lib/notifications/preferences.ts` |
| Дефолты: все категории `in_app/instant` включены, push/email выключены; таймзона Europe/Moscow, тихие 23:00–08:00 выключены, дайджест 09:00 выключен, лимиты 12/час и 60/день | `lib/notifications/preferences.ts` |
| Web Push: регистрация только по явному действию пользователя (клик «Подключить устройство»), RPC `push_subscription_register`, лимит 10 устройств (превышение → 409), RLS: только select/delete своих подписок, в API не отдаются `endpoint`/ключи; удаление/отписка; expired/disabled; мультиустройство | `app/api/notifications/push/subscriptions/route.ts`, `lib/notifications/push.ts`, `lib/notifications/client.ts`, `public/sw.js`, миграция C |
| Отправка Web Push через существующие VAPID-ключи (не генерируются и не меняются); без ключей — `{ok:false, disabled:true, message:'vapid_not_configured'}` | `lib/notifications/push-sender.ts` |
| Email-адаптер с безопасным disabled-фолбэком: без `EMAIL_ENABLED=true` / `EMAIL_PROVIDER` / `EMAIL_FROM` / `EMAIL_API_KEY` или без транспорта возвращает `{status:'disabled'}`; шаблоны с экранированием HTML и запретом внешних ссылок; idempotencyKey; реальная отправка не подключена (транспорт провайдера в раннере не передан) | `lib/notifications/email.ts`, `lib/automation/jobs.ts` |
| Автоматизация релизов аниме: реальный каталог (`loadTitles`), новые серии, новые сезоны (`seasonNumberFromTitle`), фильмы/OVA/ONA/specials, изменение расписания (с отменой устаревшего ожидаемого релиза), ожидаемые релизы; различение даты discovery vs release date: lookback 3 дня / горизонт 14 дней / порог пересчёта 6 часов; повторный синк не создаёт дублей (event_key + dedupeKey `userId|dedupeKey`) | `lib/automation/releases.ts`, `lib/automation/sources.ts`, `lib/automation/runner.ts`, `lib/automation/store.ts` |
| Автоматизация релизов комиксов: дифф глав/томов/работ (`diffComicsReleases`, текстовые/hosted обновления) и гейт `isComicsReleaseEligible`; на базе A публичного каталога комиксов нет → источник честно `{available:false, reason:'comics_catalog_not_available', works:[]}`, события не выдумываются; фабрика `comicsReleaseSourceFromRows` готова к подключению будущего адаптера | `lib/automation/releases.ts`, `lib/automation/sources.ts` |
| Задания: `releases`, `deliveries`, `digests`, `cleanup`; защита от параллельного запуска (`automation_try_lock` / `automation_unlock`), лимиты батчей и конкурентности, идемпотентность, чекпоинты, ретраи exp backoff + jitter, max attempts, DLQ, таймауты `withTimeout`, статусы `succeeded/partial/skipped/failed`, без бесконечных ретраев (дайджест — 5 попыток, доставка — `max_attempts`), сбой одного события/подписчика не теряет остальные | `lib/automation/runner.ts`, `lib/automation/store.ts`, `lib/automation/jobs.ts`, `lib/notifications/retry.ts` |
| Мониторинг: `GET /api/automation/status` — `health`, `staleJobs`, счётчики (`pendingDeliveries`, `failedDeliveries`, `deadDeliveries`, `deadLetters`), `lastSuccessByJob` | `lib/automation/status.ts`, `app/api/automation/status/route.ts` |
| Cron-роут: `POST /api/cron/[job]` — 503 если `AUTOMATION_CRON_SECRET` не задан, 401 при неверном секрете (`x-cron-secret` или `Authorization: Bearer`), 400 неизвестное задание, 503 `supabase_not_configured`, 200/500 по статусу (`{ok, result}`) | `app/api/cron/[job]/route.ts`, `lib/automation/cron-auth.ts` |
| Тихие часы, дайджесты, DST по таймзоне; отмена устаревших уведомлений | `lib/notifications/schedule.ts`, `lib/notifications/digest.ts`, `notifications_cancel_stale` в миграции C, `runCleanupJob` |
| UI/UX: русский по умолчанию, тёмная тема + индиго, адаптивность, клавиатурная доступность, `role=alert/status`, `aria-pressed`, `aria-live`, состояния загрузки/пусто/ошибки | `components/notifications/*`, `app/notifications/page.tsx`, `app/user-platform.css` |

---

## E. Безопасность и приватность

- **RLS**: на всех таблицах C включён RLS; пользователю доступны только свои строки (select/update/delete для уведомлений/настроек; для `push_subscriptions` — только select/delete своих, вставка/обновление только через definer-RPC `push_subscription_register`). Прямой insert уведомлений от `anon`/`authenticated` отклоняется RLS; запись идёт только через definer-функцию `notifications_ingest`.
- **Definer-функции** закрепляют `search_path`; служебные RPC (`notifications_ingest`, `notifications_cancel_stale`, `automation_try_lock`, `automation_unlock`, `automation_claim_deliveries` и др.) выданы только роли `service_role`.
- **Запрещённые операции**: в миграции C нет `drop owned`, `reassign`, `drop ... cascade`, `disable row level security` — проверяется контрактными тестами `tests/user-platform-c.test.ts`. `acl-normalization.sql` и `auth-users-indexes.sql` в миграции приложения не включались.
- **Учёт `user_blocks`**: проверка блокировок в definer-функциях C идёт через `to_regclass('public.user_blocks')`, поэтому код функций не ломается при отсутствии таблицы блокировок.
- **Секреты**: `.env.local`, токены, пароли, ключи не читались и не печатались; секретов в коде, миграциях, тестах и диффе C нет (скан по шаблонам ключей не выявил совпадений, кроме имён ролей `service_role` в SQL/тестах). Логи заданий используют безопасные сообщения об ошибках без секретов.
- **Web Push**: `endpoint`, `p256dh`, `auth` не возвращаются клиенту в списке устройств; подписка регистрируется только по явному действию пользователя (клик), ключи `VAPID_PUBLIC`/`VAPID_PRIVATE` не генерировались и не менялись; `app/api/push/vapid/route.ts` и legacy `/api/push/*` не трогались.
- **Email**: без настроек/транспорта адаптер находится в disabled-состоянии и не выполняет сетевых вызовов; HTML-шаблоны экранируют пользовательские строки и не пропускают внешние ссылки.
- **Ссылки уведомлений**: санитизация `sanitizeNotificationLink` (только внутренние пути).
- **Лимиты запросов**: `lib/rateLimit.ts` дополнен правилами C (уведомления, настройки, push-подписки, cron).
- **Supabase staging/production**: в ходе этой работы команды Supabase CLI не выполнялись, роль `cli_login_postgres` не создавалась; staging и production не изменялись.
- **Проверено / не проверено**: RLS-политики и definer-функции C проверены статически (контрактные тесты миграции и API-тесты с моками Supabase), на живой БД staging не выполнялись — это входит в действия владельца (раздел I).

---

## F. Тесты и проверки

### F.1. Тесты направлений `tests/user-platform-*`

| Файл | Ветка, где находится | Тестов | Результат |
|---|---|---:|---|
| `tests/user-platform-a.test.ts` | A, B, C | 28 | 28 passed |
| `tests/user-platform-a-api.test.ts` | A, B, C | 27 | 27 passed |
| `tests/user-platform-b.test.ts` | B | 17 | 17 passed |
| `tests/user-platform-b-api.test.ts` | B | 24 | 24 passed |
| `tests/user-platform-c.test.ts` | C | 46 | 46 passed |
| `tests/user-platform-c-api.test.ts` | C | 25 | 25 passed |
| `tests/user-platform-c-jobs.test.ts` | C | 50 | 50 passed |
| **Итого A + C на ветке C** | C | **176** | **176 passed, 0 failed** |
| **Итого A + B на ветке B** | B | **96** | **96 passed, 0 failed** |
| **Итого A + B + C** | — | **217** | все passed |

Что покрывают тесты C:
- `user-platform-c.test.ts` — чистые модули (типы/категории, расписание с таймзонами и DST, тихие часы, настройки и дефолты, backoff/jitter/классификация ошибок, формат и санитизация ссылок, push payload/валидация/лимит, email-адаптер и шаблоны, дайджест), диффы релизов аниме/комиксов (серии, сезоны, фильмы/OVA/ONA/specials, изменение расписания, discovery vs release date, дедупликация), источники (каталог аниме, недоступность комиксов), сводка статуса, cron-auth, контракт миграции C (RLS, definer, гранты, триггеры, отсутствие запрещённых операций).
- `user-platform-c-api.test.ts` — контракты API: `/api/notifications` (фильтры, курсор, пагинация, read/unread/archive, read_all/archive_all, DELETE, валидация UUID/лимитов), `/api/notifications/preferences` (GET/PATCH, валидация), `/api/notifications/push/subscriptions` (GET/POST/DELETE, 201, 409 `too many subscriptions`, 401, 503), `/api/cron/[job]` (503 без секрета, 401 неверный секрет, 400 неизвестное задание, 200/500 по статусу, 503 `supabase_not_configured`, `cache-control: no-store`), `/api/automation/status` (200/500, 503).
- `user-platform-c-jobs.test.ts` — задания на `FakeAutomationStore`: блокировки и жизненный цикл запуска; `deliveries` (push ok, 5xx/backoff, max_attempts → dead + DLQ, 410 → expired, 400 → dead + DLQ, push disabled, нет/expired/disabled подписки, удалённое уведомление, digest_id, сбой загрузки контекста, email disabled/enabled/503/без адреса, таймаут push, лимиты batchSize/maxTotal); `releases` (синк каталога, повторный синк без дублей, изоляция подписчиков, schedule_change с отменой старого expected, комиксы недоступны, сбой ingest у одного подписчика, сбой поиска подписчиков, `animeSource.available=false`); `digests` (push/email ok, 5xx/backoff, 5-я попытка, dead + DLQ, disabled push/email, пустой, удалённые уведомления, expired/disabled подписка, сбой контекста); `withTimeout`, `buildRunnerDeps`, `executeAutomationJob`.

Покрытие сценариев раздела 8 (сквозная карта):
- **A**: изоляция auth/профилей (доступ только к своим данным, публичный профиль по username), конфликты библиотеки/прогресса (повторные/параллельные обновления, разрешение конфликтов), экспорт/удаление аккаунта, rate limit.
- **B**: приватность и блокировки соцграфа (скрытие контента от заблокированных/приватных профилей, заявки на подписку), отзывы/реакции/комментарии/жалобы, рекомендации и обратная связь.
- **C**: уведомления (центр, счётчики, прочитано/архив, пагинация), настройки категория × канал × режим, тихие часы/дайджесты/DST, Web Push (регистрация, лимиты, удаление, expired, disabled), email disabled-фолбэк, автоматизация релизов аниме и комиксы за гейтом, дедупликация, ретраи/backoff/таймауты/DLQ, отмена устаревших уведомлений.

### F.2. Команды и результаты

| Проверка | Где выполнялась | Результат |
|---|---|---|
| `npx tsc --noEmit` | worktree C (финально) | exit 0, ошибок нет |
| `npx eslint` по всем новым/изменённым JS/TS-файлам C (32 файла: `lib/notifications/*`, `lib/automation/*`, `app/api/notifications/**`, `app/api/cron/**`, `app/api/automation/**`, `components/notifications/*`, `app/notifications/page.tsx`, `components/profile/dashboard/AccountSettings.tsx`, `components/layout/SiteHeader.tsx`, `lib/rateLimit.ts`, `tests/user-platform-c*.test.ts`) | worktree C | exit 0, 0 errors, 0 warnings |
| `node --check public/sw.js` | worktree C | exit 0 |
| `npx vitest run tests/user-platform-a*.test.ts tests/user-platform-b*.test.ts tests/user-platform-c*.test.ts` | worktree B | 96/96 passed |
| То же (файлы A + C) | worktree C | 176/176 passed |
| Полный `npx vitest run` | worktree C (финальный прогон) | 543 теста: 537 passed, 0 failed, 6 pending; 201 сьют, 0 failed suites |
| Полный `npx vitest run` | worktree B (при верификации B) | 463 теста: 457 passed, 0 failed, 6 pending |
| `npm run build` (`node scripts/build.mjs`) | worktree C | exit 0, `Compiled successfully`; в маршрутах: `/notifications`, `/api/notifications`, `/api/notifications/preferences`, `/api/notifications/push/subscriptions`, `/api/cron/[job]`, `/api/automation/status` |
| `npm run build` | worktree B (при верификации B) | успешно |
| Миграции/RLS/API/a11y/security | worktree C | контрактные тесты миграции и API-тесты (моки Supabase), ESLint strict, типизация Next.js при сборке. Ручной аудит a11y в браузере и live-применение миграций не выполнялись (нет браузера/доступа к staging в сессии) |

**Baseline-падения (не регрессии C)**:
- `tests/cache-concurrency.test.ts` — известный флейк (в одном из прогонов на ветке B падал, в финальном полном прогоне C прошёл). К изменениям A/B/C не относится.
- 6 pending-тестов присутствуют в базовом наборе репозитория и в ветках B и C одинаковы.

---

## G. Ветки, коммиты, worktree, PR, базы

| Направление | Ветка | База | Worktree | Коммит(ы) | Файлов | PR |
|---|---|---|---|---|---|---|
| A | `feat/account-profile-foundation` | `origin/main` (`0f9e99d`) | `D:\ПРОЕКТ_AniNova\aninova-user-platform-a` | `07da867` — `feat(user-platform): add account, profile, library and progress foundation` | 39 | не создан |
| B | `feat/social-recommendations` | `feat/account-profile-foundation` (`07da867`) | `D:\ПРОЕКТ_AniNova\aninova-user-platform-b` | `a001c40` — `feat(user-platform): add social graph, reviews, feed, clubs and recommendations` | 38 | не создан |
| C | `feat/notifications-automation` | `feat/account-profile-foundation` (`07da867`) | `D:\ПРОЕКТ_AniNova\aninova-user-platform-c` | `de89965` — `feat(user-platform): add notification center, push subscriptions and release automation`; следующий docs-коммит — этот отчёт | 34 + отчёт | не создан |

**Compare-ссылки для создания PR владельцем (base ← head):**

- A (base `main`):
  https://github.com/Artem6353/anistream/compare/main...feat/account-profile-foundation?expand=1
- B (base `feat/account-profile-foundation` — реальная зависимость от A):
  https://github.com/Artem6353/anistream/compare/feat/account-profile-foundation...feat/social-recommendations?expand=1
- C (base `feat/account-profile-foundation` — код уведомлений и релиз-автоматизации не зависит от B и соцленты):
  https://github.com/Artem6353/anistream/compare/feat/account-profile-foundation...feat/notifications-automation?expand=1

**Зависимости и порядок**:
- B зависит от A (использует таблицы/RPC фундамента). Ветка C базируется на A и не импортирует B-код; при этом миграция C создаёт триггеры на таблицы соцграфа из B, поэтому **порядок применения миграций и мержа: A → B → C**.
- После мержа A ветки B и C стоит перенацелить на `main` (или смержить в `main` после A).

**CI / mergeability / конфликты**:
- PR не созданы, поэтому статус CI GitHub, mergeability и конфликты на стороне GitHub не определялись (нет `gh`/токена в окружении).
- Потенциальные текстовые пересечения при объединении B и C: `lib/rateLimit.ts` изменён в обеих ветках (B добавляет правила соцграфа, C — уведомлений) → при слиянии второй ветки возможен конфликт, потребуется rebase/разрешение конфликта. B также расширяет `app/profile/[username]/page.tsx` из A (C этот файл не трогает).
- Внутри текущих веток конфликтов нет: каждая ветка собрана от своей базы и проходит проверки.

**Git-гигиена**:
- `PR #83–#93` не трогались; в `main` ничего не мержилось; auto-merge, force push, `git reset --hard`, `git clean`, `git add -A` не использовались; в коммит C включены только файлы C (явный список из 34 файлов), незакоммиченные изменения других worktree не затрагивались; `.next`/кэши/конфиги не удалялись; старые worktree не prune-ились.
- В коммитах A/B/C нет секретов, реальной отправки писем/пушей, изменений production, OAuth/SMTP/VAPID.

**Базы данных**:
- `aninova-staging` (`lbuqkcwlvqfyfzwgokdu`): не изменялась.
- production `zroevqmqnsyglyodgunz`: не трогался (даже не читался).
- Миграции к применению (в порядке номеров): `20261227010000_user_platform_foundation.sql` (A) → `20261227020000_social_recommendations.sql` (B) → `20261227030000_notifications_automation.sql` (C).

---

## H. Статус live-интеграций

| Компонент | Статус | Детали |
|---|---|---|
| Supabase Auth: регистрация/вход/recovery/повторная отправка/смена пароля | Код, API, UI и тесты готовы; **live не проверялось** | Redirect URLs, email-шаблоны провайдера настраиваются владельцем на staging; реальные письма не отправлялись |
| Миграции A/B/C | SQL-файлы готовы, проверены контрактными тестами; **на staging не применялись** | Live-применение — только после бэкапа и проверки восстановимости (раздел I) |
| Web Push (новое поколение): подписки, SW, отправка | Код, API, UI, SW и тесты готовы; **реальных пушей не было** | Используются существующие env `VAPID_PUBLIC`, `VAPID_PRIVATE`, `PUSH_CONTACT`; ключи не менялись; без ключей push-канал в disabled |
| Web Push legacy (`push_subs`, `send-push.mjs`, `/api/push/*`, `app/api/push/vapid/route.ts`) | Не изменялось | Оставлено как есть, с новым поколением не смешивалось |
| Email-уведомления | Адаптер и шаблоны готовы; **в раннере disabled** | Транспорт провайдера не подключён (так задумано в рамках задачи); реальных писем и SMTP-настроек нет |
| OAuth-провайдеры | Не настраивались | Вне рамок выполненной работы |
| Автоматизация релизов аниме | Код на реальном каталоге (`titles.json`/`loadTitles`), покрыта тестами; **вживую по расписанию не запускалась** | Запуск — через `POST /api/cron/releases` с `AUTOMATION_CRON_SECRET` |
| Автоматизация релизов комиксов | Дифф и гейт готовы; **источник недоступен на базе A** | `loadComicsReleaseSource()` возвращает `available:false, reason:'comics_catalog_not_available'`; события не выдумываются |
| Задания `deliveries`/`digests`/`cleanup` | Код и тесты готовы; **вживую не запускались** | Расписание задаёт владелец (Vercel Cron или внешний планировщик) |
| Мониторинг `GET /api/automation/status` | Код и тесты готовы; **live не опрашивался** | Требует настроенный `AUTOMATION_CRON_SECRET` и Supabase на сервере |
| Staging / production БД | Staging не изменялась; production не трогался | Роль `cli_login_postgres` не создавалась (CLI-команды не выполнялись) |

---

## I. Только реальные действия владельца

1. **Создать PR по compare-ссылкам** (раздел G): A → `main`; B → `feat/account-profile-foundation`; C → `feat/account-profile-foundation`. Дождаться CI, проверить и смержить A, затем B и C (при слиянии B и C возможен конфликт в `lib/rateLimit.ts` — разрешить вручную, без force push).
2. **Live-применение миграций на `aninova-staging` (`lbuqkcwlvqfyfzwgokdu`)** — строго по процедуре, в порядке номеров (A → B → C):
   - проверить текущее состояние staging;
   - сделать свежий бэкап в `D:\AniNova-Backups\aninova-staging\`, проверить целостность и восстановимость по `RESTORE_RUNBOOK.md`, зафиксировать SHA/дату/область/результат;
   - применить по порядку `20261227010000_user_platform_foundation.sql` → `20261227020000_social_recommendations.sql` → `20261227030000_notifications_automation.sql` (миграция C создаёт триггеры на таблицы соцграфа из B, поэтому без B не применяется);
   - после каждой не-readonly команды Supabase CLI проверять временную роль `cli_login_postgres`, при наличии удалять только через `DELETE /v1/projects/lbuqkcwlvqfyfzwgokdu/cli/login-role` (ждать HTTP 200), затем подтверждать `cli_login_roles=0`; не использовать `DROP OWNED`/`REASSIGN`/`CASCADE`;
   - `acl-normalization.sql` и `auth-users-indexes.sql` — никогда на managed staging и не в миграциях приложения.
3. **Настроить окружение деплоя** (значения секретов — только в панели окружения, не в git и не в чате):
   - `AUTOMATION_CRON_SECRET` — обязательно, иначе cron-роут отвечает 503;
   - при необходимости `AUTOMATION_WORKER_ID`, `NEXT_PUBLIC_SITE_URL`/`SITE_URL` (ссылки в письмах/пушах);
   - `VAPID_PUBLIC`, `VAPID_PRIVATE`, `PUSH_CONTACT` — существующие ключи проекта, **не менять**;
   - `EMAIL_ENABLED`, `EMAIL_PROVIDER`, `EMAIL_FROM`, `EMAIL_API_KEY` — только когда решите включить email; дополнительно потребуется подключить транспорт провайдера в коде (сейчас раннер создаёт адаптер без транспорта, поэтому email в disabled-режиме).
4. **Настроить расписание cron** (Vercel Cron или внешний планировщик) на `POST /api/cron/releases`, `/api/cron/deliveries`, `/api/cron/digests`, `/api/cron/cleanup` с заголовком `x-cron-secret` или `Authorization: Bearer`. Ориентир по частоте: `deliveries` — каждые 1–5 минут, `digests` — каждые 5–15 минут, `releases` — раз в 15–60 минут, `cleanup` — раз в сутки.
5. **Smoke-проверка на staging после применения миграций**: регистрация/вход → `/profile/settings` → настройки уведомлений → подключение Web Push-устройства в браузере по HTTPS (только по клику пользователя) → ручной вызов `POST /api/cron/releases` → запуск `deliveries` → проверка уведомления в `/notifications` и `GET /api/automation/status`.
6. **Auth на staging** (если нужна live-проверка): добавить redirect URLs (включая `/auth/reset`) и при необходимости настроить email-шаблоны Supabase Auth; OAuth-провайдеры — по необходимости.
7. **Включение email** (опционально, отдельным изменением кода): реализовать `EmailTransport` выбранного провайдера и передать его в `buildRunnerDeps`/раннер; до этого email-канал остаётся в безопасном disabled-режиме.

---

## J. Ограничения и известные проблемы

- **Baseline-флейк** `tests/cache-concurrency.test.ts` (существовал до A/B/C; в финальном прогоне C прошёл). Не является регрессией.
- **6 pending-тестов** в базовом наборе репозитория (одинаково в ветках B и C).
- **Комиксы**: на базе A нет публичного каталога комиксов, поэтому автоматизация релизов комиксов работает только через `comicsReleaseSourceFromRows` (тесты/будущий адаптер); в проде источник честно возвращает `available:false`.
- **Email**: в рамках задачи транспорт провайдера не подключался; адаптер находится в disabled-режиме, реальные письма не отправляются.
- **Порядок миграций**: миграция C создаёт триггеры на таблицы `follows`, `reviews`, `review_reactions`, `club_posts` из миграции B безусловно (это проверяется контрактными тестами), поэтому применять её нужно после B. Код C от B-кода не зависит, но SQL-зависимость от схемы B существует; вариант на будущее — сделать создание триггеров условным через `to_regclass` (см. backlog).
- **Live-проверки**: RLS-политики и definer-функции C проверены контрактными тестами и API-тестами с моками; на живой БД staging не выполнялись. Ручной аудит доступности в браузере (скринридер/клавиатура) и визуальный осмотр UI не выполнялись — браузерные инструменты в сессии были недоступны; в коде заложены семантика, `aria-*`, `role`, состояния загрузки/пусто/ошибки.
- **PR/CI**: PR не созданы, статус CI и mergeability не проверялись (нет `gh`/токена).
- **Потенциальный конфликт B ↔ C** в `lib/rateLimit.ts` при слиянии — ожидаем, разрешается вручную.

---

## K. Оставшийся backlog

1. Подключить email-транспорт реального провайдера (реализация `EmailTransport` + передача в раннер) и включить email-сценарии для дайджестов и instant-доставки.
2. Адаптер каталога комиксов для автоматизации релизов (когда появится каталог/источник) — `comicsReleaseSourceFromRows` и дифф уже готовы; нужно только подключить строки реального каталога.
3. Live-верификация после применения миграций: RLS на staging (негативные проверки доступа к чужим уведомлениям/подпискам), реальный push через HTTPS-браузер, доставка дайджеста по расписанию, прогон `cleanup`.
4. Ручной аудит a11y (клавиатурная навигация, скринридер, контраст) и визуальный smoke UI в браузере на десктопе/мобильном.
5. После создания PR — дождаться CI, разрешить возможный конфликт `lib/rateLimit.ts` между B и C, выполнить мерж в порядке A → B → C.
6. Настроить мониторинг/алерты на `GET /api/automation/status` (`health`, `staleJobs`, рост `deadLetters`/`deadDeliveries`).
7. Опционально: сделать создание триггеров C на таблицы B условным (через `to_regclass`/динамический SQL), чтобы миграция C применялась и на схеме без B; при необходимости — расширение дайджестов (отдельные окна по категориям) и дополнительные каналы.
