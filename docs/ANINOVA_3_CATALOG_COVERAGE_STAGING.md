# AniNova 3.0 — W5 Catalog coverage (staging, read-only)

Дата: 2026-12-31 (UTC 02:23–02:25Z). Staging ref: `lbuqkcwlvqfyfzwgokdu` (aninova-staging, read-only через Management API `database/query`, SELECT-only; production не использовался).
Команды: `_local-work/w5-mapi-state1..4.ps1` → `w5-staging-coverage1..4.log`.
Локальные наборы: `_local-work/w5-tests.log` (26 files / 204 passed / 0 failed / 0 skipped, SHA b5a2ed4).

## 1. Titles (public.titles)

| Показатель                                              | Значение                              |
| ------------------------------------------------------- | ------------------------------------- |
| Всего                                                   | 8033                                  |
| hidden                                                  | 0 (visible 8033)                      |
| Без `title_ru`                                          | 0                                     |
| Без `description_ru`                                    | 53                                    |
| `episodes_released` NULL                                | 0                                     |
| `episodes_total` NULL                                   | 0                                     |
| `anilist_id` NULL / `mal_id` NULL / `shikimori_id` NULL | 0 / 4 / 293                           |
| Дубли `anilist_id`                                      | 0                                     |
| `updated_at` min…max                                    | 2026-12-27 11:26Z … 2026-12-30 21:49Z |

### Status × format

| Status   | tv   | movie | ona | ova | special | Всего |
| -------- | ---- | ----- | --- | --- | ------- | ----- |
| finished | 4018 | 1182  | 811 | 853 | 645     | 7509  |
| ongoing  | 124  | 2     | 103 | 1   | 10      | 240   |
| upcoming | 178  | 47    | 53  | 4   | 2       | 284   |
| Итого    | 4320 | 1231  | 967 | 858 | 657     | 8033  |

NULL format/status — 0 (запросы group by без null-бакета).

### Годы выпуска

`<2000` — 1748; `2000–2009` — 1392; `2010–2019` — 2801; `2020–2023` — 1143; `2024–2026` — 933; `>2026` — 16; NULL — 0.

### Source

null — 6534; MANGA — 733; LIGHT_NOVEL — 307; ORIGINAL — 252; OTHER — 88; VISUAL_NOVEL — 65; VIDEO_GAME — 54.

## 2. Episodes (public.episodes) и sources

| Показатель                                | Значение                                                    |
| ----------------------------------------- | ----------------------------------------------------------- |
| Всего строк                               | 5768                                                        |
| Titles с episode-строками                 | 175                                                         |
| `aired_at` NULL                           | 0 (min 2018-09-25, max 2029-01-21 — будущие анонсированные) |
| `title_ru` заполнен / `title_en` заполнен | 0 / 0                                                       |
| `number <= 0`                             | 0                                                           |
| Дубли `(anime_id, number)`                | 0                                                           |
| Сироты (нет в titles)                     | 0                                                           |
| Нумерация: 1–12 / 13–24 / 25–100 / >100   | 1588 / 631 / 959 / 2590                                     |

Покрытие эпизодами по titles: 0 строк — 7858; 1–12 — 79; 13–24 — 41; 25–100 — 43; >100 — 12.

Сверка `episodes_released` с числом строк эпизодов:

| Состояние          | Titles           |
| ------------------ | ---------------- |
| released=0, rows=0 | 7817             |
| released>0, rows=0 | 41 (все ongoing) |
| released=0, rows>0 | 0                |
| rows<released      | 39               |
| rows=released      | 67               |
| rows>released      | 69               |

По статусам: finished — 7509 (все 0 строк, released>0 с 0 строк = 0); ongoing — 240 (0 строк у 65, из них 41 с released>0); upcoming — 284 (все 0 строк).

- `episode_sources`: 6700 строк, 1954 titles.
- `episode_source_urls`: 88 990 строк, 1954 titles.
- Sources без episode-строк: 1850 titles из 1954.
- Ongoing с 0 эпизодов и без sources: 40.
- `airing_schedule`: 117 строк, 89 titles, 2026-12-26T23:00Z … 2027-01-07T17:00Z.
- `automation_checkpoints`: 0 строк; `provider_hydration_state`: 3; `provider_hydration_runs`: 7.

## 3. Выводы

- Каталог покрывает все 5 форматов и 3 статуса, без NULL format/status/year, без дублей `anilist_id`, с заполненным `title_ru` (8033/8033). 53 titles без `description_ru`.
- 240 ongoing — только один из статусов; полный каталог 8033 titles (7509 finished, 284 upcoming). Утверждение «240 ongoing = полный каталог» не подтверждается.
- Найдены реальные пробелы (для follow-up, не исправлялись — staging write запрещён): 41 ongoing с `episodes_released>0` и 0 episode-строк; 39 titles с rows<released; episode названия (ru/en) пусты во всех 5768 строках; 40 ongoing без episodes и без sources; `automation_checkpoints` пуст.
- Episode sync repeat-run/idempotency и реальное воспроизведение Player на staging/устройстве не выполнялись (write/approval ограничения). W5 остаётся PARTIAL, но coverage теперь измерен read-only.
