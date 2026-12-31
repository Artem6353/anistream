# Comics Content Pipeline M1 — ops-заметка (preflight, exposed schemas, rollback, CI, отклонения)

Документ относится к спецификации `docs/superpowers/specs/2026-12-30-comics-content-pipeline-design.md`
(ветка `design/comics-content-pipeline-2026-12`) и миграциям:

- `supabase/migrations/20261230000001_comics_rights_pipeline_fields.sql`
- `supabase/migrations/20261230000002_comics_content_pipeline.sql`

Статус (обновлено 2026-12-31 по read-only preflight staging): миграции `20261230000001` и
`20261230000002` записаны в ledger staging `lbuqkcwlvqfyfzwgokdu` и фактически применены
(таблицы `public.comic_pipeline_*` с RLS, 16 пользовательских RPC в `public`, закрытая схема
`comics_internal`, bucket `comic-pages` private). Live lifecycle НЕ пройден: на staging нет
synthetic-пользователей, `comics_internal` не экспонирована в PostgREST, свежий backup/PITR
не подтверждён. Детали и owner actions — раздел 8. Production не затрагивается.

## 1. Preflight (read-only, выполнять до применения)

> Чек-лист ниже описывает состояние ДО применения M1 (историческая справка).
> Фактическое post-apply состояние staging на 2026-12-31 — в разделе 8.

Готовые средства:

- `scripts/comics/preflight.sql` — только SELECT по системному каталогу и данным;
- `node scripts/comics/preflight.mjs` — запускает его через `psql` (строка подключения из
  `PREFLIGHT_DB_URL`, не печатается; код 0 — чисто, 2 — есть FAIL/WARN, 1 — ошибка psql).
  SQL также можно вставить в Supabase SQL Editor (staging, роль postgres; строки `\echo` —
  мета-команды psql, в SQL Editor их нужно пропустить/удалить).

Проверки:

1. История миграций: `select version from supabase_migrations.schema_migrations order by version desc limit 8;`
   Ожидаемая последняя применённая версия staging на 2026-12-30 — `20261227030000`; миграций
   `20261230000001`/`20261230000002` в истории быть не должно.
2. Конфликты имён: схема `comics_internal`; таблицы `comic_pipeline_actors`, `comic_pipeline_imports`,
   `comic_pipeline_import_items`, `comic_pipeline_requests`, `comic_pipeline_events`,
   `comic_pipeline_verification_requests`; колонки migration 1 в `comic_rights` (`rights_holder`,
   `legal_basis`, `territories`, `chapters_all`, `allowed_chapter_keys`, `language`, `import_id`) и
   `content_sha256`/`char_count` в `comic_chapter_texts`; функции `comic_*` pipeline.
   Миграция 2 сама падает на pre-flight, если `comics_internal` уже содержит объекты или нет
   `comic_rights.import_id`.
3. 13 публичных view: отсутствие `security_invoker=on` в `reloptions`, `GRANT SELECT` для
   `anon`/`authenticated`; маркеры комментариев: 9 «pinned» view содержат «Repaired by 20261225000000»,
   4 hosted-view — «Accepted exception»; после миграции все 13 получают «pipeline gates by 20261230000002».
4. Legacy-влияние: сколько `comic_rights` со статусом `approved` не имеют `valid_until` /
   `territories` (RU|WORLDWIDE) / `chapters_all` — канонический предикат (approved + evidence_ref +
   reviewed_by/at + valid_from/valid_until + territories RU|WORLDWIDE) скрывает такие права из
   публичных view. Старые тестовые фикстуры дополняются `valid_until`, `territories`, `chapters_all`.
5. Exposed schemas PostgREST: `comics_internal` не должна быть экспонирована до осознанного решения
   (раздел 2).
6. Storage bucket `comic-pages` (раздел 2а).
7. Объёмы таблиц, размер БД, наличие свежего platform backup/PITR (раздел 4).

## 2. Схема `comics_internal` и PostgREST

`app/api/comics/pipeline/verify-content/route.ts` и `app/api/cron/comics-expiry/route.ts` вызывают
RPC через `supabase.schema('comics_internal').rpc(...)`. PostgREST по умолчанию экспонирует только
`public` — без экспонирования `comics_internal` ответы будут `PGRST106` / `42501`.

Факт на 2026-12-31: staging НЕ экспонирует `comics_internal` (REST `Accept-Profile: comics_internal`
→ HTTP 406 `PGRST106`, exposed только `public, graphql_public`). Owner confirmation требуется (раздел 8).

Миграция 2 НЕ меняет список exposed-схем (это настройка проекта, не SQL-миграция):

- **Local / CI**: в репозитории лежит `supabase/config.jsonc` (CLI 3.6): `api.schemas` =
  `["public", "graphql_public", "comics_internal"]`, `db.seed.enabled = false`, `auth.email.enable_confirmations = false`,
  `storage.buckets["comic-pages"]` (public=false, 20MiB, image/webp|avif|jpeg|png). Именно его читает
  `supabase start` в CI job `local-contracts`.
- **Staging (hosted)**: Dashboard → Project Settings → API → Exposed schemas — добавить
  `comics_internal` (или `alter role authenticator set pgrst.db_schemas = ...` + `NOTIFY pgrst, 'reload config'`).
  Безопасность: миграция 2 делает `revoke all on schema comics_internal from public, anon, authenticated;
grant usage on schema comics_internal to service_role;` — даже при экспонировании схемы
  `anon`/`authenticated` получат `42501`, а `service_role` — доступ только к 4 внутренним RPC
  (`comic_verifier_fetch`, `comic_confirm_content`, `comic_reject_content_verification`,
  `comic_sync_expiry`) и helper-функциям. Перед включением всё равно перепроверить гранты в preflight.
- **Production**: не включать до отдельного решения владельца.

### 2а. Storage bucket `comic-pages` (spec 7.2)

Bucket «уже создан» по спецификации и миграцией не создаётся. Для local/CI он объявлен в
`supabase/config.jsonc` → `storage.buckets`. На hosted staging создать до первого `comic_publish`:
`public=false`, `file_size_limit=20971520`, `allowed_mime_types=[image/webp, image/avif, image/jpeg, image/png]`.
Политика `comic_pages_insert_operator` (INSERT для `authenticated` через
`public.comic_storage_page_upload_allowed(bucket_id, name)`) создаётся миграцией 2; SELECT/UPDATE/DELETE
для клиентов не выдаются (CLI не перезаписывает, service_role читает в обход RLS).

## 3. Отклонение от спецификации: `Content-Length` в `/api/comics/pages/[page]`

Спецификация 5.5 п.6 требует отдавать `Content-Length`, равный `byte_size` из БД. Маршрут выставляет
заголовок в объекте `NextResponse` (unit-тест `tests/comics-pipeline/comics-api-routes.test.ts`
это проверяет). Однако Next.js 16 в `node_modules/next/dist/server/send-response.js` содержит
`FORBIDDEN_HEADERS = ['content-length', 'content-encoding', 'transfer-encoding']` и принудительно
вырезает эти заголовки из ответов route-обработчиков при реальном HTTP-ответе (тело уходит chunked).
Это платформенное ограничение, а не баг маршрута:

- тело стримится корректно, `Content-Type`, `Cache-Control: private, no-store, max-age=0`,
  `X-Content-Type-Options: nosniff`, `Content-Disposition: inline` доходят;
- `Location` отсутствует, `storage_path`/signed URL не раскрываются;
- e2e (`tests/e2e/comics-reader.spec.ts`) проверяет: если `content-length` присутствует — он равен
  `byte_size`; тело побайтно совпадает с объектом Storage.

Если позже потребуется строгое соответствие 5.5 п.6 — это отдельное решение (например, проксирование
через Node-слой вне Next route handler) и изменение спецификации.

## 4. Backup / restore / rollback (staging)

До любых staging-записей:

1. Убедиться в наличии platform backup/PITR (Dashboard → Database → Backups).
2. Сделать полный экспорт staging, зашифровать, посчитать SHA-256, проверить содержимое,
   протестировать restore на локальном изолированном PostgreSQL/Supabase; хранить вне Git.
3. Не запускать `supabase db push` вслепую; не удалять ledger entries; 12 ledger-only миграций staging
   и discovery-миграцию `20261221030941` не восстанавливать и не трогать; применять миграции 1–2
   упорядоченно после последней применённой `20261227030000` (forward-стратегия).
4. После CLI write-операций — очистить `cli_login_postgres` официальным cleanup endpoint.
5. Тестовые данные — синтетические, удалять точечно.

Rollback-скрипты (guarded, одна транзакция, проверены в PGlite на пустых pipeline-таблицах):

- `supabase/rollback/20261230000002_comics_content_pipeline_rollback.sql` — удаляет RPC, триггерные
  функции, policy, 6 pipeline-таблиц, схему `comics_internal`, колонки `content_sha256`/`char_count`.
  Отказывается работать, если в pipeline-таблицах есть строки, есть права с `import_id` или
  зарегистрированный текст, **или если публичные view ещё ссылаются на pipeline-таблицы**.
- `supabase/rollback/20261230000001_comics_rights_pipeline_fields_rollback.sql` — удаляет индексы,
  колонки и CHECK-ограничения migration 1, восстанавливает исходные `comic_rights_permission_check`
  / `comic_rights_scope_check` из `20261123000001_comics_foundation.sql`. Требует, чтобы rollback 2
  уже был выполнен и ни одно публичное view не ссылалось на колонки migration 1.

**View-слой (секция 25 миграции 2) скриптами не откатывается** — он forward-only. Чтобы откатить и
его, нужно сначала восстановить определения 13 view из проверенного дампа (или выполнить полный
restore из дампа). После появления реальных данных пайплайна rollback-скрипты не запускать —
только исправляющая forward-миграция.

## 5. Что проверять после применения (live validation)

- `select version from supabase_migrations.schema_migrations order by version desc limit 3;`
- `node scripts/comics/preflight.mjs`: 0 FAIL, 13 view с маркером `pipeline gates by 20261230000002`,
  `security_invoker` отсутствует, bucket `comic-pages` присутствует.
- RPC: `comic_pipeline_whoami` под реальным пользователем с ролью и без; `anon` → `42501`.
- `comics_internal.*` через PostgREST с service-ключом (после экспонирования схемы) и отказ
  (`42501`) для anon/authenticated.
- `/api/comics` (available), `/api/health`; страницы `/comics*` — `force-dynamic`, заголовок
  `Cache-Control: private, no-store` (данные читаются с `cache: 'no-store'` — отзыв права виден сразу).
- Точечное удаление синтетических строк после проверки (pipeline-таблицы, `comic_rights` с
  `import_id`, события/идемпотентность; при необходимости `comic_works`/`comic_chapters`/`comic_reading_sources`).

## 6. Реализация: заметки для эксплуатации

- **Админка** `/admin/comics` (spec 8): cookie-сессия Supabase Auth → `loadComicsAdmin`; нет сессии →
  редирект на `/admin/login?next=/admin/comics...`; нет ролей → `forbidden()` (403). Мутации:
  `POST /api/admin/comics/[action]` — проверка Origin (`checkMutationOrigin`), form/JSON, RPC с JWT
  пользователя. Успешный form-POST → `303 /admin/comics/...?flash=ok&action=<action>`, абсолютный
  Location строится от `requestBaseUrl(request)` (X-Forwarded-Host → Host, proto из X-Forwarded-Proto),
  чтобы за обратным прокси и на `127.0.0.1` редирект совпадал с origin и не блокировался CSP
  `form-action 'self'`. `reject-import` доступен ревьюеру всё время, пока импорт `staged`/`submitted`
  (spec 4.3.6), в том числе после одобрения прав.
- **CSP** (`next.config.ts`): `upgrade-insecure-requests` добавляется всегда, кроме сборки с
  `COMICS_E2E_LOCAL_HTTP=1` (локальные Playwright-тесты по http на 127.0.0.1). Проверка:
  `tests/e2e/comics-mock.ts` читает `.next/routes-manifest.json` и требует пересборку, если флаг не
  совпал со сборкой.
- **Кеш**: `lib/comics/data.ts` — `cache: 'no-store'` для чтения Comics, `COMICS_CACHE_CONTROL =
'private, no-store'` для ответов `/api/comics/*`; `/comics*` — `force-dynamic`.
- **Кеширующие слои перед приложением** (CDN/Cloudflare): `/api/comics/*`, `/api/admin/*`,
  `/admin/*`, персональные разделы и `/comics*` не кешировать.

## 7. CI-гейты (`.github/workflows/rls.yml`)

Триггеры: `pull_request` в `integration/aninova-full-stack-2026-12`/`main`, `push` в
`integration/aninova-full-stack-2026-12`, `schedule` (пн 04:00 UTC), `workflow_dispatch`.

- `prod-oracle` — только `schedule`/`workflow_dispatch` (read-only оракулы против prod; в PR не ходит).
- `comics-views-audit` — `npm run comics:views:audit` + 5 guard-тестов public-вью (PGlite).
- `comics-pipeline-pglite` — `tests/comics-pipeline` + `tests/comics-data.test.ts`,
  `tests/comics-reader-rev2.test.ts`, `tests/comics-api-routes.test.ts`.
- `local-contracts` — **обязательный** (`continue-on-error` снят): `ubuntu-latest` + Docker;
  `supabase start` из `supabase/config.jsonc`; `tests/rls-contracts.test.ts` и
  `tests/integration/comics-pipeline/local-supabase.test.ts` (конкурентные сценарии spec 10.2 через
  PostgREST/GoTrue/Storage с реальными JWT; роли сидируются через `psql` в `comic_pipeline_actors`,
  `SUPA_TEST_DB_URL` берётся из `DB_URL` в `supabase status --output env`); `supabase stop --no-backup`
  всегда.
- `comics-e2e` — сборка с `COMICS_E2E_LOCAL_HTTP=1`, chromium, `npx playwright test -c playwright.comics.config.ts`;
  артефакты `test-results/`/`playwright-report/` (в Git не коммитятся).

Локально без Docker: PGlite-набор, unit-тесты, typecheck/lint, Playwright с моками и сборка проходят;
Local Supabase Integration запускается только в CI (или локально при установленном Docker Desktop:
`supabase start` + `SUPA_TEST_*` из `supabase status --output env`).

## 8. Фактическое состояние staging (read-only preflight 2026-12-31) и owner actions

Источник: Management API `POST /v1/projects/lbuqkcwlvqfyfzwgokdu/database/query` (SELECT-only) и
REST probe с `Accept-Profile: comics_internal`; логи `_local-work/w3-staging-state*.log`.

### 8.1. Что уже есть на staging

- Ledger: 45 записей; последние: `20261230010000`, `20261230000002`, `20261230000001`,
  `20261230000000`, `20261227030000`. M1 записаны: `20261230000001` (26 statements, md5
  `9621699278ee810d0335c01c0427ed36`), `20261230000002` (185 statements, stmt_len 229586, md5
  `3b3192051e39c8081d18d5d81a1887a7`). Повторно применять M1 нельзя.
- Таблицы pipeline — в схеме `public` (НЕ в `comics_internal`): `comic_pipeline_actors`,
  `comic_pipeline_imports`, `comic_pipeline_import_items`, `comic_pipeline_requests`,
  `comic_pipeline_events`, `comic_pipeline_verification_requests`; RLS включён у всех шести
  (`relrowsecurity=true`), строк 0 во всех. (Ранняя заметка «таблиц нет» была ошибкой probe:
  запрос шёл в `comics_internal` — там их и не должно быть по спецификации.)
- Пользовательские RPC — в `public` (16 шт.): `comic_pipeline_whoami`, `comic_import_view`,
  `comic_pipeline_queue`, `comic_pipeline_audit`, `comic_stage_import`, `comic_submit_import`,
  `comic_review_metadata`, `comic_review_rights`, `comic_review_source_terms`, `comic_reject_import`,
  `comic_request_page_verification`, `comic_register_text`, `comic_publish`, `comic_revoke_right`,
  `comic_withdraw_publication`, `comic_storage_page_upload_allowed`; ACL = `postgres` +
  `authenticated` (EXECUTE только у authenticated).
- Закрытая схема `comics_internal`: 20 функций; `nspacl = {postgres=UC/postgres, service_role=U/postgres}`;
  EXECUTE у `service_role` только для `comic_verifier_fetch`, `comic_confirm_content`,
  `comic_reject_content_verification`, `comic_sync_expiry` (как в спеке 4.1). У helper-функций
  `format_mime`, `try_date`, `validate_manifest` EXECUTE остался у PUBLIC по умолчанию, но без
  USAGE на схему вызвать их нельзя (наблюдение, не блокер).
- Storage: bucket `comic-pages` существует: `public=false`, `file_size_limit=20971520`,
  `allowed_mime_types={image/webp,image/avif,image/jpeg,image/png}`, создан 2026-12-27T21:24:25Z,
  объектов 0; policy `comic_pages_insert_operator` (INSERT, `authenticated`) есть.
- Synthetic Auth users на `@example.test`: 0. Акторов в `comic_pipeline_actors`: 0.
- `comics_internal` НЕ экспонирована: REST `Accept-Profile: comics_internal` → HTTP 406 `PGRST106`
  («Only the following schemas are exposed: public, graphql_public»). Пользовательские RPC — в
  `public`, но `app/api/comics/pipeline/verify-content/route.ts` и
  `app/api/cron/comics-expiry/route.ts` вызывают `supabase.schema('comics_internal').rpc(...)` —
  без экспонирования они получат `PGRST106`.
- Расхождение ledger: в backup `2026-12-30T0646Z` было 53 записи, сейчас 45; 4 discovery-миграции
  (включая `20261230010000` в старой редакции, без `works_resolve`/`works_merge`) появились
  2026-12-30T23:24–23:48Z без логов/backup. Требует объяснения владельцем (см.
  `_local-work/w4-evidence.md`).

### 8.2. Owner actions перед live lifecycle (W3.B–D)

1. Подтвердить backup/PITR: свежий backup staging (после 2026-12-30T23:48Z) с restore rehearsal или
   подтверждённый PITR (§2.1). Без этого staging-write не выполняется.
2. Подтвердить/добавить `comics_internal` в Exposed schemas (Dashboard → Project Settings → API →
   Exposed schemas) — либо письменно одобрить альтернативу (перенос service-only вызовов в `public`
   RPC с EXECUTE только для `service_role`; это код-изменение, не staging-настройка). USAGE на схему
   есть только у `service_role`; `anon`/`authenticated` получат `42501`.
3. Подтвердить bucket `comic-pages` (уже private, 20 MiB, mime-фильтр) — не пересоздавать.
4. Создать 3 synthetic Auth users на `@example.test` (разные user_id) через разрешённый
   dashboard/admin flow (email rate limit не обходить) и выдать роли INSERT в `comic_pipeline_actors`:
   `operator@example.test` → `operator`, `reviewer@example.test` → `rights_reviewer`,
   `publisher@example.test` → `publisher` (SQL выполняет владелец от `postgres`; точные user_id
   подставляются из `auth.users`).
5. Только после п.1–4: lifecycle import → submit → rights review → publish → reader → revoke →
   access denied → audit → cleanup по плану W3.C (TEST_ONLY manifest; точечное удаление только
   созданных строк/файлов; после CLI-write — `cli_login_roles=0`).
