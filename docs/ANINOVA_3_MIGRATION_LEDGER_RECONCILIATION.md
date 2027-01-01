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

## 2. Реконструкция истории staging: backup 2026-12-30T0646Z (53) → staging 2026-12-31 (45)

Источник: read-only Management API SQL (SELECT-only) 2026-12-31, логи `_local-work/w2c-staging-ledger.log`, `w2d-staging-runs.log`, `w2e-staging-sources.log`, `w2f-staging-sources.log`, `w2b-staging-history.log`; backup — `D:\AniNova-Backups\aninova-staging\2026-12-30T0646Z\work\history_data.sql`. Никаких изменений на staging не вносилось.

### 2.1. Set-diff ledger (точное сравнение версий)

Арифметика: **53 − 12 + 4 = 45**.

Удалены (были в backup 0646Z, отсутствуют на staging сейчас) — ровно 12 версий, и это те же 12 ledger-only миграций, что восстановлены в репозитории W2.C (коммит `5362c63`, 12/12 FULL MATCH):

| #   | version        | name                                               |
| --- | -------------- | -------------------------------------------------- |
| 1   | 20261126       | comics_b3c1_integrity_hardening                    |
| 2   | 20261205       | comics_b3g_metadata_discovery                      |
| 3   | 20261207       | comics_b3i_chapter_discovery                       |
| 4   | 20261208       | comics_b3k_automation_orchestrator                 |
| 5   | 20261209       | aninova_b4_unified_auth_profile_library            |
| 6   | 20261210       | profile_lists_favorite_column                      |
| 7   | 20261212       | b54_native_push_devices                            |
| 8   | 20261213000001 | notification_preferences                           |
| 9   | 20261213000002 | push_deliveries                                    |
| 10  | 20261213140127 | catalog_discovery_foundation                       |
| 11  | 20261213140204 | catalog_discovery_language_tracks                  |
| 12  | 20261213200323 | provider_hydration (см. таблицу W2.C в приложении) |

Добавлены (отсутствовали в backup, есть на staging сейчас) — 4 версии, все с датой 2026-12-30:

| #   | version        | name                                                                                                            |
| --- | -------------- | --------------------------------------------------------------------------------------------------------------- |
| 1   | 20261230000000 | discovery_baseline                                                                                              |
| 2   | 20261230000001 | comics_rights_pipeline_fields                                                                                   |
| 3   | 20261230000002 | comics_content_pipeline                                                                                         |
| 4   | 20261230010000 | discovery_rpc_architecture_b (на staging — старая редакция 48 stmts, без `works_resolve`/`works_merge`; см. §1) |

Фактическое состояние БД это подтверждает: объекты из удалённых 12 версий (таблицы комиксов, профиль/библиотека, push/notifications, discovery-фундамент, hydration) и их данные на staging сохранились (read-only проверки в W4/W5: `discovery.*`, `profile_history`, `automation_*`, `provider_hydration_state/runs` читаются и наполнены). Т.е. удаление строк ledger не сопровождалось удалением объектов — согласуется с `migration repair` (снятие отметок без выполнения SQL), а не с drop.

### 2.2. Что происходило в окне 2026-12-30 20:13–23:48Z (discovery.runs, 9 запусков)

Все запуски `domain=all`, `source=wikidata` (кроме добавления anilist-источника в 23:24Z); `checkpoint.counts.source = wikidata`, `metadata_only=true`, `public_catalog_written=false`, `ru_availability_checked=false`, `rights_checked=false`. Логи этих запусков в `_local-work` и backup отсутствуют — известны только из `discovery.runs` (id, времена, счётчики, checkpoint).

| #   | id (8)   | started (UTC) | finished (UTC)  | status              | budget | used | seen | works_created | dup | error_summary                                           |
| --- | -------- | ------------- | --------------- | ------------------- | ------ | ---- | ---- | ------------- | --- | ------------------------------------------------------- |
| 1   | 9acb2506 | 20:13:13      | 20:13:36        | partial             | 9      | 9    | 0    | 0             | 0   | anime/comics/novels: Wikidata HTTP 500                  |
| 2   | 24c25a84 | 20:14:24      | 20:15:12        | partial             | 9      | 9    | 0    | 0             | 0   | anime/comics/novels: Wikidata HTTP 500                  |
| 3   | c4894e02 | 20:24:21      | 20:26:49        | partial             | 9      | 7    | 80   | 80            | 0   | comics: Wikidata HTTP 502; novels: Wikidata HTTP 502    |
| 4   | 579dbbe6 | 20:29:26      | 20:33:11        | partial             | 9      | 7    | 80   | 79            | 0   | comics: fetch failed; novels: fetch failed              |
| 5   | dc892d43 | 20:39:22      | 20:45:02        | partial             | 9      | 7    | 80   | 80            | 0   | comics: fetch failed; novels: fetch failed              |
| 6   | 2ff0e834 | 22:08:07      | 22:13:36        | partial             | 9      | 12   | 195  | 142           | 21  | Process killed by timeout (checkpoint phase=collecting) |
| 7   | 6eddf6f4 | 23:33:51      | — (не завершён) | **running (stale)** | 15     | 12   | 296  | 211           | 37  | — (checkpoint phase=collecting, target 300)             |
| 8   | 415ff1b0 | 23:38:58      | 23:43:55        | completed           | 9      | 12   | 303  | 140           | 123 | —                                                       |
| 9   | a3b4322c | 23:44:30      | 23:48:24        | completed           | 9      | 12   | 303  | 133           | 120 | —                                                       |

Факты для риска:

- **Превышение бюджета**: в runs 2ff0e834, 415ff1b0, a3b4322c `requests_used` = 12 при `request_budget` = 9 (и у 6eddf6f4 — 12 при 15). Т.е. в 3 завершённых/прерванных запусках фактических запросов больше бюджета на 3.
- **Stale running**: `6eddf6f4-b8a5-493c-80e8-2787e55889a1` начат 23:33:51Z и до 2026-12-31 не закрыт (finished_at = null), checkpoint застрял в фазе collecting (target 300, seen 296) — следующий запуск должен либо возобновиться с checkpoint, либо быть признан брошенным.
- Группы последнего completed-запуска (a3b4322c, checkpoint.counts.group_counts): anime 80, anilist:anime 50, anilist:manga 50, comics:comic 13, comics:manhwa 13, comics:webtoon 13, comics:manga:Q8274 13, comics:manhua:Q754669 13, comics:manhua:Q137637896 13, comics:manga:Q21198342 13, novels:web_novel 8, novels:light_novel 8, novels:novel:Q8261 8, novels:novel:Q1667921 8; invalid_candidates 25, works_updated_observations 25.
- Эти 9 runs — единственные в окне 20:13–23:48Z; до них последние runs: 6c0ec991 (2026-12-30 06:50Z, partial, blocked 14 — «no safe ingest or catalog promotion», comic-full-gate audit) и 44c1866b (2026-12-29 06:24Z), 06:50Z-запуск был штатным daily-аудитом.

### 2.3. Побочные эффекты в данных (связка runs → works/observations)

`discovery.works` по часам `created_at`: 2026-12-30T20:00Z — 239 (все wikidata), 22:00Z — 142 (wikidata), 23:00Z — 584 (484 wikidata + 100 anilist). Суммы совпадают с `works_created` по runs: 80 + 79 + 80 = 239 (20Z); 142 (22Z, run 2ff0e834); 484 wikidata = 211 + 140 + 133 (runs 6eddf6f4 + 415ff1b0 + a3b4322c) и 100 anilist.

`discovery.observations` по часам `observed_at`: 20:00Z — 239, 22:00Z — 164, 23:00Z — 562 (всё один source_key = wikidata; 100 anilist-works созданы без observations? — точнее: observations в 23Z все wikidata, 562 = 211 + 181?; расхождение 484→562 объясняется повторами/обновлениями наблюдений, см. `works_updated_observations=25` в checkpoint последнего runs).

`discovery.works` по префиксу `canonical_key` всего сейчас:

| prefix      | count | first created_at     | last created_at                                     |
| ----------- | ----- | -------------------- | --------------------------------------------------- |
| wikidata    | 865   | 2026-12-30 20:24:29Z | 2026-12-30 23:48:20Z                                |
| anime       | 308   | 2026-12-14 05:36:18Z | 2026-12-26 06:40:04Z                                |
| anilist     | 100   | 2026-12-30 23:24:55Z | 2026-12-30 23:25:00Z (старый формат `anilist:<id>`) |
| manga       | 95    | 2026-12-14 05:36:18Z | 2026-12-16 06:19:32Z                                |
| webtoon     | 87    | 2026-12-14 05:36:18Z | 2026-12-16 06:19:47Z                                |
| manhwa      | 61    | 2026-12-14 05:36:18Z | 2026-12-15 21:36:22Z                                |
| comic       | 48    | 2026-12-15 20:39:39Z | 2026-12-25 06:34:03Z                                |
| manhua      | 23    | 2026-12-15 20:54:50Z | 2026-12-15 21:36:22Z                                |
| light_novel | 5     | 2026-12-15 21:36:22Z | 2026-12-15 21:36:22Z                                |
| novel       | 3     | 2026-12-15 21:00:05Z | 2026-12-15 21:00:05Z                                |
| live_action | 1     | 2026-12-15 06:11:07Z | 2026-12-15 06:11:07Z                                |
| light-novel | 1     | 2026-12-14 05:36:18Z | 2026-12-14 05:36:18Z                                |

`discovery.sources` (38 строк): `wikidata` — `approved` с 2026-12-14 17:45:07Z; `anilist` — создан и `approved` 2026-12-30 23:24:44Z (за 11 секунд до первых anilist-works 23:24:55Z); `toei_animation` — `rejected` 2026-12-26 06:40:04Z (совпадает с ошибкой run fee9c1ed); остальные 35 — `pending_review`. Т.е. в 23:24:44Z кто-то добавил и одобрил источник anilist, после чего discovery создал 100 anilist-works (23:24:55–23:25:00Z) — по времени совпадает с 6eddf6f4 (старт 23:33:51Z) и последующими runs 23:38–23:48Z.

### 2.4. Наиболее вероятный механизм и границы знания

Хронология (только по метаданным БД, прямых логов нет):

1. 20:13–20:45Z — 5 запусков discovery (Wikidata 500/502/fetch failed, budgets 7–9, 239 works);
2. 22:08Z — запуск 2ff0e834, убит по таймауту (142 works);
3. 23:24:44Z — добавлен и одобрен source `anilist`; 23:24:55–23:25:00Z — 100 anilist-works;
4. 23:33:51Z — 6eddf6f4 (running, target 300, дошёл до 296);
5. 23:38:58Z и 23:44:30Z — два completed-запуска (по 303 seen, 140/133 works);
6. ledger: 4 discovery/comics-версии появились (20261230000000/0001/0002/00010000), 12 старых версий исчезли.

Согласованная гипотеза (не доказательство без логов): в окне 2026-12-30 20:00–23:48Z выполнялись (а) `supabase migration repair --status reverted` (или аналогичное снятие отметок) по 12 версиям, чьи объекты уже существовали в БД (поэтому данные целы), и (б) `supabase db push` (или ручное применение через CLI), зарегистрировавшее 4 новые версии 20261230000000/0001/0002/010000; одновременно кто-то запускал discovery-скрипты против staging (9 runs, 865 wikidata + 100 anilist works) и 23:24:44Z добавил source anilist в `approved`. Кто и с какого окружения — из БД не восстановимо (нет audit/логов сессий; в `docs/ANINOVA_3_PR_INVENTORY.md` и `_local-work` операций за это окно нет).

Ограничения знания: `supabase_migrations.schema_migrations` не хранит created_at/applied_by в этой БД (колонки: version, statements, name, created_by, idempotency_key, rollback) — по `created_by` можно проверить автора записей, см. ниже; в `discovery.runs` нет `applied_by`/`user` и нет `source_key`; логов CLI/PowerShell за 30.12 20:00–23:48Z в `_local-work` нет.

Проверка `created_by` (2026-12-31, read-only, лог `_local-work/w2g-createdby.log`): колонка пуста (NULL) во всех 45 записях — автор/инструмент применения по БД не определяется.

**Вывод для R-31:** расхождение ledger 53→45 математически объясняется как 12 снятых + 4 добавленных; объекты БД и данные целы; но _кто/чем/по какому согласованию_ сделал изменения 30.12 20:00–23:48Z — по-прежнему не установлено и требует подтверждения владельца. До fresh backup + restore rehearsal/PITR staging-write запрещён.

## 3. Fresh bootstrap (LOCAL_INTEGRATION, PGlite)

- PGlite-харнесс накатывает все `supabase/migrations/*.sql` лексикографически, включая `20261231010000`; W4-набор (5 файлов) — 208 passed / 0 failed / 0 skipped (LOCAL_INTEGRATION, не staging).
- CI (e0b9f4b): local-contracts (local Supabase): rls-contracts 6/6, comics local-supabase 7/7; pglite comics 392/392; views audit 97/97.

## 4. Открытые пункты

1. Fresh backup staging + restore rehearsal или подтверждённый PITR (§2.1).
2. Применить `20261231010000` на staging с rollback/forward-recovery планом; post-check `cli_login_roles=0`.
3. Подтвердить владельцем происхождение операций 2026-12-30 20:13–23:48Z (migration repair 12 + push 4 — гипотеза; 9 discovery runs; source anilist approved 23:24:44Z) и причину превышения ${BT}request_budget${BT} (used 12 при budget 9 в 3 runs); закрыть stale running run ${BT}6eddf6f4${BT}.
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
