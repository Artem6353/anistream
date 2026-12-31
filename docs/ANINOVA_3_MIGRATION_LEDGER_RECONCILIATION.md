# AniNova 3.0 — Migration ledger reconciliation report (staging)

Дата: 2026-12-31. Staging ref: `lbuqkcwlvqfyfzwgokdu` (aninova-staging only; production не читался).
Branch: `integration/aninova-full-stack-2026-12`.

## 1. Staging ledger (read-only, 2026-12-31T02:01–02:13Z)

- Записей: **45**. Последние 5: `20261230010000` (discovery_rpc_architecture_b), `20261230000002` (comics_content_pipeline), `20261230000001` (comics_rights_pipeline_fields), `20261230000000` (discovery_baseline), `20261227030000` (notifications_automation).
- `20261230000001`: 26 statements, md5 `9621699278ee810d0335c01c0427ed36`.
- `20261230000002`: 185 statements, stmt_len 229586, md5 `3b3192051e39c8081d18d5d81a1887a7`. Фактически применена: 6 таблиц `public.comic_pipeline_*` (RLS, 0 rows), 16 public RPC (authenticated), `comics_internal` (20 функций), bucket `comic-pages` private.
- `20261230000000`: 36 statements, md5 `eeb16f6cc5548346b074556d25b7f1ad`.
- `20261230010000`: 48 statements, md5 `d143d13d74d17401cbf712eb69681877`, has_resolve=false, has_merge=false — это **старая редакция**; в репозитории та же версия содержит финальный body (12 RPC + 2 helper, включая `discovery_rpc_works_resolve`/`works_merge`), а для staging добавлена forward-sync миграция `20261231010000_discovery_rpc_architecture_b_w4_sync.sql` (новый version key; idempotent CREATE OR REPLACE + DROP FUNCTION IF EXISTS works_find(text[])).
- `20261231010000` на staging отсутствует (применяется только после fresh backup + restore rehearsal/PITR, §2.1).

## 2. Сверка с backup 2026-12-30T0646Z (53 записи)

- В backup было 53 записи, сейчас 45. Четыре discovery-миграции (20261230000000/…0001/…0002/…010000) появились 2026-12-30T23:24–23:48Z по факту staging-прогонов, для которых в `_local-work` и `aninova-staging` логов/backup не найдено. Расхождение 53 → 45 **не объяснено** и остаётся открытым риском (R-31).
- W2.C: 12 ledger-only миграций восстановлены байт-в-байт из `1b54e33`, 12/12 FULL MATCH; коммит `5362c63` в integration.

## 3. Fresh bootstrap (LOCAL_INTEGRATION, PGlite)

- PGlite-харнесс накатывает все `supabase/migrations/*.sql` лексикографически, включая `20261231010000`; W4-набор (5 файлов) — 208 passed / 0 failed / 0 skipped (LOCAL_INTEGRATION, не staging).
- CI (e0b9f4b): local-contracts (local Supabase): rls-contracts 6/6, comics local-supabase 7/7; pglite comics 392/392; views audit 97/97.

## 4. Открытые пункты

1. Fresh backup staging + restore rehearsal или подтверждённый PITR (§2.1).
2. Применить `20261231010000` на staging с rollback/forward-recovery планом; post-check `cli_login_roles=0`.
3. Объяснить расхождение ledger 53→45 и происхождение runs 2026-12-30T23:24–23:48Z.
4. Reconciliation старых AniList works (`anilist:<id>`, 100 шт.) — manual review, без авто-merge.

## Приложение: W2.C reconcile table (из _local-work/w2-reconcile-report.md)

# W2.C — Migration ledger reconciliation (staging ledger vs git history)

- Ledger source: staging backup 2026-12-30T0646Z work/history_data.sql (supabase_migrations.schema_migrations, 53 rows, column statements text[]).
- Candidate source: git commit 1b54e33 (2026-12-22, overlay; on feat/aninova-3-transfer-2026-12; NOT an ancestor of integration or main).
- Method: COPY unescape -> PostgreSQL text[] parse -> whitespace/case-normalized containment of each ledger statement in file text.

| version        | ledger name                             | git file                                                                         | file bytes | stmts | matched | verdict                  |
| -------------- | --------------------------------------- | -------------------------------------------------------------------------------- | ---------- | ----- | ------- | ------------------------ |
| 20261126       | comics_b3c1_integrity_hardening         | 1b54e33:supabase/migrations/20261126_comics_b3c1_integrity_hardening.sql         | 7090       | 33    | 33      | FULL MATCH (containment) |
| 20261205       | comics_b3g_metadata_discovery           | 1b54e33:supabase/migrations/20261205_comics_b3g_metadata_discovery.sql           | 1536       | 4     | 4       | FULL MATCH (containment) |
| 20261207       | comics_b3i_chapter_discovery            | 1b54e33:supabase/migrations/20261207_comics_b3i_chapter_discovery.sql            | 19710      | 55    | 55      | FULL MATCH (containment) |
| 20261208       | comics_b3k_automation_orchestrator      | 1b54e33:supabase/migrations/20261208_comics_b3k_automation_orchestrator.sql      | 5840       | 14    | 14      | FULL MATCH (containment) |
| 20261209       | aninova_b4_unified_auth_profile_library | 1b54e33:supabase/migrations/20261209_aninova_b4_unified_auth_profile_library.sql | 18262      | 87    | 87      | FULL MATCH (containment) |
| 20261210       | profile_lists_favorite_column           | 1b54e33:supabase/migrations/20261210_profile_lists_favorite_column.sql           | 588        | 1     | 1       | FULL MATCH (containment) |
| 20261212       | b54_native_push_devices                 | 1b54e33:supabase/migrations/20261212_push_devices.sql                            | 3085       | 16    | 16      | FULL MATCH (containment) |
| 20261213000001 | notification_preferences                | 1b54e33:supabase/migrations/20261213000001_notification_preferences.sql          | 2210       | 13    | 13      | FULL MATCH (containment) |
| 20261213000002 | push_deliveries                         | 1b54e33:supabase/migrations/20261213000002_push_deliveries.sql                   | 2631       | 7     | 7       | FULL MATCH (containment) |
| 20261213140127 | catalog_discovery_foundation            | 1b54e33:supabase/migrations/20261213140127_catalog_discovery_foundation.sql      | 12436      | 1     | 1       | FULL MATCH (exact)       |
| 20261213140204 | catalog_discovery_language_tracks       | 1b54e33:supabase/migrations/20261213140204_catalog_discovery_language_tracks.sql | 1451       | 1     | 1       | FULL MATCH (exact)       |
| 20261213200323 | provider_hydration_supabase_state       | 1b54e33:supabase/migrations/20261213200323_provider_hydration_supabase_state.sql | 3255       | 1     | 1       | FULL MATCH (exact)       |

## Cross-ref check for 20261126

- 1b54e33:supabase/migrations/20261126_comics_b3c1_integrity_hardening.sql bytes=7090 matched=33/33
- e1f7524:supabase/migrations/20261126_comics_b3c1_integrity_hardening.sql bytes=7090 matched=33/33
- 59232de:supabase/migrations/20261126_comics_b3c1_integrity_hardening.sql bytes=7090 matched=33/33

## Summary

- FULL MATCH: 12/12
