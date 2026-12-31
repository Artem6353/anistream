# AniNova 3.0 — Integration, Staging Validation & Release Readiness Report

Дата: 2026-12-28 · Ветка: integration/aninova-full-stack-2026-12 · База интеграции: 0f9e99d (main, PR #78) · База сравнения: 245 файлов, +41 793 / -701 строк · Staging: aninova-staging (lbuqkcwlvqfyfzwgokdu) · Production (zroevqmqnsyglyodgunz) не затрагивался.

Статусы в отчёте: **Implemented** — код/миграция в ветке; **Locally verified** — проверено локально; **CI verified** — подтверждено CI-прогоном; **Staging verified** — проверено на aninova-staging. Pending не считается passed.

---

## A. Executive summary

- Все 14 PR (#83–#96) сведены в integration-ветку merge-коммитами --no-ff (14 merge-коммитов, HEAD до отчёта 2d2efd8). PR остаются открытыми, не смержены; production deploy не выполнялся.
- Цепочка миграций A → B → C (20261227000000 comics → …010000 → …020000 → …030000) применена на staging (exit 0), ledger 49 → 53. По пути выявлены и исправлены 2 реальных staging-конфликта (legacy kind='unknown', legacy view public_profiles) — отдельными коммитами b9dc2e0 и 2d2efd8; после каждого non-readonly вызова Supabase CLI роль cli_login_* удалена и подтверждено cli_login_roles="" (0).
- Бэкап перед миграциями: зашифрованный 7z-архив (7zAES -mhe=on), SHA-256 совпадает с sidecar, локальное восстановление и его верификация — PASS; временный локальный стек остановлен и удалён.
- Live-проверка staging на синтетических аккаунтах (User A, User B, приватный User P; service_role для служебных RPC): **78/78 passed**, остатки синтетических данных 0, cli_login_roles=0.
- Quality gates после правок миграций: tsc 0 ошибок, eslint 0 ошибок (21 warning — baseline), vitest 953 passed / 0 failed / 6 pending (959), build 0, comics views audit 0, node --check sw.js OK, git diff --check OK; Playwright E2E 34/34; smoke — все маршруты OK. qa:e2e на локальном сервере без env: 4 OK / 7 FAIL / 1 SKIP — все FAIL объясняются отсутствием Supabase/Upstash/Turnstile/site-URL в окружении (см. F).
- Release-ready на уровне «ветка + staging»: да, при условиях: (1) review и merge PR integration → main владельцем; (2) production deploy — только владельцем; (3) до продакшена задать cron secret/расписание, VAPID/email/OAuth, Redis/Upstash, GitHub Secrets; (4) продуктово подтвердить политику public_profiles и anon-гранты (наблюдения, утечки данных нет).

---

## B. PR inventory (#83–#96)

Все PR: open, non-draft, head SHA совпадает с проинтегрированным (GitHub API, 2026-12-27/28).

| PR | Ветка | Head SHA | Merge-коммит в integration | Тема (title) | Конфликты / интеграционные правки |
| --- | --- | --- | --- | --- | --- |
| #83 | fix/comics-foundation-pr | 4a17c35 | 3629343 | feat(comics): add Comics foundation and public-view contracts | — |
| #84 | fix/comics-public-views-definer-drift-v2 | 8fed568 | 7e9edc0 | fix(comics): repair public view definer drift (rev2) | — |
| #92 | feat/comics-reader-stacked | 5018256 | 543f19c | feat(comics): public comics catalog, work pages and chapter reader (P4) | — |
| #93 | feat/comics-gb16-reader-rev2 | c38a475 | f02dc9d | feat(comics): hosted pages, Russian text chapters and novel support (GB-16) | — |
| #88 | feat/global-search-v2 | fc0532f | a859806 | feat(search): global search v2 with ranking, typos, transliteration and filters | — |
| #89 | fix/anime-catalog-correctness | cba7af4 | 706b3ed | fix(catalog): honest availability, lazy franchise extras, full-week schedule and year-preserving links | — |
| #85 | feat/redis-staging-prefix | f171fa3 | 5581b9c | feat(cache): isolate staging Redis keys and cache catalog/search | Конфликт app/api/search/route.ts: оставлен поиск v2 (#88), кэширование через readThroughJsonCache(catalogSearchV2CacheKey(...)) |
| #86 | chore/node24-workflows | 3580154 | 7d5800d | chore(ci): standardize GitHub workflows on Node 24 | — |
| #87 | fix/providers-embed-rate-limit | 59b6b65 | cea2aaa | fix(security): rate-limit provider embed URL resolution | — |
| #90 | fix/player-source-fixes | 07b323a | 3396389 | fix(player): source fallback, quality switch, retry and embed watchdog (GB-06..GB-09) | — |
| #91 | fix/episode-automation-supabase-url | a81f0a0 | 4e5bfdf | fix(ci): resolve Supabase URL via NEXT_PUBLIC_SUPABASE_URL in push and QA workflows | — |
| #94 | feat/account-profile-foundation | 07da867 | b0a2b85 | feat(user-platform): add account, profile, library and progress foundation | Миграция 20261227010000: drop view if exists public.public_profiles (2d2efd8) |
| #95 | feat/social-recommendations | a001c40 | 8dedc5b | feat(user-platform): add social graph, reviews, feed, clubs and recommendations | — |
| #96 | feat/notifications-automation | 4a7d80b | a0f92a4 | feat(user-platform): add notification center, push subscriptions and release automation | Миграция 20261227030000: DO-блок legacy notification_preferences (8bfbc66) |

Интеграционные коммиты совместимости (до финальных правок миграций): 8bfbc66 (DO-блок legacy notification_preferences в миграции C), c1ed829 (PGlite-тест tests/user-platform-c-legacy-migration.test.ts), b5896f9 (/api/recommendations перед /api/reco в lib/rateLimit.ts), 6435237 (tests/integration-cross-pr.test.ts). Финальные staging-фиксы: b9dc2e0 (миграция A: kind 'unknown'), 2d2efd8 (миграция 010000: drop legacy view).

---

## C. Integration architecture

- Приложение: Next.js (App Router) + API routes; Supabase (Auth, PostgREST, Storage, RLS) как единственный бэкенд данных; кэш каталога/поиска — файловый или Redis (Upstash) с префиксом окружения (PR #85).
- Новые домены (PR #92–#96):
  - Comics rev2 (миграция 20261227000000): comic_chapter_pages, comic_chapter_texts, comic_volumes; новые owner-rights view comic_public_hosted_chapters / comic_public_chapter_pages / comic_public_chapter_texts / comic_public_volumes (security_barrier, security_invoker=false, owner postgres); bucket comic-pages (private) для хостинга страниц; base-таблицы comic_* доступны только service_role.
  - User platform foundation (20261227010000): user_library_items, user_lists, user_list_items, user_progress + RPC upsert_user_progress; privacy-safe view public_profiles, public_library_items, public_lists.
  - Social & recommendations (20261227020000): user_blocks, content_reports, recommendation_feedback, activity_events; колонки follows.status, clubs.is_private, reviews.kind/is_spoiler/deleted_at/updated_at/reply_to_id; RPC social_follow/unfollow/respond_follow/block/graph/feed/club_create/reviews_list/comments_list/activity_emit/delete_review; RLS-политики на follows/reviews/review_reactions/club_members/club_posts.
  - Notifications & automation (20261227030000): notification_preferences (PK user_id,category,channel; category/channel/mode checks; legacy-колонки new_episodes/general сохранены), user_notification_settings, notifications, push_subscriptions, notification_digests, notification_deliveries, release_events, automation_runs/locks/checkpoints/dead_letters; триггеры notifications_follows_ai/au, notifications_reactions_ai/au, notifications_reviews_ai, notifications_club_posts_ai; RPC push_subscription_register, notifications_ingest/cancel_stale, automation_try_lock/unlock/claim_deliveries (service_role).
- Безопасность контура: все 22 новые таблицы с RLS=true; security definer функции с set search_path = public, pg_temp; публичные только notifications_try_uuid и social_try_uuid (не definer); /api/automation/status и cron-эндпоинты fail-closed по CRON_SECRET.
- Роуты: /api/comics/*, /api/social/*, /api/notifications/*, /api/automation/status, /api/recommendations, /api/search (v2), /api/providers/*, /api/social/reviews.

---

## D. Migration audit

### D.1. Ledger и порядок

| Этап | Ledger count | Последняя версия | Примечание |
| --- | --- | --- | --- |
| До применения (pre-audit) | 49 | 20261213200323 | снимок staging до миграций |
| После применения (post-audit) | 53 | 20261227030000 | +4 версии строго по порядку |

Применённые версии (ledger):
1. 20261227000000 comics_reader_rev2_pages_texts_novels
2. 20261227010000 user_platform_foundation
3. 20261227020000 social_recommendations
4. 20261227030000 notifications_automation

Renames: нет (все 4 версии — новые файлы с фиксированными именами; исторические 12 ledger-only версий не переименовывались).

### D.2. Ход применения и 2 staging-конфликта

- Изолированный push-каталог: 53 файла = 41 файл из repo + 12 исторических ledger-only миграций staging (без них CLI падает DbPushMissingLocalError): 20261126_comics_b3c1_integrity_hardening, 20261205_comics_b3g_metadata_discovery, 20261207_comics_b3i_chapter_discovery, 20261208_comics_b3k_automation_orchestrator, 20261209_aninova_b4_unified_auth_profile_library, 20261210_profile_lists_favorite_column, 20261212_push_devices, 20261213000001_notification_preferences, 20261213000002_push_deliveries, 20261213140127_catalog_discovery_foundation, 20261213140204_catalog_discovery_language_tracks, 20261213200323_provider_hydration_supabase_state. Repo-каталог migrations этих файлов не содержит (см. Owner actions / Backlog).
- Dry-run: ровно 4 миграции в порядке 000000 → 010000 → 020000 → 030000. db reset на staging не выполнялся.
- Попытка 1: 20261227000000 упала: check constraint "comic_works_kind_check" violated by some row (23514) — в staging 216 строк comic_works с kind='unknown' (default колонки из 20261125). Транзакция откатилась, staging не изменён. Фикс: 'unknown' добавлен в допустимые kind (коммит b9dc2e0).
- Попытка 2: 20261227000000 применилась; 20261227010000 упала: cannot drop columns from view (42P16) на create or replace view public.public_profiles — в staging оставалась legacy view v1 (колонки user_id, biography, profile_visibility, …) от ledger-only миграции; зависимостей и грантов не было, текущий код её не использует. Фикс: drop view if exists public.public_profiles перед create (no-op на чистой БД, гранты перевыданы ниже; коммит 2d2efd8).
- Попытка 3 (финальная): применены 010000, 020000, 030000; exit 0, "Finished supabase db push".
- После каждой non-readonly команды Supabase CLI: Remove-CliLoginRole (DELETE login-role, HTTP 200) + postcheck cli_login_roles="" (count 0). Read-only запросы роль не создают.

### D.3. Backup reference

- Архив: D:\AniNova-Backups\aninova-staging\aninova-staging-backup-2026-12-27T2100Z.7z · 19 879 809 Б · SHA-256 139628d9121aa7b93981f4b47d1d81b204e48b24df59232c39eb8f44ef20fe83 (совпадает с .sha256 sidecar).
- Шифрование: 7zAES, -mhe=on (без пароля 7z l → exit 255; с паролем 7z t/l/x → exit 0). 21 файл (20 файлов MANIFEST + сам MANIFEST.json) + 7 папок; 138 334 408 Б распакованных; MANIFEST 20/20 OK, лишних файлов 0.
- Пароль: Windows Credential Manager, target AniNovaStagingBackup:2026-12-27T2100Z (в память, не печатался и не записан в файлы).
- Локальное восстановление (PASS) и верификация: D:\AniNova-Backups\aninova-staging\_integ-2026-12-27\restore-work\RESTORE-VERIFICATION-2026-12-27T2100Z.md (+ logs\). Основное восстановление exit 0 (public 61, discovery 10 таблиц), history COPY 49, custom objects exit 0, ACL и auth-users-indexes — только через loopback TCP 127.0.0.1, exit 0. Сравнение с fresh-снимком staging: 35 MATCH, 4 платформенных отличия (11 _realtime/supabase_functions; 13 owner расширений supabase_admin vs postgres; 15/16 supabase_functions_admin; 52 только CRLF), 999 timestamp-различий. Ключевые MATCH: ACL 1981/c43b1bec…, views 9/security_invoker=false/9a7ee990…, ledger 49/f6aaf973…, rowcounts 423693/3216/176, storage 9/603 Б. restore-validation.sql против эталонов 24.12: 32 OK / 6 FAIL (13, 53, 54, 60, 64, 65 — устаревшие эталоны, не дефекты восстановления). Временный стек Supabase остановлен и удалён (контейнеры удалены, образы остались в Podman-машине), extract/ и санитизированная копия удалены.

### D.4. Post-audit staging (read-only)

- Ledger: 53, последняя 20261227030000. cli_login_roles="" (0).
- Таблицы: 22 новые таблицы, все RLS=true (activity_events, automation_*, comic_chapter_pages/texts, comic_volumes, content_reports, notification_*, notifications, push_subscriptions, recommendation_feedback, release_events, user_blocks, user_library_items, user_lists, user_list_items, user_notification_settings, user_progress).
- Storage: bucket comic-pages public=false (avatars/banners — public, как раньше).
- Views: 13 comic_public_* (9 старых + 4 новых hosted_chapters/chapter_pages/chapter_texts/volumes; security_barrier=true, security_invoker=false, owner postgres) + 3 admin-queue view.
- Триггеры: 6 notifications_* на follows/reviews/review_reactions/club_posts.
- notification_preferences: legacy-колонки new_episodes/general сохранены; добавлены category, channel, enabled, mode; PK (user_id, category, channel); checks category/channel/mode; FK → auth.users ON DELETE CASCADE.
- Функции: public 83 (57 + 26); non-definer только notifications_try_uuid и social_try_uuid.
- Права: 4 новые comic_public_* view — anon/auth/service SELECT=true; comic_chapter_pages/chapter_texts/volumes/works/chapters — anon/auth SELECT=false, только service_role; notifications/push_subscriptions/user_notification_settings имеют table-grant anon SELECT, но RLS без anon-политик → anon получает [] (проверено live; наблюдение для hardening).
- public_profiles: privacy-safe проекция (username, display_name, avatar_url, banner_url, bio, visibility, language, created_at, updated_at; без user_id/email/настроек), показывает и приватные профили с visibility='private' — код приложения скрывает приватную библиотеку; public_library_items/public_lists фильтруют visibility='public' (проверено live: anon_private_library_hidden, anon_private_lists_hidden).

---

## E. Staging verification (live, synthetic accounts only)

Скрипт: D:\AniNova-Backups\aninova-staging\_integ-2026-12-27\live\live-verify.ps1; результаты: live-verify-results.json, cleanup-leftovers.json. Синтетические аккаунты: integ-a-<ts>@example.test (A, public), integ-b-<ts>@example.test (B, public), integ-priv-<ts>@example.test (P, private); ключи anon/service_role и CLI-токен — только в памяти процесса.

Итог: **78/78 passed**, failed=0; cleanup удалил 3 synthetic auth-пользователя, клуб, синтетические строки; остатки по 17 таблицам = 0; cli_login_roles="" после прогона.

| Область | Проверок | Результат | Что подтверждено |
| --- | --- | --- | --- |
| Notifications visibility (anon/A/B/P) | 6 | PASS | anon select notifications=[]; anon insert denied; B получает new_follower от триггера; P получает follow_request; A получает follow_accepted; A не читает уведомления B |
| Anon table access denied | 10 | PASS | 8 таблиц: 401 permission denied (нет гранта); push_subscriptions и user_notification_settings: 200 [] (RLS без anon-политик) |
| public_profiles | 2 | PASS | публичные профили видны; приватный P присутствует как privacy-safe проекция с visibility-флагом (без user_id/email) |
| Comics views | 10 | PASS | 4 новые comic_public_* + comic_public_works — 200 для anon; 5 base-таблиц comic_* — 401/404 (закрыты) |
| Anon RPC denied | 8 | PASS | upsert_user_progress, push_subscription_register, social_club_create, social_follow, social_feed, notifications_ingest, automation_try_lock — отказ (401/403/404 PGRST); social_graph — 200 (публичный) |
| Library privacy | 8 | PASS | A пишет свою библиотеку; A не может писать/читать чужую; B не читает A; приватная библиотека/списки P скрыты от anon; A не читает библиотеку P |
| Lists | 4 | PASS | insert/own item; A не может добавить в список B; anon public_lists видит только публичный список A (1 шт.) |
| Progress | 2 | PASS | upsert_user_progress возвращает user_id=A, unit_number=3; B не видит прогресс A |
| Notification preferences/settings | 3 | PASS | upsert own prefs (201), чтение своих; запись за B — 403; невалидная category — 4xx; user_notification_settings own insert; за B — 403 |
| Push subscriptions | 2 | PASS | push_subscription_register RPC (валидные ключи) — 200; собственное устройство читается |
| Social | 10 | PASS | follow B (accepted), follow private P (pending), respond_follow accept, unblock, block → follow заблокирован, social_feed 200, club_create 200 + anon denied, social_graph P 200 |
| Reports / feedback | 4 | PASS | content_reports insert/own select; recommendation_feedback insert/own select; чужие — 403/[] |
| Notifications ingest (service_role) | 2 | PASS | notifications_ingest 200 + повтор с тем же dedupe_key → 1 строка; auth-вызов RPC — отказ |
| Automation (service_role) | 3 | PASS | try_lock: первый true, второй false; unlock чужой holder не снимает, свой снимает; claim_deliveries 200; auth-вызов — отказ |
| Other | 4 | PASS | anon notifications insert denied; прочие служебные проверки |

Ограничения staging-прогона: email и push реально не отправлялись (каналы отключены, внешние провайдеры не настроены); CRON_SECRET на staging не задан — /api/automation/status без секрета отвечает 503 fail-closed (проверено локально); реальные cron-запуски автоматизации не выполнялись (проверены RPC-примитивы).

---

## F. Regression testing

Логи: C:\Users\artem\AppData\Local\Temp\opencode\int-tsc3.txt, int-eslint3.json, int-vitest3.json, int-build3.txt, int-comics-audit3.txt, int-playwright.txt, int-smoke.txt, int-qae2e.txt.

| Гейт | Команда | Результат | Классификация |
| --- | --- | --- | --- |
| TypeScript | npx tsc --noEmit | exit 0, 0 ошибок | PASS (после правок миграций) |
| ESLint | npx eslint . | exit 0, 0 errors, 21 warning | PASS; 21 warning — baseline (opengraph-image.tsx 2, comics-тесты 14, HostedImagesReader.tsx 1, user-platform-c-legacy-migration.test.ts 4 no-explicit-any) |
| Unit/integration (vitest) | npx vitest run | 959 total: 953 passed, 0 failed, 6 pending; 306/306 suites passed | PASS; 6 pending — rls-contracts.test.ts (нужен локальный стек Supabase), baseline; cache-concurrency.test.ts в этом прогоне passed (известный флейк, baseline) |
| Build | npm run build | exit 0 | PASS |
| Comics views audit | npm run comics:views:audit | exit 0 | PASS |
| Service worker | node --check public/sw.js | exit 0 | PASS |
| YAML workflow | разбор 22 workflow-файлов (ранее) | 22 OK | PASS |
| Secret scan | скан изменённых файлов/миграций (ранее) | секретов нет | PASS |
| Diff hygiene | git diff --check | exit 0 | PASS |
| Playwright E2E | E2E_BASE=http://localhost:3217 npx playwright test (production build) | 34/34 passed (comics 13, player 5, responsive 5, search, smoke) | Locally verified (без staging env) |
| Smoke (prod build) | SMOKE_URL=http://localhost:3217 node scripts/smoke.mjs | exit 0, "All routes OK" | Locally verified |
| qa:e2e (prod build, без env) | QA_BASE_URL=http://localhost:3217 node scripts/qa-e2e.mjs | 4 OK / 7 FAIL / 1 SKIP | FAIL объяснены окружением: /api/health (8 предупреждений — env не заданы), /api/providers (sources=0, внешние провайдеры недоступны), sitemap/robots (NEXT_PUBLIC_SITE_URL не задан → localhost), /img повторный заголовок кэша (нет CDN/Upstash), providerCache backend=file reachable=null (Upstash не настроен), POST /api/social/reviews → 409 (supabaseConfigured()=false до проверки капчи; при настроенном Supabase — 403 fail-closed). data-блок SKIP (нет SUPABASE_URL/SERVICE_KEY в окружении; staging-данные не использовались) |

Специализированные тесты, прошедшие в общем прогоне: user-platform-a (28), user-platform-a-api (27), user-platform-b (17), user-platform-b-api (24), user-platform-c (46), user-platform-c-api (25), user-platform-c-jobs (50), user-platform-c-legacy-migration (5), integration-cross-pr (43), cache-concurrency (4).

Вывод по регрессиям: новых регрессий не выявлено; отличия от baseline — только 2 staging-фикса миграций (b9dc2e0, 2d2efd8), не меняющие поведение на чистой БД.

---

## G. Performance and security

Безопасность (подтверждено staging live + post-audit):
- RLS включён на всех 22 новых таблицах; anon не читает/не пишет пользовательские данные (RLS или отсутствие гранта); межпользовательская изоляция (A/B/P) подтверждена live.
- Base-таблицы comics (страницы/тексты/тома/главы/работы) закрыты для anon/auth — доступ только через owner-rights view и service_role; bucket comic-pages приватный.
- security definer функции имеют фиксированный search_path; гранты execute выданы минимально (notifications_ingest, automation_*, notifications_cancel_stale — только service_role); RPC upsert_user_progress принимает user_id только из auth.uid().
- Rate limiting: упорядочено правило /api/recommendations перед /api/reco (b5896f9), сохранён per-IP лимит providers/embed (#87).
- Бэкап зашифрован 7zAES с -mhe=on; пароль только в Windows Credential Manager; после каждого CLI-вызова удалена cli_login-роль.
- Наблюдения (не утечки, для hardening): table-grant anon SELECT на notifications, push_subscriptions, user_notification_settings (RLS возвращает [] — можно отозвать грант отдельной миграцией); public_profiles отдаёт приватные профили с флагом visibility (продуктовое решение/политика); notifications_enabled UI по умолчанию — проверять при включении рассылок.

Производительность:
- Build и production-сервер работают; Playwright/smoke без деградаций.
- Реальный Redis/Upstash и CDN-кэш на staging не проверялись: runtime-креды не настроены (провайдер кэша — file backend). Нагрузочные тесты (scripts/loadtest.mjs) и Cloudflare не выполнялись — остаются в backlog.
- Миграции добавляют индексы PK/частичные индексы (см. файлы миграций); время применения — секунды; rowcount-снимок staging: 423 693 / 3 216 / 176 строк (MATCH).

---

## H. Build and CI

- Локальный production build: успешен (Next.js, npm run build, exit 0); запуск next start на :3217, проверки E2E/smoke пройдены, сервер остановлен.
- CI-воркфлоу: 22 YAML-файла валидны; PR #86 перевёл workflow на Node 24; PR #91 исправил резолв SUPABASE URL через NEXT_PUBLIC_SUPABASE_URL в push/QA workflow.
- **CI verified для integration-ветки: нет** — ветка не запушена на GitHub до финального шага и PR интеграции не создан; отдельного прогона GitHub Actions для integration не было. Эквивалентные гейты выполнены локально (см. F). Это pending, не passed.
- GitHub metadata: PR #83–#96 — open, non-draft, head SHA совпадают с проинтегрированными; gh CLI отсутствует, использован публичный GitHub API (200). Merge/auto-merge/main не трогались.

---

## I. Integration branches

- Рабочий worktree: D:\ПРОЕКТ_AniNova\aninova-integration, ветка integration/aninova-full-stack-2026-12 (от main 0f9e99d / PR #78). Главный checkout D:\ПРОЕКТ_AniNova\anistream не изменялся.
- 14 merge-коммитов --no-ff (PR #83–#96), затем коммиты совместимости 8bfbc66, c1ed829, b5896f9, 6435237, фиксы миграций b9dc2e0, 2d2efd8; отчёт — отдельным коммитом.
- Удалённые операции (reset --hard, clean, stash, worktree prune, add -A, массовые удаления, force push, rebase) не применялись; коммиты — через git add -- <paths>.
- Архив и артефакты верификации: D:\AniNova-Backups\aninova-staging\ (бэкап, _integ-2026-12-27\tools\cred.ps1, apply\, post-audit\, live\, restore-work\). Untracked supabase/.temp/ в коммиты не включался.
- Push ветки: выполнен в конце (см. финальный отчёт); PR интеграции не создавался.

---

## J. Release readiness matrix

| Область | Local | CI | Staging | Blocker | Release-ready |
| --- | --- | --- | --- | --- | --- |
| Миграции A→B→C (20261227*) | PASS (PGlite-тесты, 5+43) | не запускался (pending) | PASS: ledger 53, exit 0 | нет | Да (после merge PR) |
| RLS и права (22 таблицы, views, RPC) | PASS (unit/PGlite) | не запускался (pending) | PASS: post-audit + live 78/78 | нет | Да |
| Comics reader rev2 (hosted/novels) | PASS (audit, unit, Playwright 13) | не запускался (pending) | PASS (4 view 200, base закрыты) | нет | Да |
| User platform: library/progress/lists | PASS (unit/API 149+) | не запускался (pending) | PASS (live: CRUD, privacy, upsert_progress) | нет | Да |
| Social: follow/reviews/feed/clubs/reports | PASS (unit/API) | не запускался (pending) | PASS (live: follow/block/club/reports, триггеры) | нет | Да |
| Notifications center + preferences | PASS (unit/jobs) | не запускался (pending) | PASS (live: видимость, prefs, dedupe ingest) | нет | Да |
| Push/email доставка | PASS (unit, dry) | не запускался | не проверялось live (каналы отключены, VAPID/SMTP не заданы) | внешние креды | Нет — после настройки VAPID/SMTP |
| Automation / cron | PASS (unit/jobs 50) | не запускался (pending) | PASS (RPC lock/claim; status 503 fail-closed локально) | CRON_SECRET/расписание | Нет — до деплоя cron |
| Search v2 + Redis cache | PASS (unit, build) | не запускался (pending) | не проверялось (нет Upstash креды на staging) | runtime-креды Redis | Нет — после настройки Redis |
| Player/catalog/responsive | PASS (Playwright 34/34, smoke) | не запускался (pending) | n/a (UI) | нет | Да |
| Rate limit / security | PASS (unit) | не запускался (pending) | PASS (live отказы anon/auth) | нет | Да |
| Backup/restore | PASS (restore verification) | — | PASS (PASS-документ) | нет | Да |
| Build / типы / lint / unit | PASS | не запускался для integration (pending) | — | нет | Да (CI-прогон после push PR) |
| GitHub PR #83–#96 и интеграция | 14 merge-коммитов, PR open | — | — | нужно review + merge PR интеграции | Нет — действие владельца |
| Production deploy | не выполнялся | — | — | запрещён без разрешения владельца | Нет — действие владельца |

---

## K. Owner actions (только реальные действия владельца)

1. Ревью и merge PR интеграции integration/aninova-full-stack-2026-12 → main (я не мержил PR и не трогал main); после push дождаться прогона GitHub Actions по PR — это закрывает колонку CI.
2. Хранить пароль бэкапа: Windows Credential Manager → target AniNovaStagingBackup:2026-12-27T2100Z (не удалять до снятия бэкапа с хранения).
3. Production deploy выполнять только после merge и отдельного решения; staging-проект lbuqkcwlvqfyfzwgokdu — единственный, где применялись миграции.
4. Задать на staging/prod: CRON_SECRET + расписание cron (endpoints automation/release), VAPID-ключи (web-push), SMTP/email-провайдер, Turnstile site/secret, NEXT_PUBLIC_SITE_URL, GitHub Secrets (SUPABASE_* для push/QA workflow), Redis/Upstash (UPSTASH_REDIS_REST_URL/TOKEN + префикс окружения), Cloudflare-настройки.
5. Включить email/push уведомления после настройки внешних провайдеров и проверить реальную доставку (сейчас только in_app + RPC-примитивы проверены).
6. Продуктово подтвердить или изменить политику public_profiles (приватный профиль отдаётся как privacy-safe проекция с visibility-флагом) и при желании отозвать anon table-grants на notifications/push_subscriptions/user_notification_settings отдельной hardening-миграцией.
7. Синхронизировать 12 ledger-only миграций staging (список в D.2): добавить их в repo как baseline-файлы либо оформить documented baseline, чтобы убрать расхождение repo ↔ staging ledger (db push требует наличия локальных файлов для всех ledger-версий).
8. Учесть временные артефакты вне repo: D:\AniNova-Backups\aninova-staging\_integ-2026-12-27\ (логи, isolated-push, live-скрипт) — хранить/удалять по вашей политике; в git не включены.

---

## L. Remaining backlog

- Реальный CI-прогон GitHub Actions для integration-ветки/PR (после push) — сейчас pending.
- Live-проверка staging с Redis/Upstash, Cloudflare/CDN, cron-раннером, реальной email/push доставкой и VAPID.
- Нагрузочное тестирование (scripts/loadtest.mjs) и замеры производительности кэша поиска/каталога на Redis.
- Синхронизация 12 ledger-only миграций (repo ↔ staging ledger) и, при желании, очистка rename-долга старых ledger-версий (в этой итерации renames не выполнялись).
- Hardening: отзыв anon table-grants (notifications, push_subscriptions, user_notification_settings); ревизия политики public_profiles; аудит 21 ESLint warning (14 comics-тестов, 4 no-explicit-any в user-platform-c-legacy-migration.test.ts, 1 HostedImagesReader.tsx, 2 baseline opengraph-image).
- 6 pending RLS-тестов (tests/rls-contracts.test.ts) требуют локального стека Supabase; известный флейк tests/cache-concurrency.test.ts.
- Актуализировать устаревшие эталоны restore-validation.sql (13, 53, 54, 60, 64, 65) под текущий staging.
- Dependabot: на default-ветке репозитория есть 1 moderate advisory (github.com/Artem6353/anistream/security/dependabot/24) — разобрать до/после merge интеграции.
- После merge: production deploy по регламенту владельца, smoke на production, мониторинг ошибок/уведомлений, план отката (бэкап + reverse-миграции не создавались).

---

Приложение: артефакты верификации — D:\AniNova-Backups\aninova-staging\_integ-2026-12-27\ (apply\, post-audit\, live\, restore-work\), логи гейтов — C:\Users\artem\AppData\Local\Temp\opencode\int-*.txt/json. Секреты (CLI-токен, anon/service_role ключи, пароль архива) в отчёт и файлы не записывались.

---

## Обновление 2026-12-31 (W0 интеграция, W1/W2, W4)

Integration: `integration/aninova-full-stack-2026-12` @ `e0b9f4b221e5e73e7f44c494a0fad01b5bb1c8a1` (pushed, clean). `main` не изменялся.

### CI на точном final SHA e0b9f4b (2026-12-31)
- CI (build) — run 52884706832: **success** (job 163721811986).
- E2E (Playwright) — run 52884706801: **success** (job 163721812127).
- RLS contracts — run 52884706802: **success**: comics-views-audit 163721811556 (5 files / 97 tests passed), comics-pipeline-pglite 163721811893 (14 files / 392 tests passed), comics-e2e 163721811931 (success), local-contracts 163721811956 (install CLI 3.6.0, tests/rls-contracts.test.ts 6/6 passed, comics-pipeline local-supabase 7/7 passed, supabase stop OK), prod-oracle skipped by design.

### Что вошло в integration (SHA chain)
- 5362c63 — W2.C: восстановлены 12 ledger-only миграций из истории (12/12 FULL MATCH).
- 136680d — merge PR #98 (Comics Pipeline M1; W1 guard 11ffc5c).
- 989291d — merge PR #97 (Vercel ISR/resource optimization).
- 91c61a7 — перенос уникальных Discovery-изменений из PR #82/#79.
- 5746184 — W4: RPC Architecture B (12 RPC + 2 helper; works_resolve/works_merge), dedup decisions, AniList phase; +4374/−459.
- eb8170d — исправлен устаревший тест tests/rls-contracts.test.ts (profile_history: anon DENIED по 20261209 revoke; ранее ожидалось 200).
- 5e621ae — forward-sync миграция 20261231010000_discovery_rpc_architecture_b_w4_sync.sql (новый номер, т.к. на staging 20261230010000 записана старая редакция).
- e109e53 — docs/comics/PIPELINE_M1_OPS.md: фактические staging-факты и owner actions (раздел 8).
- e0b9f4b — CI: supabase/setup-cli закреплён на 3.6.0 (version: latest падал на GitHub API rate limit).

### Локальные проверки на e0b9f4b / 5e621ae
- PGlite W4 набор (5 файлов: discovery-rpc-sql/rpc/dedup/radar/migration-order) — 208 passed / 0 failed / 0 skipped.
- npm run typecheck — 0; npm run lint — 0 errors; npm run build — 0; npm run comics:views:audit — OK.
- tests/episode-automation-workflows.test.ts + tests/comics-public-view-migration-guard.test.ts — 22 passed.
- Full vitest до финальных правок: 103 files / 1491 passed / 3 flaky timeout (episode-released, seo-jsonld), изолированный перезапуск 17/17 passed.

### Staging (read-only, 2026-12-31T02:01–02:16Z; ref lbuqkcwlvqfyfzwgokdu)
- Ledger 45 (в backup 2026-12-30T0646Z было 53 — расхождение не объяснено; 4 discovery-миграции появились 2026-12-30T23:24–23:48Z без логов/свежего backup).
- 20261230010000 записана в старой редакции (48 stmts, без works_resolve/works_merge) — требуется применение forward-sync 20261231010000 после fresh backup/PITR.
- Comics M1 фактически применена: 6 таблиц public.comic_pipeline_* (RLS, 0 строк), 16 public RPC (authenticated), comics_internal (20 функций, USAGE только у service_role), bucket comic-pages private (20 MiB, mime-фильтр, 0 объектов), policy comic_pages_insert_operator. comics_internal НЕ экспонирована (406 PGRST106) — owner action §2.2.
- Synthetic users @example.test: 0; actors: 0. W3 live lifecycle НЕ выполнялся.
- cli_login_postgres удалён; cli_login_roles=0 подтверждено.

### Открытые owner actions
1. Fresh backup staging + restore rehearsal или подтверждённый PITR (§2.1) — до любых staging-write (W3.B, W4.H apply 20261231010000).
2. comics_internal в Exposed schemas (или одобренная альтернатива) — W3.
3. Подтвердить bucket comic-pages (уже private) и создать 3 synthetic Auth users (@example.test) с ролями operator/rights_reviewer/publisher — W3.
4. Ручной Approve and run PR #76; решение по PR #99; merge integration PR в main и production deploy — только владелец.
5. Объяснить происхождение staging-изменений 2026-12-30T23:24–23:48Z и расхождение ledger 53→45.

Полные evidence: `_local-work/w4-evidence.md`, `_local-work/w3-evidence.md`, `_local-work/PR_INVENTORY.md`, `_local-work/*.log`.
