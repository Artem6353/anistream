# Automation reliability (AUTO-0)

Документ фиксирует поведение расписаний после AUTO-0. Все времена — UTC.

## 1. Режим запуска и логический цикл

Режим берётся из `github.event.schedule`, а **не** из часа запуска: GitHub может
задержать cron на часы, и запуск слота 03:40 в 07:10 обязан остаться `full`.

| Workflow | cron | mode | Назначение |
|---|---|---|---|
| sync-episodes | `15 */6 * * *` | `ongoing` | онгоинги каждые 6 часов |
| sync-episodes | `40 3 * * *` | `full` | полный каталог раз в сутки |
| sync-sources | `35 */6 * * *` | `title` | точечный поиск по онгоингам |
| sync-sources | `30 2 * * 0` | `bulk` | недельный проход по каталогу Kodik |

`scripts/lib/automation-schedule.mjs` вычисляет:

- `scheduled_at` — последнее наступление cron-слота ≤ `github.event.created_at`;
- `cycle` — `mode:<scheduled_at ISO>` для schedule-событий и `dispatch:<run_id>`
  для ручного запуска. Повторный `run_attempt` того же dispatch сохраняет cycle;
- `mode` — по точному cron из `github.event.schedule`. Неизвестный cron — ошибка,
  а не молчаливый выбор режима.

Для `workflow_dispatch` действуют явные inputs: `sync-episodes` — `ongoing|full`,
`sync-sources` — `title|bulk`. Пустой input получает документированный default.

### Ограничение

Если запуск задержан больше чем на следующий слот, `scheduled_at` будет более
поздним слотом. Это осознанно: нельзя отличить «задержанный старый» от «нового»
без внешнего журнала запусков. Чекпоинт всё равно не смешает режимы/циклы.

## 2. Чекпоинты sync-episodes

Файл: `.cache/sync-episodes-<mode>-checkpoint.json`, версия 2:

```json
{
  "version": 2,
  "mode": "ongoing",
  "cycle": "ongoing:2026-11-28T06:15:00.000Z",
  "createdAt": "...",
  "updatedAt": "...",
  "done": [1, 2],
  "failed": [{ "id": 3, "reason": "AniList request failed", "at": "..." }]
}
```

- `done` пополняется только после успешной записи пачки; ошибка провайдера
  оставляет тайтл в `failed` и убирает из `done`.
- `insertedRows` — количество строк, принятых upsert-запросом (`return=minimal`),
  а не независимо пересчитанный INSERT; для точной сверки используйте count/БД.
- Чужой mode/cycle — `cycle-reset`, прогресс не переиспользуется.
- Файл без `version` или с версией < 2 — `legacy-ignored`: остаётся на диске,
  но не читается. Версия > 2 — ошибка (воркер старее формата).
- Битый JSON или v2 без `mode/cycle/done` — ошибка, а не тихий старт с нуля.
- Запись атомарная: temp + rename.

GitHub Actions сохраняет отдельный файл на mode; ключ содержит mode, cycle,
run_id и run_attempt. `actions/cache/restore` ищет по префиксу mode+cycle.
Разные режимы и циклы не делят один файл. Кэш GitHub evict-ится по политике
репозитория (сейчас 7 дней без обращения): после eviction новый цикл начнётся
с чистого чекпоинта; для полного прохода это дороже, но не ломает идемпотентность.
Для импорта каталога eviction означает повторную дельту по fingerprint, а не
повторную запись всех 8k строк.

## 3. Статусы провайдеров

Единый набор: `success | disabled | no_match | unavailable | rate_limited |
timeout | error | skipped`.

- `success` — есть хотя бы один источник;
- `disabled` — нет токена/провайдер выключен (это не success); в Hydrate
  `KODIK_TOKEN is not set` классифицируется как disabled, даже если пришло в `errors`;
- `no_match` — провайдер ответил, источника нет; `bridge returned no sources` — это
  `no_match`, а не `unavailable`;
- `rate_limited` — 429/Retry-After;
- `timeout` — таймаут/abort;
- `unavailable` — 401/403, сеть, bridge не настроен;
- `error` — прочие ошибки;
- `skipped` — провайдер не участвовал (например, нет shikimori_id).

Hydrate собирает `providerReports` из API и агрегирует их по провайдерам и
статусам. Старое приложение без `providerReports` не превращает disabled в success:
fallback читает `sources`/`errors`/`providers`.

## 4. Hydrate: найдено ≠ сохранено

После ответа API hydrate проверяет Supabase по конкретной серии:

- `episode_source_urls` по `anime_id, episode, provider, status=ok` — только это
  доказывает, что найденный источник сохранён. Шапка `episode_sources` по тайтлу
  могла существовать от другой серии и больше не считается доказательством; строка
  другого провайдера тоже не подтверждает сохранение нового источника.

В отчёте: `resolvedEpisodes` (найдено API), `savedEpisodes` (подтверждено БД),
`unmappedFound` (источники найдены, но тайтл не сопоставлен с `anime_id`),
`persistence.status` = `verified|partial|failed|unverified|skipped`. Если найдено,
но не сохранено или не может быть сохранено (`unmappedFound > 0`) — exit code 1,
а не success. Смешанный результат (часть источников сохранена, были request/provider
ошибки) — `partial`, exit 1; нельзя показывать его зелёным success.
`insertedEpisodes` и `alreadyExistsEpisodes` считаются по инвентарю ДО прогона:
серия, которой не было в `episode_source_urls`, — inserted, которая была —
already_exists. Если инвентарь был неполным (`insertedApproximate=true`), эти два
поля — оценка, а не гарантия; `savedEpisodes` остаётся проверенным фактом.

Проверка идёт по одному тайтлу и не более 200 серий на запрос: длинные онгоинги
не раздувают URL PostgREST. Это ограничивает размер запроса, но не отменяет
зависимость от доступности Supabase (402/egress и таймауты дают `unverified`).

Нулевая полезная работа (0 источников, только disabled/no_match) — exit code 2 и
warning, но не зелёный success; 0 запланированных задач — `complete`, не success.

## 5. Delta-импорт каталога

`scripts/import-titles-to-db.mjs`:

- по умолчанию **dry-run**; запись только `--apply`;
- fingerprint строки (без `updated_at`) + `applied` в чекпоинте;
- изменение исходного каталога не сбрасывает `applied`: per-row fingerprint
  перезаписывает только новые/изменённые строки, а не все 8k;
- `--limit N` берёт следующие N из дельты, а не первые N каталога, поэтому
  несколько ограниченных прогонов продвигаются вперёд; ограниченный прогон не
  считается `partial` из-за общего недобора БД — он честно помечается
  `limited: true` и `success`/`complete`, если его очередь записана;
- каталог валидируется ДО первой записи: JSON-массив, положительный integer
  `anilistId`, непустой уникальный `slug`, уникальные id; битый JSON/строка/дубль
  — exit 1 без частичной перезаписи;
- при расхождении `count` с каталогом — сверка `id` и полная дельта; лишние
  строки только warning + `drift`, без удаления;
- пачки `IMPORT_BATCH` (default 250), после успешной пачки titles + relations +
  characters сохраняется чекпоинт; ошибка пачки — failed-report + exit 1, а не
  голый stack trace;
- прерванный прогон продолжается с последней успешной пачки;
- совместимость: старый чекпоинт без `version` явно игнорируется (upsert безопасен);
  повреждённый или более новый формат — ошибка, а не сброс прогресса;
- в конце сверяется не только count, но и точный набор `id` (полный прогон):
  недобор/чужой id при совпавшем count — `partial`, exit 1, чекпоинт сохранён;
  лишние строки — warning + `drift`, без удаления; полный прогон без изменений —
  `complete` (warning «изменения не требовались»), а не ложный `success`;
- dry-run по умолчанию не трогает БД и пишет `status: dry_run`.

`sync-titles-db.yml`: scheduled запускает `--apply`, dispatch по умолчанию dry-run;
чекпоинт кэшируется, как и у episodes.

## 6. Rate limiting и ретраи

`scripts/lib/rate-limit.mjs` — общий лимитер и retry:

- `Retry-After` (секунды или HTTP-дата);
- экспоненциальный backoff с jitter, верхняя граница 60 с;
- максимум попыток (5 в sync-episodes), после чего ошибка/`null`, а не бесконечный цикл;
- `maxRequests` — жёсткий cap на прогон (`ANILIST_MAX_REQUESTS`, `SHIKI_MAX_REQUESTS`,
  `JIKAN_MAX_REQUESTS`; 0 = без cap). Workflow sync-episodes задаёт 2000/12000/600;
  исчерпание cap — warning и `partial`, а не тихий success;
- `deadlineMs` — общий дедлайн; workflow задаёт `SYNC_MAX_MINUTES=320`, чтобы
  сохранить чекпоинт до job timeout 350 мин. Исчерпание дедлайна также `partial`.
- `Retry-After` уважается полностью, даже если он больше 60 с; 60 с — граница
  только собственного экспоненциального backoff. Если пауза перед повтором
  выходит за `deadlineMs`, retry не спит до job timeout, а завершается
  `automation deadline exceeded before retry` (warning/`partial`).

Интервалы sync-episodes: AniList 800 мс, Shikimori 1100 мс, Jikan 21 с.
Они остаются настройками env (`SLEEP_MS`, `SHIKI_SLEEP_MS`, `JIKAN_SLEEP_MS`).

## 7. Единая сводка

`scripts/lib/automation-report.mjs --file <report.json>` печатает Markdown и
`::warning::` для `disabled|no_work|complete|partial|failed|unavailable|dry_run|report_only`,
`success` без подтверждённой работы, ошибок persistence/inventory, `providerErrors`,
`providerDisabled`, rate limit/timeout/error, `unmappedFound`, `limited` и drift.
Workflow добавляет её в Step Summary. `ok: true` не является критерием здоровья:
смотрите status, usefulWork, persistence, providerStatusCounts, providerDiagnostics,
unmappedFound, drift и warnings. Сводка не скрывает `disabled/no_work/complete`
за зелёным статусом: они выводятся как warning, даже если exit code 0.

## 8. Проверка

```bash
npm run typecheck
npm test
npm run lint
npm run build
node scripts/lib/automation-schedule.mjs --workflow sync-episodes --event schedule --schedule '40 3 * * *' --created-at 2026-11-28T07:10:00Z --run-id 1
node scripts/import-titles-to-db.mjs --dry-run --limit=2
```

Пробный запуск dispatch на production не выполнялся (см. отчёт AUTO-0).
