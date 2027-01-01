# W4.1 — `episodes_total < episodes_released`: аудируемый fix-пакет (read-only, 2027-01-01)

**Статус:** пакет готов и протестирован локально; **staging не изменялся**, apply — **BLOCKED** до fresh backup + restore rehearsal/PITR и явного owner approval.
**Область:** 10 тайтлов из группы `totalLessThanReleased` плана `_local-work/w4-gaps-dryrun-staging.json` (см. `docs/ANINOVA_3_W5_DATA_GAPS.md` §8, §11).
**Коммит кода:** `d35eecf14071a5345192f519a7f81ff6dde054af` (ветка `integration/aninova-full-stack-2026-12`).

## 1. Проблема

`public.titles.episodes_total` и `episodes_total_released` приходят из разных источников (AniList vs Shikimori) и у 10 ongoing-тайтлов противоречат друг другу: `episodes_total < episodes_released` (например, 389 вышедших при итоге 24). UI показывает «389 released of 24 total». Угадывать новый итог нельзя.

**Решение:** `episodes_total = null` — sentinel «итог неизвестен», который уже обрабатывает `lib/episodes.ts` (`statedUsable && stated > aired` → итог не показывается как факт) и `lib/catalog.ts`. Старое значение сохраняется в audit-таблице и в manifest для rollback.

## 2. Почему только 10, а не все 59

Свежий read-only SELECT (`_local-work/w41-staging/w41-breakdown.json`, 2027-01-01) по условию `episodes_total is not null and episodes_total < episodes_released` даёт 59 строк:

| Вид | Status | Кол-во | В плане W4.1? |
|---|---|---|---|
| `episodes_total > 0` | ongoing | 10 | **да** — ровно целевая группа (id совпадают 1:1) |
| `episodes_total = 0` | ongoing | 49 | нет: `findTotalLessThanReleased` требует `total > 0`; `0` — отдельный sentinel «итог не заполнен» |

49 строк с `episodes_total = 0` — отдельная проблема данных (кандидат в W4.2: тот же `nullify`-подход, но с `old_episodes_total = 0`, что текущая RPC-валидация не принимает — потребуется отдельное решение). В этот пакет они не входят и не затрагиваются.

## 3. Миграция

`supabase/migrations/20261233000000_catalog_titles_episodes_total_fix.sql`

- **Audit-таблица** `public.titles_episodes_total_history`: `id bigint identity PK`, `title_id int not null references public.titles(id) on delete restrict`, `operation in ('nullify','restore')`, `old_episodes_total int`, `new_episodes_total int`, `episodes_released int`, `plan_version text`, `applied_at timestamptz default now()`.
  - CHECK: `nullify` — `old_episodes_total is not null`, `new_episodes_total is null`, `episodes_released > old_episodes_total`; `restore` — `old_episodes_total is null`, `new_episodes_total is not null`.
  - RLS включена; единственная policy `titles_episodes_total_history_service_all` для `service_role` (`ALL`); grants только `select, insert` + `usage` на sequence (append-only: без `update`/`delete`). `anon`/`authenticated` — без доступа.
- **Guard** `public.catalog_rpc_assert_caller()` — `SECURITY INVOKER`, `search_path = ''`; проверяет `request.jwt.claims` → role (fallback `request.jwt.claim.role`) = `service_role`, иначе `42501`; EXECUTE отозван у `public/anon/authenticated/service_role` (вызывается только изнутри SECURITY DEFINER функций).
- **RPC `public.catalog_rpc_titles_episodes_total_null(p_items jsonb, p_plan_version text)`** — `SECURITY DEFINER`, `search_path = ''`, EXECUTE только `service_role`.
  - items: 1..100, item = ровно `{title_id, old_episodes_total, episodes_released}` (все положительные целые), дубли `title_id` запрещены, `episodes_released > old_episodes_total`, `p_plan_version` по regex `^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$` → нарушения `22023`.
  - нет тайтла → `23503`; drift → `55000`: `episodes_total <> old`, `episodes_released <= old`, `episodes_released < plan value`, `episodes_total is null` без соответствующей последней `nullify`-строки аудита.
  - идемпотентность по **последней** audit-строке (`order by id desc limit 1`): `episodes_total is null` и latest = `nullify` с тем же `old` → `ALREADY_APPLIED` (no-op, без новой audit-строки и без изменения `updated_at`).
  - один `UPDATE public.titles SET episodes_total = null` (+ `updated_at = now()` — bookkeeping) по всем READY + проверка row_count + audit-строки в одной транзакции.
- **RPC `public.catalog_rpc_titles_episodes_total_restore(p_items jsonb, p_plan_version text)`** — `SECURITY DEFINER`, `search_path = ''`, EXECUTE только `service_role`.
  - items: 1..100, item = ровно `{title_id, episodes_total}`.
  - `rollback`: current `null` и latest = `nullify` с `old_episodes_total = target` и неизменившимся `episodes_released` → восстановление + audit `operation='restore'`; если `episodes_released` изменился → `55000` («re-run the plan»); current = target и (latest нет или latest = `restore` с `new = target`) → `ALREADY_ROLLED_BACK`; иначе `55000`.
- **Rollback DDL** `supabase/rollback/20261233000000_catalog_titles_episodes_total_fix_rollback.sql` дропает 3 функции; audit-таблица и данные сохраняются. Forward-миграция повторно применима (idempotent DDL).

## 4. Planner и CLI (read-only, без сети/БД/секретов)

- `scripts/lib/w4-episodes-total-fix.mjs` (+ `.d.mts`): `validateDryRunPlan`, `normalizePlanRows`, `normalizeFreshTitles`, `normalizeAuditLatest`, `buildFixManifest`, `buildFixRpcRequest`, `buildFixRollbackPlan`, `buildFixRollbackRpcRequest`, `verifyFixManifest` (+ `toPositiveInt`, `canonicalJson`, `sha256Hex`, `sourceSnapshotHash`).
- `scripts/w4-episodes-total-fix-cli.mjs`: режимы `--plan`, `--manifest`, `--verify`, `--rollback-plan`, `--validate-snapshot`; опции `--dry-run= --fresh= --audit= --manifest= --out= --md= --rpc-out= --branch= --commit= --manifest-version=`; exit 0/2(blocking)/1(usage/runtime).
- Статусы: `READY`, `ALREADY_APPLIED`, `CONFLICT`, `SOURCE_MISMATCH`, `INVALID`. Без fresh-evidence план классифицируется по baseline (10 READY, `fresh_provided=false`); с fresh — fail-closed: drift total / исчезнувшее противоречие / регресс released / null без audit / missing → `CONFLICT`/`SOURCE_MISMATCH` и `blocking: YES` (exit 2), RPC payload не строится. Рост `episodes_released` — note, не конфликт.
- RPC payload: только `READY`, data-only (`items: [{title_id, old_episodes_total, episodes_released}]`), `executed:false`, `excluded:[{title_id,status}]`; rollback plan/payload: только по manifest-READY, `plan_version = <manifest_version>-rollback`, items `{title_id, episodes_total}`.

## 5. Артефакты (`_local-work/`)

| Файл | Содержимое |
|---|---|
| `w41-staging/w41-fresh.json` | свежий SELECT 10 целевых тайтлов (`id, slug, episodes_total, episodes_released`) |
| `w41-staging/w41-audit.json` | ответ 42P01 — таблицы аудита на staging ещё нет (миграция не применена) |
| `w41-staging/w41-breakdown.json`, `w41-positive-sample.json`, `w41-contradictions.json` | разбивка 59 = 10 + 49, выборка 10, count |
| `w41-episodes-total-null-validate.json` | `valid:true, total:10, contradictions:10, readOnly:true, appliesWrites:false` |
| `w41-episodes-total-null-manifest.json` / `.md` | manifest: 10 записей, READY 10; `manifest_version w4.1-episodes-total-null-2027-01-01`; `source_snapshot_sha256 b03b0bfe239f0794c0837f602abfb0132794692f682fd5552ff960c89434e281`; `fresh_titles_sha256 1f67a824527ab27bfbf415009bb6ebc68c6955f844ab4adbce2ced5776cf1c2d`; `commit d35eecf…`; `readOnly true, appliesWrites false, requiresBackup true, requiresOwnerApproval true` |
| `w41-episodes-total-null-verify.json` | `ok:true, issues:[], has_blocking:false` |
| `w41-episodes-total-null-rpc-request.json` | payload `catalog_rpc_titles_episodes_total_null`: 10 items, excluded 0, `executed:false` — **не отправлялся** |
| `w41-episodes-total-null-rollback-plan.json` / `.md` | rollback plan: 10 items, skipped 0 |
| `w41-episodes-total-null-rollback-rpc-request.json` | payload `catalog_rpc_titles_episodes_total_restore`: 10 items, `plan_version w4.1-episodes-total-null-2027-01-01-rollback`, `executed:false` |

10 записей манифеста (тот же порядок, что в dry-run плане): 101184 (24→null, released 27), 150580 (24→null, 389), 155323 (20→null, 39), 179916 (24→null, 245), 185720 (224→null, 238), 196613 (62→null, 219), 206270 (24→null, 40), 206282 (24→null, 34), 212308 (24→null, 26), 212969 (24→null, 25).

## 6. Тесты и проверки (2027-01-01)

- `tests/w4-episodes-total-fix.test.ts` — 33 PASS (UNIT + CLI): примитивы, валидация плана, manifest baseline/fresh/audit (READY/ALREADY_APPLIED/CONFLICT/SOURCE_MISMATCH/INVALID, growth-note), RPC payload/excluded, verify (tamper item/hash/count/status), rollback plan/payload (skip не-READY), CLI все режимы и exit-коды 0/2/1.
- `tests/w4-episodes-total-fix-sql.test.ts` — 24 PASS (PGlite, real PostgreSQL, полная цепочка миграций, роли anon/authenticated/service_role): grants/proconfig, guard 42501 и fallback `request.jwt.claim.role`, RLS и append-only аудита, CHECK/FK, 22023-валидация, атомарный apply 10 через payload planner'а, audit, идемпотентность `ALREADY_APPLIED`, CONFLICT без audit, rollback 10 с точным возвратом, all-or-nothing при drift/stale released, повторный restore no-op, restore до apply no-op, отказы не оставляют полу-применённого состояния, rollback DDL + повторное применение forward-миграции.
- Полный `npx vitest run`: 113 files passed | 2 skipped; 1654 passed | 13 skipped.
- `npx tsc --noEmit` — 0; `npx eslint .` — 0 errors (только `any`-warnings в тестах, как в существующих); `npm run build` — exit 0; `git diff --check` — 0.
- **Уровень доказательств:** PGlite + unit/CLI. Это **не** staging, не PostgREST/HTTP и не production.

## 7. Что нужно от владельца (apply)

1. Fresh staging backup `lbuqkcwlvqfyfzwgokdu` + restore rehearsal/PITR (R-31).
2. Явное одобрение apply.
3. Применить миграцию `20261233000000_catalog_titles_episodes_total_fix.sql`.
4. Выполнить payload `_local-work/w41-episodes-total-null-rpc-request.json` как `service_role` (`p_items`, `p_plan_version = w4.1-episodes-total-null-2027-01-01`).
5. Post-check (read-only): `episodes_total > 0 and episodes_total < episodes_released` = 0 (останутся 49 с `= 0`); в `titles_episodes_total_history` 10 строк `nullify`; повторный `--plan --fresh` → `ALREADY_APPLIED: 10`, `blocking: no`.
6. При отклонении — `supabase/rollback/20261233000000_catalog_titles_episodes_total_fix_rollback.sql` (DDL) и/или rollback payload `_local-work/w41-episodes-total-null-rollback-rpc-request.json` (данные, audit сохраняется).

## 8. Остаточные риски

- W4.1 apply — BLOCKED до backup/PITR + owner approval (R-37/R-45).
- 49 ongoing с `episodes_total = 0` не входят в план (отдельная решение, W4.2).
- `year = 0` (972), `releasedWithoutEpisodes` (41), `rowsLessThanReleased` (39) — без изменений, см. `ANINOVA_3_W5_DATA_GAPS.md` §8.