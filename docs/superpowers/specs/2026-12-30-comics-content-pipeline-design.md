# Comics Content Pipeline — дизайн

**Дата:** 2026-12-30
**Статус:** Draft — на ревью владельцу
**Ветка:** `design/comics-content-pipeline-2026-12`
**База:** `integration/aninova-full-stack-2026-12` @ `9fcf607`

## 0. Как читать этот документ

Документ фиксирует согласованный дизайн контура **Comics Content Pipeline** для AniNova 3.0: обнаружение/ручная загрузка легального RU-контента, проверка прав, модерация, публикация и обновление каталога. Это только спецификация: код, миграции, Storage и staging в рамках подготовки документа не изменяются. Следующий шаг после ревью — план реализации (`writing-plans`), затем отдельное решение о начале работ.

Вне рамок этой задачи и спецификации:

- восстановление 12 ledger-only миграций staging (отсутствующие в репозитории файлы);
- discovery-миграция `20261221030941`;
- production-проект `zroevqmqnsyglyodgunz`, `.env.local`, секреты;
- реальная доставка писем/push, реальные контент-файлы и загрузка в Storage;
- применение любых миграций к staging до проверенной резервной копии, плана восстановления и отдельного разрешения владельца.

---

## 1. Цель, границы и обязательные принципы

### 1.1. Цель

Дать владельцу/команде повторяемый процесс для **легального RU-контента** комиксов: оператор готовит манифест и файлы, система проверяет права и контент, публикация происходит только после явного решения уполномоченных ролей, а отзыв права или истечение срока немедленно закрывает доступ читателю.

MVP-источник контента — **прямые договоры с правообладателями** (издатели/авторы). Оригинал и RU-перевод — **отдельные основания прав**. Права проверяет и статус `approved` ставит только владелец или назначенный ответственный (`rights_reviewer`); агент фиксирует доказательства и статусы, но сам права не одобряет.

### 1.2. Принципы (обязательные требования)

1. **RPC-first.** Состояние меняют только RPC в PostgreSQL. CLI и `/admin/comics` — тонкие вызывающие стороны; прямых `INSERT/UPDATE/DELETE` в таблицы pipeline у ролей `anon`/`authenticated`/`service_role` нет.
2. **Fail-closed (ADR-005).** Нет подтверждённого действующего права — контент не показывается. Ошибка проверки, отсутствие данных или неизвестный статус трактуются как отказ.
3. **Только RU-контент (ADR-012).** Публикуется только контент на русском языке: `language='ru'`, русское название, русские тексты. Fallback на не-RU, fan-translation без разрешения, неразрешённые прокси/главы запрещены.
4. **Никакой автопубликации.** `publication_status='approved'` ставит только `comic_publish` после явных решений reviewer и проверки контента.
5. **Территории отдельно от языка.** Язык — `language='ru'` (ISO 639-1). Территории — `territories text[]` со значениями `'RU'` и/или `'WORLDWIDE'` (ISO 3166-1 alpha-2). Публикация для РФ разрешена только при покрытии `'RU'` или `'WORLDWIDE'`.
6. **Идентичность только из `auth.uid()`.** RPC не принимает `reviewer_id`, `publisher_id`, `actor` и подобные поля как доказательство личности. `service_role` не получает `EXECUTE` на пользовательские pipeline-RPC и не может подделать личность оператора.
7. **Append-only аудит.** Каждое изменение состояния сопровождается событием в той же транзакции; события нельзя изменить, удалить или обрезать (`TRUNCATE`).
8. **Идемпотентность.** Каждая изменяющая RPC требует `request_key`; повтор с тем же ключом и телом возвращает прежний результат, с другим телом — ошибку конфликта.
9. **Разделение полномочий.** Импортировавший импорт не может сам одобрить его метаданные, права и условия источника, даже имея роль `rights_reviewer`.
10. **Немедленная защита от истечения и отзыва.** Публичные view проверяют статус, срок, территорию и покрытие главы на каждом чтении; после отзыва или окончания срока строка исчезает из выдачи сразу, без участия планировщика.

### 1.3. Вне рамок MVP (M1)

- режимы `permitted_embed` и `external_link` в новом контуре (существующие строки и legacy-view не ломаются, но новые импорты создают только `licensed_hosted`);
- автоматический discovery источников и внешние импортёры;
- админка управления акторами (заведение ролей — SQL владельца/сервисная операция вне UI);
- fan-translation и любой контент без договора;
- загрузка обложек в Storage (обложка задаётся `cover_url` https-ссылкой и отдельным правом `cover`);
- пакетная загрузка текстов файлами через Storage (текст передаётся через защищённую RPC);
- отдельный мобильный клиент.

### 1.4. Роли

| Роль | Что может |
|---|---|
| `operator` | `comic_stage_import`, `comic_submit_import` (свой импорт), `comic_request_page_verification`, `comic_register_text`, чтение статусов своих импортов |
| `rights_reviewer` | `comic_review_metadata`, `comic_review_rights`, `comic_review_source_terms`, `comic_reject_import`, `comic_revoke_right`; чтение очереди и аудита |
| `publisher` | `comic_publish`, `comic_withdraw_publication`, `comic_revoke_right`; чтение очереди и аудита |

Правила:

- Роли хранятся в `comic_pipeline_actors` (один пользователь может иметь несколько ролей; на старте `rights_reviewer` и `publisher` можно совмещать).
- Оператор не одобряет собственный импорт: `v_uid <> import.imported_by` проверяется в БД на каждой reviewer-операции.
- Скрытие кнопок в UI не заменяет проверку роли в RPC.
- Акторов заводит владелец вручную (SQL от `postgres`); это не входит в публичные RPC.
- Чтение для тонких интерфейсов идёт через read-only RPC (4.4): `operator` видит только свои импорты (`comic_import_view`), `rights_reviewer` и `publisher` — очередь и аудит; `comic_pipeline_whoami` доступен любому аутентифицированному пользователю.

---

## 2. Архитектура и поток

### 2.1. Компоненты

- **CLI** `scripts/comics/cli.mjs` (новый): валидация манифеста, канонический JSON, контрольные суммы, вызовы RPC с JWT оператора, загрузка страниц в приватный bucket, вызов верификатора.
- **PostgreSQL (Supabase)**: существующие таблицы комиксов + новые pipeline-таблицы, закрытая схема `comics_internal`, security-definer RPC, обновлённые публичные view.
- **Supabase Auth**: пользовательские сессии операторов/reviewer/publisher (JWT).
- **Supabase Storage**: приватный bucket `comic-pages` (без публичного доступа и без клиентских SELECT/UPDATE/DELETE).
- **Next.js server**:
  - `/admin/comics` — очередь проверки и публикации (Supabase Auth cookie-сессия);
  - `/api/admin/comics/*` — route handlers форм (проверка сессии, Origin/CSRF, вызов RPC с JWT пользователя);
  - `/api/comics/pipeline/verify-content` — доверенный верификатор (JWT оператора; `service_role` только внутри серверного процесса);
  - `GET /api/comics/pages/[page]` — streaming-proxy страницы hosted-главы (перепроверка публичного view на каждом запросе);
  - `/api/cron/comics-expiry` (или аналог) — запуск внутренней функции истечения с `CRON_SECRET`, если владелец включит расписание.
- **Reader**: существующие страницы `/comics/[slug]` и `/comics/[slug]/[chapter]`, читающие только публичные view.

### 2.2. Основной поток MVP

```text
CLI (operator)                     /admin/comics (reviewer/publisher)              Reader
  |                                        |                                          |
  | 1. stage --manifest  -> comic_stage_import                                        |
  |    (draft, pending, hidden)            |                                          |
  | 2. submit -> comic_submit_import       |                                          |
  |    (work: pending_verification)        |                                          |
  |                                        | 3. approve metadata / cover / translation |
  |                                        |    / hosting / source terms (отдельно)    |
  | 4. upload pages -> Storage (policy)    |    reject -> причина                       |
  | 5. request verification (RPC)          |                                          |
  | 6. verify-content (server verifier)    |                                          |
  |    -> внутренняя функция: страницы ru  |                                          |
  | 7. text -> comic_register_text         |                                          |
  |                                        | 8. publish -> comic_publish (все гейты)   |
  |                                        |    work approved, главы public            |
  |                                        | 9. revoke / withdraw / expiry             |-> следующий запрос
  |                                        |    снимает публикацию                     |    страницы 404
```

### 2.3. Переходы состояний

| Сущность | Поле | Значения (фактические ограничения) | Переходы |
|---|---|---|---|
| Импорт | `comic_pipeline_imports.status` | `staged`, `submitted`, `rejected` | `staged → submitted` (`comic_submit_import`); `staged/submitted → rejected` (`comic_reject_import`) |
| Работа | `comic_works.publication_status` | `draft`, `pending_verification`, `approved`, `rejected`, `expired` | `draft → pending_verification` (submit); `→ approved` (publish); `→ rejected` (reject import / ручной отзыв / снятие); `→ expired` (истечение срока) |
| Метаданные | `comic_works.metadata_review_status` | `pending`, `approved`, `needs_review`, `rejected`, `incomplete` | `pending → approved/rejected/needs_review` |
| Право | `comic_rights.status` | `unknown`, `pending_review`, `approved`, `rejected`, `expired` | `pending_review → approved/rejected`; `approved → rejected` (ручной отзыв, событие `right_revoked`); `approved → expired` (срок) |
| Условия источника | `comic_reading_sources.terms_review_status` | `unknown`, `pending_review`, `approved`, `rejected`, `expired` | `pending_review → approved/rejected` |
| Глава | `comic_chapters.availability` | `public`, `hidden` | `hidden → public` только в `comic_publish`; `→ hidden` при снятии/отзыве/истечении |
| Верификация | `comic_pipeline_verification_requests.status` | `pending`, `confirmed`, `rejected`, `cancelled` | `pending → confirmed/rejected/cancelled` |

Статус `revoked` не вводится: истечение срока — `expired`; ручной отзыв — `rejected` + событие `right_revoked`.

---

## 3. Модель данных и прав

### 3.1. Существующие таблицы (используются как есть, с точечными расширениями)

- `comic_works`: `publication_status` и `published_at` (CHECK: `published_at IS NULL OR publication_status='approved'`), `metadata_review_status`, `title_ru`/`title_ru_status`, `is_adult`, `content_rating_status` (`unknown/verified_non_adult/adult`; `verified_non_adult` требует `is_adult=false` и заполненные `content_rating_source` и `content_rating_checked_at`), `duplicate_of_work_id`, `cover_url` (https).
- `comic_rights`: `permission` — **text + CHECK-constraint** (`metadata, cover, chapter_link, embed, hosting`; не PostgreSQL enum); `status`; `valid_from/valid_until`; `evidence_ref`; `reviewed_by/reviewed_at`; `notes_internal`; CHECK `comic_rights_scope_check` (metadata/cover — `reading_source_id IS NULL`; chapter_link/embed/hosting — `reading_source_id IS NOT NULL`); CHECK `comic_rights_approved_evidence_check`.
- `comic_reading_sources`: `reading_mode` (`external_link/permitted_embed/licensed_hosted`), `language`, `is_active`, `terms_url/terms_review_status/terms_checked_at/terms_reviewed_by`; CHECK для `approved`: `terms_url`, `terms_checked_at`, `terms_reviewed_by` заполнены.
- `comic_chapters`: `availability` (`public/hidden`), `language` (для reader только `ru`), `published_at` + `date_precision` (CHECK: непустая дата требует `date_precision IN ('day','month','year')`), `page_count`, `reading_source_id`.
- `comic_chapter_pages`: `page_number`, `storage_path` (CHECK: `^comics/[a-z0-9][a-z0-9/_-]*.(webp|avif|jpeg|jpg|png)$`, ≤ 400), `width/height` (1..20000), `format` (`webp/avif/jpeg/png`), `byte_size` (1..20 971 520), `checksum_sha256` (`^[a-f0-9]{64}$`), UNIQUE `(chapter_id, page_number)`, UNIQUE `(storage_path)`.
- `comic_chapter_texts`: `language='ru'` (CHECK), `format` (`markdown/plain`), `content` (1..2 000 000 символов после `btrim`), UNIQUE `(chapter_id)`.
- `comic_volumes`: используется для томов (без изменений).
- `comic_moderation_events` и `comic_metadata_moderate`: **не используются** новым контуром и не расширяются. Текстовый `p_actor` (`admin` / `system:*`) не является доказательством личности; для pipeline-RPC не применяется.
- `storage.buckets`: `comic-pages` уже создан (`public=false`, `file_size_limit=20971520`, `allowed_mime_types=[image/webp, image/avif, image/jpeg, image/png]`).

### 3.2. Новые таблицы

Все таблицы получают `ENABLE ROW LEVEL SECURITY`; политик для `anon`/`authenticated` нет; `REVOKE ALL` у `public`, `anon`, `authenticated`; `service_role` не получает прямых грантов на таблицы (внутренние функции — `SECURITY DEFINER` владельца `postgres`). Доступ — только через RPC.

**`comic_pipeline_actors`**

| Колонка | Тип / ограничение |
|---|---|
| `user_id` | `uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT` |
| `role` | `text NOT NULL CHECK (role IN ('operator','rights_reviewer','publisher'))` |
| `display_name` | `text NOT NULL CHECK (char_length(btrim(display_name)) BETWEEN 1 AND 120)` |
| `is_active` | `boolean NOT NULL DEFAULT true` |
| `created_at`, `updated_at` | `timestamptz NOT NULL DEFAULT now()` |

PK `(user_id, role)`. Один пользователь может иметь несколько ролей (например, `rights_reviewer` + `publisher`).

**`comic_pipeline_imports`**

| Колонка | Тип / ограничение |
|---|---|
| `id` | `uuid PK DEFAULT gen_random_uuid()` |
| `work_id` | `uuid NOT NULL REFERENCES comic_works(id) ON DELETE RESTRICT` |
| `import_key` | `text NOT NULL` (ключ версии импорта из манифеста) |
| `schema_version` | `integer NOT NULL DEFAULT 1 CHECK (schema_version = 1)` |
| `status` | `text NOT NULL DEFAULT 'staged' CHECK (status IN ('staged','submitted','rejected'))` |
| `manifest` | `jsonb NOT NULL CHECK (jsonb_typeof(manifest)='object' AND pg_column_size(manifest) <= 262144)` |
| `manifest_sha256` | `text NOT NULL CHECK (manifest_sha256 ` '^[a-f0-9]{64}$')` |
| `imported_by` | `uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT` |
| `imported_at` | `timestamptz NOT NULL DEFAULT now()` |
| `submitted_at`, `rejected_at` | `timestamptz` |
| `rejected_by` | `uuid REFERENCES auth.users(id) ON DELETE RESTRICT` |
| `rejection_reason` | `text` |
| `created_at`, `updated_at` | `timestamptz NOT NULL DEFAULT now()` |

UNIQUE `(work_id, import_key)`. Манифест неизменяем после вставки: триггер `BEFORE UPDATE` запрещает менять `manifest`, `manifest_sha256`, `imported_by`, `work_id`.

**`comic_pipeline_import_items`** — реестр staged-сущностей и карта ключей манифеста:

| Колонка | Тип / ограничение |
|---|---|
| `id` | `uuid PK DEFAULT gen_random_uuid()` |
| `import_id` | `uuid NOT NULL REFERENCES comic_pipeline_imports(id) ON DELETE RESTRICT` |
| `item_kind` | `text NOT NULL CHECK (item_kind IN ('source','chapter','page','text','right'))` |
| `item_key` | `text NOT NULL CHECK (item_key ` '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$')` |
| `entity_id` | `uuid` (`chapter_id`, `source_id`, `right_id`; NULL для page/text до регистрации) |
| `data` | `jsonb NOT NULL DEFAULT '{}'` |

UNIQUE `(import_id, item_kind, item_key)`; индекс `(import_id, entity_id)`.

- Для `chapter`: `item_key` = `chapter_key` из манифеста, `entity_id = comic_chapters.id`. Это единственный источник истины для `comic_rights.allowed_chapter_keys`.
- Для `page`: `item_key = chapter_key || ':p' || page_number`; `data = {chapter_key, page_number, storage_path, sha256, width, height, format, byte_size}`; `storage_path` выводится БД (клиент его не присылает) — эти ожидания сверяет верификатор.
- Для `text`: `item_key = chapter_key || ':text'`; `data = {chapter_key, format, sha256, char_count}`.
- Для `right` / `source`: `item_key` = ключ манифеста, `entity_id` = id созданной строки.

**`comic_pipeline_requests`** — идемпотентность:

| Колонка | Тип / ограничение |
|---|---|
| `actor_key` | `text NOT NULL` (`'user:<uuid>'` или `'system:expiry'`) |
| `operation` | `text NOT NULL` (имя RPC) |
| `request_key` | `text NOT NULL CHECK (char_length(request_key) BETWEEN 8 AND 120)` |
| `request_hash` | `text NOT NULL CHECK (request_hash ` '^[a-f0-9]{64}$')` |
| `result` | `jsonb NOT NULL` |
| `created_at` | `timestamptz NOT NULL DEFAULT now()` |

PK `(actor_key, operation, request_key)`.

**`comic_pipeline_events`** — append-only аудит:

| Колонка | Тип / ограничение |
|---|---|
| `id` | `bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY` |
| `entity_type` | `text NOT NULL CHECK (entity_type IN ('import','work','right','source','content','verification','publication'))` |
| `entity_id` | `uuid NOT NULL` |
| `work_id` | `uuid NOT NULL REFERENCES comic_works(id) ON DELETE RESTRICT` |
| `action` | `text NOT NULL` (перечень в 3.6) |
| `actor_uid` | `uuid` (NULL для системных действий) |
| `actor_key` | `text NOT NULL` (`'user:<uuid>'`, `'system:expiry'`, `'system:content_verifier'`) |
| `actor_role` | `text` (снимок роли на момент действия) |
| `actor_display` | `text` (снимок `display_name`) |
| `request_key` | `text NOT NULL CHECK (char_length(request_key) BETWEEN 8 AND 120)` |
| `from_state`, `to_state` | `jsonb NOT NULL DEFAULT '{}'` + CHECK `jsonb_typeof='object'` и `pg_column_size(...) <= 8192` |
| `reason` | `text CHECK (reason IS NULL OR char_length(reason) <= 500)` |
| `details` | `jsonb NOT NULL DEFAULT '{}'` + CHECK `jsonb_typeof='object'` и `pg_column_size(details) <= 16384` |
| `created_at` | `timestamptz NOT NULL DEFAULT now()` |

Ограничения:

- `UNIQUE (entity_type, entity_id, action, request_key)`.
- Триггер `BEFORE UPDATE OR DELETE ... FOR EACH ROW` → исключение `comic_pipeline_events is append-only`.
- Отдельный триггер `BEFORE TRUNCATE ... FOR EACH STATEMENT` → то же исключение.
- `REVOKE UPDATE, DELETE, TRUNCATE ON comic_pipeline_events FROM public, anon, authenticated, service_role`. Прямых INSERT-грантов прикладным ролям нет; запись — только security-definer функции.
- Индексы: `(work_id, created_at DESC)`, `(entity_type, entity_id, created_at)`.

**`comic_pipeline_verification_requests`** — ожидающие проверки контент-запросы:

| Колонка | Тип / ограничение |
|---|---|
| `id` | `uuid PK DEFAULT gen_random_uuid()` |
| `chapter_id` | `uuid NOT NULL REFERENCES comic_chapters(id) ON DELETE RESTRICT` |
| `import_id` | `uuid NOT NULL REFERENCES comic_pipeline_imports(id) ON DELETE RESTRICT` |
| `content_kind` | `text NOT NULL DEFAULT 'images' CHECK (content_kind = 'images')` |
| `status` | `text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','confirmed','rejected','cancelled'))` |
| `requested_by` | `uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT` |
| `requested_at` | `timestamptz NOT NULL DEFAULT now()` |
| `request_key` | `text NOT NULL CHECK (char_length(request_key) BETWEEN 8 AND 120)` |
| `expected` | `jsonb NOT NULL CHECK (jsonb_typeof(expected)='object')` — описание страниц из манифеста (не из запроса клиента) |
| `result`, `details` | `jsonb` |
| `verified_at`, `verified_by` | `timestamptz`, `text` (`'system:content_verifier'`) |
| `rejection_code` | `text` |

Частичный уникальный индекс: один `pending` на главу — `CREATE UNIQUE INDEX ... ON comic_pipeline_verification_requests (chapter_id) WHERE status = 'pending'`.

### 3.3. Расширение `comic_rights`

Миграция 1 (расширение прав) выполняется **раньше** миграции 2 (всё остальное):

1. `permission`: снять и пересоздать CHECK `comic_rights_permission_check` со значениями `('metadata','cover','translation','chapter_link','embed','hosting')`.
2. `comic_rights_scope_check`: `translation` — work-level (`reading_source_id IS NULL`), как `metadata`/`cover`. `chapter_link` / `embed` / `hosting` по-прежнему требуют `reading_source_id IS NOT NULL`.
3. Новые колонки:

| Колонка | Тип / ограничение |
|---|---|
| `rights_holder` | `text CHECK (rights_holder IS NULL OR char_length(btrim(rights_holder)) BETWEEN 1 AND 300)` |
| `legal_basis` | `text CHECK (legal_basis IS NULL OR char_length(btrim(legal_basis)) BETWEEN 1 AND 1000)` |
| `territories` | `text[]` — CHECK `territories IS NULL OR (cardinality(territories) BETWEEN 1 AND 2 AND territories <@ ARRAY['RU','WORLDWIDE']::text[])` |
| `chapters_all` | `boolean NOT NULL DEFAULT false` |
| `allowed_chapter_keys` | `text[] NOT NULL DEFAULT '{}'` — CHECK `cardinality(allowed_chapter_keys) <= 5000` |
| `language` | `text CHECK (language IS NULL OR language ` '^[a-z]{2,3}(-[A-Z]{2})?$')` |
| `import_id` | `uuid` — колонка добавляется миграцией 1; FK `REFERENCES comic_pipeline_imports(id) ON DELETE RESTRICT` добавляется миграцией 2 после создания таблицы (см. 9.1) |

4. Для строк нового контура (`import_id IS NOT NULL`) добавляются CHECK-ограничения `NOT VALID` (не блокируют миграцию при наличии legacy-строк, применяются к новым INSERT/UPDATE; после очистки/бэкфилла владелец может выполнить `VALIDATE CONSTRAINT`):

- `status <> 'approved' OR (rights_holder IS NOT NULL AND legal_basis IS NOT NULL AND evidence_ref IS NOT NULL AND btrim(evidence_ref) <> '' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND valid_until IS NOT NULL AND territories IS NOT NULL AND ('RU' = ANY(territories) OR 'WORLDWIDE' = ANY(territories)) AND (chapters_all OR cardinality(allowed_chapter_keys) > 0) AND (permission <> 'translation' OR language = 'ru'))`;
- `permission <> 'translation' OR reading_source_id IS NULL` (дублируется в scope-check).

5. Семантика полей:

- `rights_holder` — правообладатель (издатель/автор/лицензиар).
- `legal_basis` — основание/договор (номер, дата, предмет).
- `evidence_ref` — ссылка/идентификатор доказательства (договор, письмо, архив); в публичные view не попадает.
- `valid_from`, `valid_until` — срок; для новых одобрений `valid_until` обязателен, `valid_from` опционален (NULL = без нижней границы; view проверяет `valid_from IS NULL OR valid_from <= current_date`).
- `territories` — территории действия (отдельно от языка).
- `chapters_all` / `allowed_chapter_keys` — объём глав: либо все главы работы, либо перечисленные `chapter_key` из **того же импорта** (`comic_pipeline_import_items` с `import_id = comic_rights.import_id`, `item_kind='chapter'`, `entity_id = c.id`).
- `language` — для `translation` обязательно `'ru'`; для `hosting` проверяется язык источника (`source.language='ru'`).
- `reviewed_by` для новых решений = `'user:' || auth.uid()::text` (однозначная привязка к личности, а не отображаемое имя); `reviewed_at = now()`.

6. Какие права что закрывают:

| permission | Уровень | Гейт |
|---|---|---|
| `metadata` | work | Публичная карточка/каталог/главы (базовые поля работы) |
| `cover` | work | Только `cover_url` во всех публичных view |
| `translation` | work (`language='ru'`) | RU-перевод: hosted-главы, страницы, тексты |
| `hosting` | источник (`reading_source_id`) | Хранение и показ контента этого источника (вместе с `translation`) |
| `chapter_link`, `embed` | источник | Legacy-режимы; новым контуром не создаются |

### 3.4. Территории и язык в гейтах

Право действует для читателя в РФ, если:

```sql
r.status = 'approved'
and (r.valid_from is null or r.valid_from <= current_date)
and (r.valid_until is not null and r.valid_until >= current_date)
and r.territories is not null
and ('RU' = any(r.territories) or 'WORLDWIDE' = any(r.territories))
```

`NULL` / `'{}'` в `territories` = право не действует (fail-closed). Язык контента проверяется отдельно: `chapter.language='ru'`, `source.language='ru'`, для `translation` — `r.language='ru'`.

### 3.5. Матрица отзыва и истечения

| Право | Что скрывается немедленно (view-гейт) | После `comic_revoke_right` (ручной отзыв: `rejected` + `right_revoked`) | После `comic_sync_expiry` (срок: `expired` + `right_expired`) |
|---|---|---|---|
| `metadata` | Вся работа: карточка, каталог, главы, страницы, тексты | `publication_status='rejected'`, `published_at=NULL`, все главы `hidden`; событие `publication_withdrawn` | То же; `publication_status='expired'`, `published_at=NULL` |
| `cover` | Только `cover_url` (становится NULL во всех публичных view) | Метаданные и чтение при действующих `metadata` / `translation` / `hosting` остаются; публикация не снимается; событие `right_revoked` | `cover_url` скрыт; работа не снимается; событие `right_expired` |
| `translation` (work-level) | Вся работа и все hosted-главы (страницы/тексты) | `publication_status='rejected'`, `published_at=NULL`, все главы `hidden` | `publication_status='expired'`, `published_at=NULL`, все главы `hidden` |
| `hosting` (источник) | Покрываемые правом главы и их страницы/тексты | `availability='hidden'` для покрываемых глав (и для всех глав источника, если `chapters_all`). Если у работы не осталось ни одной главы с полным действующим покрытием `hosting` + `translation` → полное снятие: `publication_status='rejected'`, `published_at=NULL`, все главы `hidden`, событие `publication_withdrawn` | Аналогично с `publication_status='expired'` |
| `chapter_link` / `embed` | Legacy-главы (вне MVP) | Не используются новым контуром | Не используются новым контуром |

Правила:

- `published_at` обнуляется только при полном снятии публикации работы; при частичном скрытии глав `published_at` работы сохраняется.
- Матрица реализуется в `comic_revoke_right` и `comic_sync_expiry` идентично; ручной отзыв не ждёт планировщика.
- Продление срока после `expired` / `rejected` — новое решение reviewer: новое одобрение права с новым `evidence_ref`, сроком и аудитом (не автоматическое восстановление).

---

### 3.6. Перечень событий аудита

События пишутся только внутренними функциями (`comics_internal.emit_event`). `entity_type` ограничен CHECK-списком: `import`, `work`, `right`, `source`, `content`, `verification`, `publication`.

| `entity_type` | `action` | Кто пишет | Когда |
|---|---|---|---|
| `import` | `import_staged` | `comic_stage_import` | импорт создан (`to_state` — сводка: статус, число глав/прав/страниц) |
| `import` | `import_submitted` | `comic_submit_import` | импорт отправлен на проверку |
| `import` | `import_rejected` | `comic_reject_import` | импорт отклонён reviewer |
| `work` | `metadata_approved`, `metadata_rejected`, `metadata_needs_review` | `comic_review_metadata` | решение по метаданным |
| `right` | `rights_approved`, `rights_rejected` | `comic_review_rights` | решение по праву |
| `right` | `right_revoked` | `comic_revoke_right` | ручной отзыв права |
| `right` | `right_expired` | `comic_sync_expiry` | истечение срока права |
| `source` | `source_terms_approved`, `source_terms_rejected` | `comic_review_source_terms` | решение по условиям источника |
| `verification` | `verification_requested` | `comic_request_page_verification` | создан pending-запрос |
| `verification` | `verification_confirmed`, `verification_rejected` | `comics_internal.comic_confirm_content` / `comic_reject_content_verification` | итог проверки страниц |
| `verification` | `verification_cancelled` | `comic_reject_import` | отзыв/отклонение до верификации останавливает pending-запросы |
| `content` | `content_registered` | `comics_internal.comic_confirm_content` | страницы главы зарегистрированы (`entity_id` = `chapter_id`) |
| `content` | `text_registered` | `comic_register_text` | текст главы зарегистрирован (`entity_id` = `text_id`) |
| `publication` | `work_published` | `comic_publish` | работа и часть глав опубликованы |
| `publication` | `publication_withdrawn` | `comic_revoke_right`, `comic_withdraw_publication`, `comic_sync_expiry` | полное снятие (`details.trigger`: `right_revoked` / `manual_withdraw` / `expiry`) |

Цепочки (отдельные события с тем же `request_key` в одной транзакции): отзыв `metadata`/`translation` → `right_revoked` + `publication_withdrawn`; отзыв `hosting` с потерей последнего покрытия → `right_revoked` + `publication_withdrawn`; истечение → `right_expired` + (при полном снятии) `publication_withdrawn`; подтверждение страниц → `verification_confirmed` + `content_registered`.

`rights_holder`, `legal_basis` и `evidence_ref` в `details` событий не дублируются (остаются в строке права и доступны через `comic_import_view` / `comic_pipeline_audit`); в событиях — только статусы, идентификаторы и `reason`.

---

## 4. RPC: общие правила, контракты и ошибки

### 4.1. Общие требования к каждой функции

- **Размещение и владелец:** пользовательские RPC — в `public`, владелец `postgres`, `SECURITY DEFINER`, `SET search_path = public, pg_temp`, все объекты внутри вызываются с явной схемой (`public.…`, `comics_internal.…`), пользовательские таблицы не резолвятся через `search_path`.
- **Права на исполнение:** `REVOKE ALL ON FUNCTION … FROM PUBLIC, anon, service_role; GRANT EXECUTE … TO authenticated;`. Исключение — внутренние функции в `comics_internal` (см. раздел 6): их исполняет только `service_role`.
- **Закрытая схема `comics_internal`:** `CREATE SCHEMA comics_internal`; `REVOKE CREATE ON SCHEMA comics_internal FROM PUBLIC, anon, authenticated, service_role`; `USAGE` на схему у `anon` и `authenticated` отозван; `service_role` не имеет прав на пользовательские RPC. Внутренние функции — `SECURITY DEFINER` с закреплённым `search_path`; `EXECUTE` на них получает только `service_role`.
- **Преамбула каждой пользовательской RPC:**
  1. `v_uid := auth.uid()`; если `NULL` → `AUTH_REQUIRED`.
  2. Проверка роли в `public.comic_pipeline_actors` по `user_id = v_uid AND role = '<требуемая>' AND is_active`; нет строки → `ROLE_REQUIRED`. Если у пользователя несколько ролей, проверяется конкретная требуемая роль.
  3. Снимок актора (`actor_key = 'user:' || v_uid`, `actor_role`, `actor_display`) берётся из БД и пишется в события; входные аргументы с личностью отсутствуют.
  4. Проверка `request_key`: строка 8–120 символов, иначе `INVALID_ARGUMENT`.
- **Идемпотентность (все изменяющие функции):**
  1. Канонический JSON аргументов операции → `v_hash := encode(sha256(convert_to(v_payload, 'UTF8')), 'hex')` (встроенный `sha256(bytea)`, без расширений).
  2. `INSERT INTO public.comic_pipeline_requests(actor_key, operation, request_key, request_hash, result) VALUES (…, '{}'::jsonb) ON CONFLICT (actor_key, operation, request_key) DO NOTHING RETURNING request_key`.
  3. Если вставка не произошла: `SELECT … FOR UPDATE` по ключу; при `request_hash <> v_hash` → `REQUEST_KEY_CONFLICT`; иначе вернуть сохранённый `result` с полем `"deduped": true` без изменений состояния и без новых событий.
  4. Если вставка произошла: выполнить операцию, записать итоговый результат в `result` и вернуть его с `"deduped": false`. Исключение в транзакции откатывает и строку реестра — повтор с тем же ключом после исправления ошибки безопасен.
- **Блокировки и порядок:** изменяющие функции блокируют целевые строки через `SELECT … FOR UPDATE` в детерминированном порядке: сначала `comic_works`, затем `comic_pipeline_imports`, затем `comic_rights` / `comic_chapters` / `comic_reading_sources` по `id ASC`. Два одновременных `comic_publish`, два `approve` одного права, `approve` + отзыв, отзыв + верификация и повтор `request_key` сериализуются блокировками; проигравший получает ошибку состояния или дедупликацию.
- **Атомарность:** изменение состояния и запись события(й) — в одной транзакции; при любом исключении PostgreSQL откатывает всё.
- **Аудит:** событие пишется внутренней функцией `comics_internal.emit_event(p_entity_type, p_entity_id, p_work_id, p_action, p_actor_uid, p_actor_key, p_actor_role, p_actor_display, p_request_key, p_from_state, p_to_state, p_reason, p_details)`. Уникальность `(entity_type, entity_id, action, request_key)` — вторая линия защиты после реестра запросов; нарушение → исключение и откат.

### 4.2. Коды ошибок

Ошибки поднимаются как `RAISE EXCEPTION '<CODE>'` с `USING ERRCODE = '<sqlstate>'` и кратким `DETAIL` (без секретов). Клиент сопоставляет код по точному значению сообщения.

| Код | SQLSTATE | Когда |
|---|---|---|
| `AUTH_REQUIRED` | 42501 | `auth.uid() IS NULL` |
| `ROLE_REQUIRED` | 42501 | у пользователя нет активной требуемой роли |
| `SELF_REVIEW_FORBIDDEN` | 42501 | reviewer совпадает с `import.imported_by` |
| `FORBIDDEN_OWNERSHIP` | 42501 | импорт/глава/верификация принадлежат другому оператору |
| `FORBIDDEN` | 42501 | операция запрещена ролью/областью |
| `INVALID_ARGUMENT` | 22023 | неверный тип/значение/неизвестный ключ patch/превышен лимит |
| `MANIFEST_INVALID` | 22023 | манифест не проходит схему/валидацию |
| `INVALID_STATE` | 55000 | операция недопустима в текущем состоянии |
| `ALREADY_REVIEWED` | 55000 | право/метаданные уже рассмотрены другим ключом |
| `ALREADY_PUBLISHED` | 55000 | работа уже опубликована |
| `NOT_PUBLISHED` | 55000 | работа не опубликована |
| `GATE_FAILED` | 55000 | не выполнен публичный гейт (`DETAIL` — список кодов гейтов) |
| `REQUEST_KEY_CONFLICT` | 23505 | тот же `request_key` с другим телом/хэшем |
| `CONTENT_LOCKED` | 55000 | попытка изменить/заменить зарегистрированный контент |
| `CONTENT_REJECTED` | 55000 | контрольная сумма/размер/MIME/разрешение не совпали (верификатор) |
| `NOT_FOUND` | P0002 | сущность не найдена в области действия |
| `LEGACY_RIGHT` | 55000 | legacy-право вне импорта нельзя провести через pipeline-RPC |
| `WORK_LIVE_EDIT_FORBIDDEN` | 55000 | попытка staging/изменения опубликованной работы |

### 4.3. Пользовательские RPC (изменяющие состояние)

Все сигнатуры ниже — проектные; имена параметров и набор полей `p_patch` фиксированы, чтобы план реализации и тесты опирались на один контракт.

#### 4.3.1. `public.comic_stage_import(p_manifest jsonb, p_request_key text) returns jsonb`

Роль: `operator`. Ничего не публикует.

Манифест (схема версии 1; `schema_version=1`):

```json
{
  "schema_version": 1,
  "import_key": "v1-2026-12-30",
  "work": {
    "internal_key": "comic:direct:example",
    "slug": "example-comic",
    "title_ru": "Пример",
    "kind": "manga",
    "description_ru": "…",
    "publication_year": 2026,
    "publishing_status": "ongoing",
    "country_code": "JP",
    "genres": ["action"],
    "cover_url": "https://…",
    "is_adult": false
  },
  "sources": [
    {
      "source_key": "src-main",
      "source_name": "Издатель",
      "reading_mode": "licensed_hosted",
      "language": "ru",
      "source_url": "https://…",
      "terms_url": "https://…",
      "attribution_text": "© …"
    }
  ],
  "chapters": [
    {
      "chapter_key": "ch-001",
      "source_key": "src-main",
      "chapter_number_text": "1",
      "chapter_kind": "regular",
      "chapter_number": 1,
      "title_ru": "Глава 1",
      "published_at": "2026-12-01",
      "content_kind": "images",
      "pages": [
        {
          "page_number": 1,
          "sha256": "<64 hex>",
          "width": 1200,
          "height": 1700,
          "format": "png",
          "byte_size": 345678
        }
      ]
    },
    {
      "chapter_key": "ch-002",
      "content_kind": "text",
      "text": { "format": "markdown", "sha256": "<sha256 нормализованного текста>" }
    }
  ],
  "rights": [
    {
      "right_key": "r-metadata",
      "permission": "metadata",
      "rights_holder": "ООО «Правообладатель»",
      "legal_basis": "Договор №1 от 2026-12-01, п. 2.1",
      "evidence_ref": "https://…/dogovor-1.pdf",
      "valid_from": "2026-12-01",
      "valid_until": "2027-12-31",
      "territories": ["RU"],
      "chapters_all": true,
      "allowed_chapter_keys": []
    },
    {
      "right_key": "r-translation",
      "permission": "translation",
      "language": "ru",
      "rights_holder": "…",
      "legal_basis": "Договор №1, п. 3.1 (RU-перевод)",
      "evidence_ref": "https://…/dogovor-1.pdf",
      "valid_from": "2026-12-01",
      "valid_until": "2027-12-31",
      "territories": ["RU"],
      "chapters_all": false,
      "allowed_chapter_keys": ["ch-001", "ch-002"]
    },
    {
      "right_key": "r-hosting",
      "permission": "hosting",
      "source_key": "src-main",
      "rights_holder": "…",
      "legal_basis": "Договор №1, п. 4.1 (хранение и показ)",
      "evidence_ref": "https://…/dogovor-1.pdf",
      "valid_from": "2026-12-01",
      "valid_until": "2027-12-31",
      "territories": ["RU", "WORLDWIDE"],
      "chapters_all": true,
      "allowed_chapter_keys": []
    },
    {
      "right_key": "r-cover",
      "permission": "cover",
      "rights_holder": "…",
      "legal_basis": "Договор №1, п. 2.4",
      "evidence_ref": "https://…/dogovor-1.pdf",
      "valid_from": "2026-12-01",
      "valid_until": "2027-12-31",
      "territories": ["WORLDWIDE"],
      "chapters_all": true,
      "allowed_chapter_keys": []
    }
  ]
}
```

Валидация и лимиты (при нарушении — `MANIFEST_INVALID` или `INVALID_ARGUMENT`; `DETAIL` указывает путь поля):

- `pg_column_size(p_manifest) <= 262144`; `jsonb_typeof = 'object'`; `schema_version = 1`; `import_key` по шаблону `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`.
- `work`: `internal_key` по CHECK существующей таблицы (`^comic:[a-z0-9_]+:[A-Za-z0-9._:-]+$`), `slug` (`^[a-z0-9]+(-[a-z0-9]+)*$`), `title_ru` 1..300, `kind` из допустимых значений (без `unknown`), `description_ru` ≤ 8000, `genres` ≤ 32, `is_adult = false` (adult-контент в MVP запрещён), `cover_url` — https или NULL.
- `sources`: 1..8; `source_key` уникален; `reading_mode = 'licensed_hosted'`; `language = 'ru'`; `source_name` 1..120; `terms_url` — https; `source_url` — https или NULL; `attribution_text` ≤ 500.
- `chapters`: 1..2000; `chapter_key` уникален, шаблон `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`; `source_key` существует; `language='ru'`; `chapter_number_text` 1..32; для `chapter_kind='regular'` — `chapter_number > 0`, иначе `chapter_number IS NULL`; `content_kind` ∈ {`images`, `text`}; ровно одно из `pages` / `text` непусто.
- `pages`: 1..5000 на главу; `page_number` уникален и 1..5000; `sha256` — 64 hex в нижнем регистре; `byte_size` 1..20 971 520; `width`, `height` 1..20000; `format` ∈ {`webp`, `avif`, `jpeg`, `png`}. Клиент **не передаёт** `storage_path`: БД сама выводит его как `comics/<work_id>/<chapter_id>/<import_id>/<page_number>-<sha256>.<ext>` (`ext` = `format`) — путь удовлетворяет CHECK существующей таблицы `comic_chapter_pages`, содержит полный SHA-256 и идентификатор версии импорта, поэтому у каждой версии импорта свои объекты — и сохраняет в `comic_pipeline_import_items.data.storage_path` и в снимке `expected` верификации. Значит, и загрузка в Storage, и проверка идут только по путям, выведенным БД, а не переданным клиентом.
- `text`: `format` ∈ {`markdown`, `plain`}; `sha256` — 64 hex.
- `rights`: 1..16; `permission` ∈ {`metadata`, `cover`, `translation`, `hosting`} (`chapter_link` / `embed` в MVP запрещены); `rights_holder` 1..300; `legal_basis` 1..1000; `evidence_ref` 1..500; `valid_until` — дата ≥ `current_date` и ≥ `valid_from` (если задана); `territories` — непустой массив, элементы только `'RU'` / `'WORLDWIDE'`, без дублей; `chapters_all` — boolean, при `false` `allowed_chapter_keys` содержит 1..5000 существующих `chapter_key` импорта без дублей; `language` для `translation` обязан быть `'ru'`; у `hosting` обязателен `source_key`; у `metadata` / `cover` / `translation` `source_key` запрещён. Минимум для импорта: одно право `metadata`, одно `translation` и `hosting` для каждого источника, используемого главами; права `cover` — опционально (без него обложка просто скрыта).

Действия в транзакции:

1. Найти работу по `internal_key` / `slug` (оба должны указывать на одну работу либо не существовать). Если работа существует и `publication_status='approved'` → `WORK_LIVE_EDIT_FORBIDDEN`.
2. Создать или обновить `comic_works`: `publication_status='draft'`, `published_at=NULL`, `metadata_review_status='pending'`, `is_adult=false`, `content_rating_status='unknown'`; при наличии `duplicate_of_work_id IS NOT NULL` импорт отклоняется `MANIFEST_INVALID`.
3. Создать `comic_pipeline_imports` (`imported_by = v_uid`, `manifest`, `manifest_sha256` — `sha256` канонической формы `p_manifest`).
4. Upsert источников по уникальному ключу `(work_id, source_name, reading_mode, language)`: `is_active=false`, `terms_review_status='pending_review'`, `terms_checked_at=NULL`, `terms_reviewed_by=NULL`, `terms_url` из манифеста; `language='ru'`.
5. Upsert глав по `(work_id, language='ru', chapter_number_text, reading_source_id)`: `availability='hidden'`, `page_count=0`. Если у главы уже есть строки в `comic_chapter_pages` или `comic_chapter_texts`, дескрипторы контента в манифесте (номера страниц, `sha256`, `byte_size`, `width`, `height`, `format`; для текста — `format` и `sha256`) должны совпадать с зарегистрированными: тогда контент уже зарегистрирован и повторно не загружается и не проверяется. Если отличаются → `CONTENT_LOCKED`: зарегистрированный контент неизменяем; замена зарегистрированных страниц/текста главой вне MVP (устранять повреждения можно только у **незарегистрированного** контента новой версией импорта — новый `import_id` даёт новые пути). Дата `published_at` и `date_precision` переносятся из манифеста без изменений (NULL → `'unknown'`).
6. Создать `comic_rights` со `status='pending_review'`, `import_id = новый импорт`, `reviewed_by=NULL`, `reviewed_at=NULL`; заполнить `rights_holder`, `legal_basis`, `evidence_ref`, `valid_from`, `valid_until`, `territories`, `chapters_all`, `allowed_chapter_keys`, `language`; для `hosting` — `reading_source_id`. Ранее одобренные права других импортов не изменяются.
7. Заполнить `comic_pipeline_import_items` (source/chapter/page/text/right).
8. Событие `import_staged` (`entity_type='import'`, `entity_id=import.id`, `work_id`, `request_key`; `to_state` — сводка: статус, число глав/прав/страниц; `details`: `{work_id, import_id, chapters, pages, rights}`).

Возвращает: `{ "import_id": uuid, "work_id": uuid, "status": "staged", "request_key": text, "deduped": bool }`.

#### 4.3.2. `public.comic_submit_import(p_import_id uuid, p_request_key text) returns jsonb`

Роль: `operator`, только владелец импорта.

1. Заблокировать работу (через импорт), затем импорт `FOR UPDATE`. Импорт не найден → `NOT_FOUND`; `imported_by <> v_uid` → `FORBIDDEN_OWNERSHIP`.
2. Статус импорта должен быть `'staged'`, иначе `INVALID_STATE`.
3. Проверить полноту: у каждой главы есть источник `licensed_hosted` (`language='ru'`) и контент (страницы или текст); для каждого используемого источника есть право `hosting`; есть право `translation` с `language='ru'`; есть право `metadata`; все `allowed_chapter_keys` существуют в импорте; все права заполнены по 4.3.1. Нарушение → `MANIFEST_INVALID` с `DETAIL`.
4. `import.status='submitted'`, `submitted_at=now()`; `comic_works.publication_status='pending_verification'` (при статусе `draft` / `pending_verification`; если работа внезапно `approved` → `WORK_LIVE_EDIT_FORBIDDEN`); `published_at=NULL`.
5. Событие `import_submitted`.

Возвращает: `{ "import_id": uuid, "work_id": uuid, "status": "submitted", "request_key": text, "deduped": bool }`.

#### 4.3.3. `public.comic_review_metadata(p_import_id uuid, p_decision text, p_patch jsonb, p_reason text, p_request_key text) returns jsonb`

Роль: `rights_reviewer`. Самоодобрение запрещено.

1. Заблокировать работу (через импорт), затем импорт `FOR UPDATE`; импорт не найден → `NOT_FOUND`; `import.imported_by = v_uid` → `SELF_REVIEW_FORBIDDEN`; `import.status <> 'submitted'` → `INVALID_STATE`.
2. `p_decision` ∈ {`approve`, `reject`, `needs_review`}; `p_patch` — объект с ключами только из allowlist: `title_ru`, `description_ru`, `kind`, `publication_year`, `publishing_status`, `country_code`, `genres`, `title_ru_status`, `content_rating_status`, `content_rating_source`, `content_rating_evidence_url`, `cover_url`; иначе `INVALID_ARGUMENT`.
3. `approve`:
   - итоговое `title_ru` непустое (1..300) и содержит кириллицу (`[А-Яа-яЁё]`);
   - итоговый `title_ru_status` ∈ {`editorially_verified`, `source_verified`}; если `p_patch` не задаёт статус, ставится `editorially_verified`;
   - `content_rating_status = 'verified_non_adult'`, `is_adult = false`; `content_rating_source` (по умолчанию `'editorial_review'`) соответствует `^[a-z][a-z0-9_]{1,31}$`; `content_rating_checked_at = now()`; `content_rating_evidence_url` — https или NULL;
   - `kind` ≠ `'unknown'`; `cover_url` — https или NULL;
   - устанавливаются: поля работы из `p_patch`, `metadata_review_status='approved'`, `title_ru_status`, `content_rating_*`; событие `metadata_approved`.
4. `reject`: `p_reason` обязателен, `char_length(btrim(p_reason)) BETWEEN 8 AND 500`; `metadata_review_status='rejected'`; `comic_works.publication_status='rejected'`, `published_at=NULL`; все главы работы → `availability='hidden'`; событие `metadata_rejected`.
5. `needs_review`: `p_reason` обязателен (8..500); `metadata_review_status='needs_review'`; поля работы из `p_patch` применяются; событие `metadata_needs_review`.
6. `p_reason` (если передан) ≤ 500; для `approve` может быть NULL.

Возвращает: `{ "import_id": uuid, "work_id": uuid, "decision": text, "metadata_review_status": text, "request_key": text, "deduped": bool }`.

#### 4.3.4. `public.comic_review_rights(p_right_id uuid, p_decision text, p_patch jsonb, p_reason text, p_request_key text) returns jsonb`

Роль: `rights_reviewer`. Самоодобрение запрещено. Не одобряет условия источника автоматически.

1. Определить `work_id` права; заблокировать работу, затем импорт (`FOR UPDATE`), затем само право `FOR UPDATE` со свежим чтением. Право не найдено → `NOT_FOUND`; `import_id IS NULL` → `LEGACY_RIGHT`; `import.imported_by = v_uid` → `SELF_REVIEW_FORBIDDEN`; `import.status <> 'submitted'` → `INVALID_STATE`.
2. `comic_rights.status` должен быть `'pending_review'`; иначе `ALREADY_REVIEWED` (при другом `request_key`).
3. `p_decision` ∈ {`approve`, `reject`}; `p_patch` — только ключи `rights_holder`, `legal_basis`, `evidence_ref`, `valid_from`, `valid_until`, `territories`, `chapters_all`, `allowed_chapter_keys`, `language`, `notes_internal`. `permission`, `reading_source_id`, `import_id`, `work_id` не изменяются.
4. Итоговые значения проверяются так же, как в 4.3.1 (поля, территории, главы, язык). Дополнительно:
   - для `hosting`: источник существует, `reading_mode='licensed_hosted'`, `language='ru'`, `comic_reading_sources.terms_url` непустой (но `terms_review_status` не меняется — см. 4.3.5);
   - для `translation`: `language='ru'`, `reading_source_id IS NULL`, `chapters_all` или перечисленные главы принадлежат работе и импорту;
   - для `metadata` / `cover`: `reading_source_id IS NULL`.
5. `approve`: `status='approved'`, `reviewed_by='user:' || v_uid::text`, `reviewed_at=now()`, применение `p_patch`, `notes_internal` (≤ 4000). Событие `rights_approved` (`work_id`, `entity_id=right_id`, `details`: `{permission, reading_source_id, territories, chapters_all, valid_until}`; `evidence_ref` / `legal_basis` в события не дублируются).
6. `reject`: `p_reason` обязателен, 8..500; `status='rejected'`, `reviewed_by`, `reviewed_at`; событие `rights_rejected`.

Возвращает: `{ "right_id": uuid, "work_id": uuid, "permission": text, "status": text, "decision": text, "request_key": text, "deduped": bool }`.

#### 4.3.5. `public.comic_review_source_terms(p_source_id uuid, p_decision text, p_terms_url text, p_reason text, p_request_key text) returns jsonb`

Роль: `rights_reviewer`. Отдельное решение и отдельное доказательство для условий источника; одобрение `hosting`-права не меняет `terms_review_status`.

1. Заблокировать работу источника, затем источник `FOR UPDATE` и связанный импорт (по последнему не-rejected импорту, в котором источник зарегистрирован в `comic_pipeline_import_items`; если импорт не найден → `LEGACY_RIGHT`). Проверка самоодобрения: `import.imported_by = v_uid` → `SELF_REVIEW_FORBIDDEN`. Импорт должен быть `submitted`.
2. Источник: `reading_mode='licensed_hosted'`, `language='ru'`, иначе `FORBIDDEN`.
3. `p_decision` ∈ {`approve`, `reject`}; `p_terms_url` — https, 1..500 (обязателен при `approve`; при `reject` может быть NULL).
4. `approve`: `terms_url = p_terms_url`, `terms_review_status='approved'`, `terms_checked_at=now()`, `terms_reviewed_by='user:' || v_uid::text`, `is_active=true`; событие `source_terms_approved` (`entity_type='source'`, `entity_id=source_id`).
5. `reject`: `p_reason` обязателен (8..500); `terms_review_status='rejected'`, `terms_reviewed_by`, `terms_checked_at=now()`, `is_active=false`; событие `source_terms_rejected`.

Возвращает: `{ "source_id": uuid, "work_id": uuid, "terms_review_status": text, "decision": text, "request_key": text, "deduped": bool }`.

#### 4.3.6. `public.comic_reject_import(p_import_id uuid, p_reason text, p_request_key text) returns jsonb`

Роль: `rights_reviewer`.

1. Заблокировать работу, импорт `FOR UPDATE`; импорт не найден → `NOT_FOUND`; `imported_by = v_uid` → `SELF_REVIEW_FORBIDDEN`; статус `staged` или `submitted`, иначе `INVALID_STATE`.
2. `p_reason`: 8..500.
3. Все права импорта со статусом `pending_review` → `rejected` (`reviewed_by='user:' || v_uid::text`, `reviewed_at=now()`). Уже одобренные права не меняются.
4. Импорт → `rejected`, `rejected_by=v_uid`, `rejected_at=now()`, `rejection_reason=p_reason`.
5. Работа, если она не `approved`: `publication_status='rejected'`, `metadata_review_status='rejected'`, `published_at=NULL`; все главы → `hidden`.
6. Все pending-верификации по главам импорта → `cancelled` (событие `verification_cancelled` на каждую) — отзыв прав до верификации останавливает проверку.
7. Событие `import_rejected`.

Возвращает: `{ "import_id": uuid, "work_id": uuid, "status": "rejected", "request_key": text, "deduped": bool }`.

**Часть 2 — верификация страниц, текст, публикация, отзыв права и снятие публикации (4.3.7–4.3.11).**

#### 4.3.7. `public.comic_request_page_verification(p_chapter_id uuid, p_request_key text) returns jsonb`

Роль: `operator`, только владелец импорта. Создаёт pending-запрос на проверку страниц (изображений) главы. Сами файлы ещё не проверены — только фиксируется ожидание из БД.

1. Найти главу (`NOT_FOUND`). Определить импорт по `comic_pipeline_import_items` (`item_kind='chapter'`, `entity_id = p_chapter_id`) среди импортов со статусом `'submitted'`; если таких несколько — последний по `imported_at DESC, id DESC`. Если строка импорта есть, но статус не `submitted` → `INVALID_STATE`; если глава не привязана ни к одному импорту → `NOT_FOUND`. Заблокировать работу, затем импорт `FOR UPDATE`. `import.imported_by <> v_uid` → `FORBIDDEN_OWNERSHIP`.
2. Работа уже `approved` → `WORK_LIVE_EDIT_FORBIDDEN` (опубликованный контент не перепроверяется).
3. Глава в манифесте этого импорта (`chapters[].chapter_key = item_key`) должна иметь `content_kind='images'` и `pages` 1..5000. Для текстовой главы → `INVALID_STATE` (используйте `comic_register_text`).
4. Гейты (действующее право — определение из 3.4; «покрывает главу» — `chapters_all` или `chapter_key` в `allowed_chapter_keys` того же импорта, что и право):
   - есть действующее одобренное право `hosting` для `chapter.reading_source_id`, покрывающее главу;
   - есть действующее одобренное право `translation` с `language='ru'`, покрывающее главу.
   Нет → `GATE_FAILED`, `DETAIL`: `hosting_right_missing` / `translation_right_missing`. (Статус `terms_review_status` источника здесь не обязателен — он проверяется при публикации.)
5. Проверить существующие запросы по главе:
   - есть `pending` → вернуть его `{verification_request_id, chapter_id, import_id, status: "pending", reused: true, request_key, deduped: false}` без создания новой строки и без события (это же — путь возобновления после сбоя верификатора);
   - последний запрос `confirmed` и страницы главы зарегистрированы → вернуть `{…, status: "confirmed", reused: true, …}`;
   - последний `rejected` / `cancelled` → можно создать новый `pending`. Исправленные файлы загружаются заново по тем же путям, если путь свободен (прежняя загрузка не оставила объект); если объект по пути уже занят повреждённой/незавершённой загрузкой — нужна новая версия импорта (новый `import_id` → новые пути, см. 7.2). Зарегистрированные страницы не заменяются никогда.
6. Снимок `expected` (только из БД): `{chapter_id, work_id, import_id, chapter_key, pages: [{page_number, storage_path, sha256, width, height, format, byte_size}]}`, отсортированный по `page_number`; источник — `comic_pipeline_import_items` (`item_kind='page'`, `item_key = chapter_key || ':p' || page_number`). Все страницы манифеста должны присутствовать, нумерация 1..N без пропусков → иначе `MANIFEST_INVALID` («неполный набор страниц» не проходит ещё на stage/submit, проверка дублируется здесь).
7. Вставить `comic_pipeline_verification_requests` (`chapter_id, import_id, content_kind='images', status='pending', requested_by=v_uid, request_key, expected`). Гонка двух одновременных запросов: нарушение частичного уникального индекса перехватывается и возвращается `reused: true` с существующим pending.
8. Событие `verification_requested` (`entity_type='verification'`, `entity_id=verification.id`, `work_id`, `request_key`, `to_state`: `{status:"pending", chapter_id, pages: N}`).

Возвращает: `{ "verification_request_id": uuid, "chapter_id": uuid, "import_id": uuid, "status": "pending"|"confirmed", "reused": bool, "request_key": text, "deduped": bool }`.

#### 4.3.8. `public.comic_register_text(p_chapter_id uuid, p_content text, p_format text, p_request_key text) returns jsonb`

Роль: `operator`, только владелец импорта. Текст хранится в `comic_chapter_texts` через эту RPC (не через Storage). Публичная запись появляется только после всех проверок.

1. Найти главу (`NOT_FOUND`), определить импорт (как в 4.3.7, статус `submitted`; `INVALID_STATE` / `NOT_FOUND`), заблокировать работу → импорт → главу `FOR UPDATE`. `imported_by <> v_uid` → `FORBIDDEN_OWNERSHIP`. Работа `approved` → `WORK_LIVE_EDIT_FORBIDDEN`.
2. Глава в манифесте должна иметь `content_kind='text'` с дескриптором `text = {format, sha256}`; для главы с изображениями → `INVALID_STATE`.
3. Вход: `p_content IS NOT NULL`; `octet_length(p_content) <= 8000000` (грубая защита до нормализации); `p_format` ∈ {`markdown`, `plain`} и равен `text.format` из манифеста; иначе `INVALID_ARGUMENT`. Строгий UTF-8: сервер PostgreSQL отвергает невалидные UTF-8 последовательности на уровне протокола/типа `text`; дополнительно RPC отвергает NUL-байт (`U+0000`) и недопустимые управляющие символы (см. шаг 4).
4. Нормализация (в этом порядке, в SQL над `text`):
   1. удалить ведущий BOM `U+FEFF` (только в начале строки);
   2. заменить `\r\n` → `\n`, затем оставшиеся `\r` → `\n`;
   3. убрать завершающие переводы строк: `regexp_replace(v, E'\n+$', '')`;
   4. добавить ровно один завершающий `\n`: `v := v || E'\n'`;
   5. `char_length(btrim(v)) BETWEEN 1 AND 2000000`, иначе `INVALID_ARGUMENT` (пустой/пробельный текст или превышен лимит);
   6. запрещены управляющие символы `U+0000..U+0008`, `U+000B`, `U+000C`, `U+000E..U+001F`, `U+007F` (табуляция и перевод строки допустимы); иначе `INVALID_ARGUMENT`.
5. `v_sha := encode(sha256(convert_to(v, 'UTF8')), 'hex')` — SHA-256 считается в БД по **фактически записываемому** нормализованному тексту. Если `v_sha <> text.sha256` из манифеста → `CONTENT_REJECTED` (ничего не записывается, транзакция откатывается целиком вместе со строкой реестра запросов).
6. Гейты: действующее одобренное право `hosting` для источника главы, покрывающее главу, и действующее одобренное право `translation` (`language='ru'`), покрывающее главу; иначе `GATE_FAILED` с `DETAIL` (`hosting_right_missing` / `translation_right_missing`).
7. Если для главы уже есть строка в `comic_chapter_texts` → `CONTENT_LOCKED` (замена/повторная загрузка зарегистрированного текста запрещена; нужен новый импорт/новая версия). Гонка двух регистраций: нарушение UNIQUE `(chapter_id)` → `CONTENT_LOCKED`.
8. Вставка в `comic_chapter_texts`: `chapter_id`, `language='ru'`, `format=p_format`, `content=v`, `content_sha256=v_sha`, `char_count=char_length(v)` (колонки `content_sha256` и `char_count` добавляет миграция 2; для legacy-строк они NULL). Обновить `comic_pipeline_import_items` (`item_kind='text'`, `item_key = chapter_key || ':text'`): `entity_id = text_id`, `data.char_count`.
9. Событие `text_registered` (`entity_type='content'`, `entity_id=text_id`, `work_id`, `to_state`: `{chapter_id, format, sha256, char_count}`); в событии и ответе хэш — вычисленный БД, а не присланный клиентом.

Возвращает: `{ "text_id": uuid, "chapter_id": uuid, "format": text, "sha256": text, "char_count": int, "request_key": text, "deduped": bool }`.

#### 4.3.9. `public.comic_publish(p_work_id uuid, p_request_key text) returns jsonb`

Роль: `publisher`. Единственная функция, выставляющая `publication_status='approved'` и `availability='public'`. Ничего не публикует «по умолчанию»: каждая глава проходит гейты индивидуально; главы с непройденными гейтами остаются `hidden`.

1. Заблокировать работу `FOR UPDATE` (`NOT_FOUND`). `publication_status='approved'` → `ALREADY_PUBLISHED`. Допустимые исходные состояния: `draft`, `pending_verification`, `rejected`, `expired` (повторная публикация после нового одобрения прав — явное решение publisher).
2. Заблокировать в детерминированном порядке (см. 4.1): последний `submitted` импорт работы, затем строки `comic_rights`, `comic_chapters`, `comic_reading_sources` работы по `id ASC` `FOR UPDATE` и перечитать их.
3. Гейты уровня работы (все обязательны; при провале — `GATE_FAILED`, `DETAIL` — массив кодов):
   - `metadata_right_missing` — нет действующего одобренного права `metadata` (work-level, территории покрывают `RU` или `WORLDWIDE`, срок действует);
   - `metadata_review_pending` — `metadata_review_status <> 'approved'`, либо `title_ru_status` не из {`source_verified`, `editorially_verified`}, либо пустой `title_ru`;
   - `title_ru_invalid` — в `title_ru` нет кириллицы;
   - `adult_not_allowed` — `is_adult = true`;
   - `rating_not_verified` — `content_rating_status <> 'verified_non_adult'` или не заполнены `content_rating_source` / `content_rating_checked_at`;
   - `translation_right_missing` — нет действующего одобренного права `translation` с `language='ru'`.
   Право `cover` не обязательно: без него обложка просто скрыта (раздел 5).
4. Гейты каждой главы (глава публикуется, только если пройдены все; иначе остаётся `hidden`, причина попадает в `DETAIL` / ответ):
   - `chapter_date_missing_or_future` — `published_at IS NULL` или `published_at > current_date`;
   - `source_not_hosted` / `source_language_not_ru` — источник не `licensed_hosted` или его язык не `ru`;
   - `source_terms_not_approved` — `terms_review_status <> 'approved'` или не заполнены `terms_url`, `terms_checked_at`, `terms_reviewed_by`, либо `is_active = false`;
   - `hosting_right_missing` — нет действующего одобренного права `hosting` этого источника, покрывающего главу;
   - `translation_right_missing` — нет действующего одобренного права `translation` (`language='ru'`), покрывающего главу;
   - `content_not_verified` — для главы с изображениями: нет `confirmed` верификации или зарегистрированный набор `comic_chapter_pages` не совпадает с `expected` (номера 1..N, пути, `checksum_sha256`, `byte_size`, формат); для текстовой главы: нет строки `comic_chapter_texts` или её `content_sha256` не совпадает с манифестом;
   - `chapter_kind_unsupported` — `reading_mode` не `licensed_hosted` (устаревшие режимы не публикуются новым контуром).
5. Если нет ни одной главы, прошедшей все гейты → `GATE_FAILED` (`DETAIL`: `no_publishable_chapters` + коды по главам); состояние не меняется.
6. Изменения (одной транзакцией):
   - `comic_works`: `publication_status='approved'`, `published_at = now()`;
   - каждой прошедшей гейты главе: `availability='public'`; непрошедшие остаются `hidden`;
   - событие `work_published` (`entity_type='publication'`, `entity_id=p_work_id`, `from_state`: `{publication_status}`, `to_state`: `{publication_status:"approved", published_chapters:[uuid], hidden_chapters:[uuid]}`).
7. Права и условия источников не изменяются: публикация ничего не «одобряет» за reviewer.

Возвращает: `{ "work_id": uuid, "publication_status": "approved", "published_at": timestamptz, "published_chapters": [uuid], "hidden_chapters": [uuid], "skipped": [{"chapter_id": uuid, "gates": [text]}], "request_key": text, "deduped": bool }`.

#### 4.3.10. `public.comic_revoke_right(p_right_id uuid, p_reason text, p_request_key text) returns jsonb`

Роль: `rights_reviewer` или `publisher`. Немедленный ручной отзыв права; матрица последствий — 3.5. Не ждёт планировщика.

1. Прочитать право (`NOT_FOUND`). `import_id IS NULL` → `LEGACY_RIGHT` (legacy-права не отзываются через pipeline-RPC). Заблокировать работу права, затем импорт, затем право `FOR UPDATE` с перечитыванием. `import.imported_by = v_uid` → `SELF_REVIEW_FORBIDDEN`.
2. `comic_rights.status` должен быть `'approved'` (отзыв уже отозванного/истёкшего/pending → `INVALID_STATE`). `p_reason`: `char_length(btrim(p_reason)) BETWEEN 8 AND 500`, иначе `INVALID_ARGUMENT`.
3. Перевести право: `status='rejected'`, `reviewed_at=now()`, `reviewed_by='user:' || v_uid::text`; поля договора (`rights_holder`, `legal_basis`, `evidence_ref`, срок, территории, объём) не стираются — они остаются доказательством для аудита. Дата/автор отзыва фиксируются в событии (актор, `reason`).
4. Применить матрицу 3.5 общей внутренней процедурой `comics_internal.apply_right_loss(p_work_id, p_right_id, p_new_status => 'rejected', p_actor_*, p_request_key, p_reason)` (та же процедура вызывается из `comic_sync_expiry` с `p_new_status => 'expired'`):
   - `metadata` или `translation`: если работа `approved` — полное снятие: `publication_status='rejected'`, `published_at=NULL`, все главы работы `availability='hidden'`; событие `publication_withdrawn`;
   - `cover`: публикация не меняется, обложка исчезает из view автоматически (5.1);
   - `hosting`: скрыть покрываемые правом главы источника (`availability='hidden'`; при `chapters_all` — все главы источника). Затем проверить, осталась ли у работы хотя бы одна глава с полным действующим покрытием `hosting` (её источника) + `translation`; если нет и работа `approved` — полное снятие (как выше). Если работа не `approved` — только скрытие глав;
   - `chapter_link` / `embed`: вне MVP — скрыть главы этого источника с соответствующей главой/режимом (как `hosting`, без права на новый контент).
5. Событие `right_revoked` (`entity_type='right'`, `entity_id=p_right_id`, `work_id`, `from_state`: `{status:"approved"}`, `to_state`: `{status:"rejected", withdrawn: bool, hidden_chapters:[uuid]}`, `reason=p_reason`, `details`: `{permission, reading_source_id}`). Если произошло полное снятие — дополнительно событие `publication_withdrawn` (`entity_type='publication'`, `entity_id=work_id`, тот же `request_key`, `reason=p_reason`).

Возвращает: `{ "right_id": uuid, "work_id": uuid, "permission": text, "status": "rejected", "withdrawn": bool, "hidden_chapters": [uuid], "request_key": text, "deduped": bool }`.

#### 4.3.11. `public.comic_withdraw_publication(p_work_id uuid, p_reason text, p_request_key text) returns jsonb`

Роль: `publisher`. Ручное снятие публикации без изменения статусов прав (права остаются `approved`; повторная публикация возможна только новым явным `comic_publish` при прохождении всех гейтов).

1. Заблокировать работу `FOR UPDATE` (`NOT_FOUND`). `publication_status <> 'approved'` → `NOT_PUBLISHED`. `p_reason`: 8..500, иначе `INVALID_ARGUMENT`.
2. `comic_works`: `publication_status='rejected'`, `published_at=NULL`; все главы работы → `availability='hidden'`. Права, условия источников и контент не изменяются.
3. Событие `publication_withdrawn` (`entity_type='publication'`, `entity_id=p_work_id`, `from_state`: `{publication_status:"approved"}`, `to_state`: `{publication_status:"rejected", hidden_chapters: N}`, `reason=p_reason`, `details`: `{trigger:"manual_withdraw"}`).

Возвращает: `{ "work_id": uuid, "publication_status": "rejected", "hidden_chapters": [uuid], "request_key": text, "deduped": bool }`.

### 4.4. Read-only RPC для CLI и `/admin/comics`

Состояние не меняют, `request_key` не требуют. Размещение и права — как у пользовательских RPC: `public`, `SECURITY DEFINER`, `SET search_path`, `REVOKE ALL … FROM PUBLIC, anon, service_role; GRANT EXECUTE … TO authenticated`; внутри — те же проверки `auth.uid()` и роли по `comic_pipeline_actors`. Нужны, чтобы CLI и админка оставались тонкими и не читали таблицы напрямую.

| Функция | Кто | Что возвращает |
|---|---|---|
| `public.comic_pipeline_whoami() returns jsonb` | любой аутентифицированный | `{user_id, roles: [text], display_names: {role: text}}` — только собственные активные роли; нет ролей → пустые массивы (не ошибка) |
| `public.comic_import_view(p_import_id uuid) returns jsonb` | `operator` (только свой импорт), `rights_reviewer`, `publisher` | Полная карточка импорта: `import` (id, work_id, import_key, status, imported_by, imported_at, submitted_at, rejected_at, rejection_reason, manifest_sha256); `work` (метаданные, статусы, `published_at`, `cover_url`); `sources` (`source_id`, `source_name`, `reading_mode`, `language`, `terms_url`, `terms_review_status`, `terms_checked_at`, `terms_reviewed_by`, `is_active`); `chapters` (`chapter_id`, `chapter_key`, `source_id`, `chapter_number_text`, `title_ru`, `published_at`, `availability`, `content_kind`, `content_registered`, `verification`: `{id,status,rejection_code}` или NULL); `rights` (все поля права, включая `rights_holder`, `legal_basis`, `evidence_ref`, `territories`, `chapters_all`, `allowed_chapter_keys`, `language`, `notes_internal`, `reviewed_by`, `reviewed_at`); `pages` (плана загрузки: `chapter_key`, `page_number`, `storage_path`, `sha256`, `width`, `height`, `format`, `byte_size`). Чужой импорт для `operator` → `FORBIDDEN_OWNERSHIP` |
| `public.comic_pipeline_queue(p_filter text DEFAULT 'review', p_limit int DEFAULT 50) returns jsonb` | `rights_reviewer`, `publisher` | `{items:[{work_id, import_id, slug, title_ru, import_status, publication_status, metadata_review_status, rights_pending, rights_approved, rights_rejected, terms_pending, chapters_verified, chapters_pending, chapters_total, updated_at}], total}`. `p_filter` ∈ {`review` (импорты `submitted`), `published`, `all`}; `p_limit` 1..200 |
| `public.comic_pipeline_audit(p_work_id uuid, p_limit int DEFAULT 100) returns jsonb` | `rights_reviewer`, `publisher` | `{events:[{id, entity_type, entity_id, action, actor_key, actor_role, actor_display, request_key, from_state, to_state, reason, details, created_at}]}`, новые сверху; `p_limit` 1..200 |

`comic_import_view` для `operator` отдаёт только его импорты; reviewer и publisher видят все импорты (включая `staged` и `rejected` — для аудита). `comic_pipeline_queue` и `comic_pipeline_audit` для `operator` → `ROLE_REQUIRED`.

---

## 5. Публичные view, cover-гейт и выдача страниц

### 5.1. Общие правила публичных view

Публичных view комиксов 13: `comic_public_works`, `comic_public_catalog`, `comic_public_chapters`, `comic_public_hosted_chapters`, `comic_public_chapter_pages`, `comic_public_chapter_texts`, `comic_public_relations`, `comic_public_adaptations`, `comic_public_aliases`, `comic_public_credits`, `comic_public_genre_counts`, `comic_public_kind_counts`, `comic_public_volumes`. Админские view (`comic_metadata_moderation_queue`, `comic_announcement_admin_queue`) публичными не являются и в этом разделе не меняются.

Инварианты (проверяются тестами PGlite и Local Supabase):

- владелец `postgres`, `security_invoker=false`, `security_barrier=true`; колонки, их типы и порядок не меняются; `GRANT SELECT` для `anon` и `authenticated` сохраняется (пересоздание view в миграции сопровождается восстановлением `reloptions` и грантов);
- никаких секретных или внутренних полей в публичных view: не выводятся `evidence_ref`, `legal_basis`, `rights_holder`, `notes_internal`, `reviewed_by`, `reviewed_at`, `import_id`, `storage_path`, `request_key`;
- гейты вычисляются на каждом `SELECT`; материализованных view и кеша поверх них нет; HTTP-ответы, построенные на этих view, отдаются с `Cache-Control: private, no-store` (`lib/comics/data.ts`: `COMICS_CACHE_CONTROL` не должен допускать публичный/ISR-кеш для страниц, где считаются гейты);
- все проверки fail-closed: `NULL` в сроке, территории или покрытии = «право не действует».

**Канонический предикат «право действует для РФ»** (используется во всех view; вынесен в текст один раз, в SQL дублируется с явными именами псевдонимов):

```sql
r.work_id = w.id
and r.status = 'approved'
and r.evidence_ref is not null and btrim(r.evidence_ref) <> ''
and r.reviewed_by is not null and btrim(r.reviewed_by) <> ''
and r.reviewed_at is not null
and (r.valid_from is null or r.valid_from <= current_date)
and r.valid_until is not null and r.valid_until >= current_date
and r.territories is not null
and ('RU' = any(r.territories) or 'WORLDWIDE' = any(r.territories))
```

Отличия от текущих view (миграция 2): выражение `valid_until IS NULL OR valid_until >= current_date` заменяется на `valid_until IS NOT NULL AND valid_until >= current_date` (право без срока больше не «вечное»; для legacy-строк без срока — fail-closed), добавляется проверка `territories`. Условия `r.permission`, `r.reading_source_id` и `r.language` в каждом `EXISTS` сохраняются как в текущих определениях (для `metadata`/`cover` — `reading_source_id IS NULL`; для `hosting` — `reading_source_id = s.id`; для `translation` — `reading_source_id IS NULL AND language='ru'`) и дополняются каноническим предикатом. Оба изменения ужесточают гейт и являются намеренными (ADR-005).

**Предикат «право покрывает главу»** (`c` — строка `comic_chapters`):

```sql
r.chapters_all
or exists (
  select 1 from comic_pipeline_import_items ii
  where ii.import_id = r.import_id
    and ii.item_kind = 'chapter'
    and ii.entity_id = c.id
    and ii.item_key = any(r.allowed_chapter_keys)
)
```

Для `translation` дополнительно `r.reading_source_id IS NULL AND r.language = 'ru'`; для `hosting` — `r.reading_source_id = s.id` (источник главы). Права без `import_id` с `chapters_all=false` не покрывают ни одной главы.

### 5.2. Гейт уровня работы (`metadata` и `cover`)

`comic_public_works` (базовая view; остальные читают её или повторяют её гейт):

- `WHERE` без изменений по составу условий публикации (`publication_status='approved'`, `published_at IS NOT NULL AND published_at <= now()`, `title_ru` непустой, `title_ru_status` ∈ {`source_verified`, `editorially_verified`}, `is_adult=false`, `content_rating_status='verified_non_adult'`, `metadata_review_status='approved'`), но `EXISTS`-подзапрос права `metadata` переводится на канонический предикат 5.1 (добавляются `valid_until IS NOT NULL` и `territories`).
- `cover_url`: `CASE WHEN EXISTS (право `cover` с каноническим предикатом 5.1) THEN cover_url ELSE NULL END`. Для `cover` покрытие глав не проверяется (`chapters_all` не требуется), это work-level право.

**Cover-гейт — отдельный контур** (сводка):

| Ситуация с правом `cover` | `cover_url` во view | Метаданные (`metadata` действует) | Публикация/чтение |
|---|---|---|---|
| `approved`, срок действует, территории покрывают РФ | ссылка | видны | доступны |
| нет права / `pending_review` / `rejected` | `NULL` | видны | доступны |
| `expired` или `valid_until < current_date` | `NULL` | видны | доступны |
| `valid_until IS NULL` или территории не покрывают РФ | `NULL` | видны | доступны |
| `metadata` отозван или истёк | работа скрыта целиком | скрыты | недоступны |
| `cover` отозван вручную (`comic_revoke_right`) | `NULL` сразу | видны | доступны |

`cover` не обязателен для `comic_publish` и не влияет на `published_at`.

Производные view:

- `comic_public_catalog` и `comic_public_relations` читают `cover_url`, `title_ru` и `slug` из `comic_public_works` — наследуют оба гейта; в миграции проверяется, что они не читают `cover_url` напрямую из `comic_works`.
- `comic_public_adaptations`, `comic_public_aliases`, `comic_public_credits`, `comic_public_genre_counts`, `comic_public_kind_counts` джойнятся к `comic_public_works` — наследуют гейт работы без изменений определений.
- `comic_public_volumes` содержит собственный inline-гейт работы (не джойнится к `comic_public_works`) — его `EXISTS` по `metadata` приводится к каноническому предикату 5.1.

### 5.3. Hosted-view: главы, страницы, тексты (`licensed_hosted`)

Меняются `comic_public_hosted_chapters`, `comic_public_chapter_pages`, `comic_public_chapter_texts`. `comic_public_chapters` остаётся view legacy-режимов (`external_link` / `permitted_embed`): его `EXISTS` по `metadata`, `chapter_link` и `embed` также переводятся на канонический предикат 5.1 (территории + обязательный `valid_until`), новых источников и глав новый контур туда не добавляет.

Общий гейт hosted-view (дополнительно к гейту работы 5.2):

1. работа: `publication_status='approved'`, `published_at IS NOT NULL AND published_at <= now()`, metadata-право по 5.1, метаданные одобрены (`metadata_review_status='approved'`; `title_ru`, `title_ru_status`, `is_adult=false`, `content_rating_status='verified_non_adult'`);
2. глава: `availability='public'`, `language='ru'`, `published_at IS NOT NULL AND published_at <= current_date` (условие «пустая дата пропускает» убирается: будущие и пустые даты скрыты);
3. источник: `is_active=true`, `language='ru'`, `reading_mode='licensed_hosted'`, `terms_review_status='approved'`, заполнены `terms_url`, `terms_checked_at`, `terms_reviewed_by`;
4. право `hosting`: `EXISTS` по каноническому предикату 5.1 для `r.reading_source_id = s.id` **и** покрытие главы по 5.1;
5. право `translation`: `EXISTS` по каноническому предикату 5.1 с `r.reading_source_id IS NULL AND r.language='ru'` **и** покрытие главы по 5.1 (отдельное основание на RU-перевод; без него hosted-контент не показывается, даже если `hosting` одобрен);
6. контент: хотя бы одна зарегистрированная строка контента главы; для глав с изображениями — число строк `comic_chapter_pages` равно `c.page_count` и `c.page_count > 0`; для текстовых — существует строка `comic_chapter_texts` с `language='ru'` и `char_length(btrim(content)) > 0`.

Особенности по view:

- `comic_public_hosted_chapters`: те же колонки и вычисления (`page_count`, `content_type`, `word_count`); добавляются условия 1–6. `reading_url` остаётся `NULL`, `reading_mode='licensed_hosted'`.
- `comic_public_chapter_pages`: условия 1–6 + строка `p`; колонки без изменений (`storage_path` не выводится, есть только `id`, `chapter_id`, `work_id`, `page_number`, `width`, `height`, `format`, `byte_size`, `checksum_sha256`). Публичный `id` страницы — единственный идентификатор, который клиент передаёт в streaming-proxy (5.5).
- `comic_public_chapter_texts`: условия 1–6 + `t.language='ru'` и `char_length(btrim(t.content)) > 0`; колонки без изменений (`updated_at`, `char_count`, `word_count`, `content`). Текст отдаётся только этой view; Storage для текстов не используется.

Проверка «право действует» выполняется на каждом чтении, поэтому отзыв, истечение срока (даже до запуска `comic_sync_expiry`), смена территории или покрытия глав закрывают выдачу немедленно.

### 5.4. Чтение на стороне Reader

- Страницы `/comics/[slug]` и `/comics/[slug]/[chapter]` читают только публичные view (через серверный Supabase-клиент), без кеша гейтов.
- Список глав для чтения строится по `comic_public_hosted_chapters`; legacy-главы `external_link` / `permitted_embed` продолжают приходить из `comic_public_chapters` без изменений поведения.
- Fallback на не-RU контент запрещён: если главы нет в `comic_public_hosted_chapters` (или `comic_public_chapters` для legacy-режимов), читатель получает 404/пустое состояние, а не другой язык или источник.

### 5.5. Выдача страниц: streaming-proxy `GET /api/comics/pages/[page]`

Текущая реализация (307-редирект на signed URL с TTL 120 с) заменяется серверным streaming-proxy. Signed URL в новом контуре не выдаются нигде (ни в route, ни в CLI, ни в админке).

Алгоритм обработки запроса (`page` — публичный `comic_public_chapter_pages.id`):

1. Формат `page` — UUID; иначе `404` (без обращения к БД). Сегмент маршрута `[page]` (параметр Next) — единственный вход.
2. Route объявляет `export const dynamic = 'force-dynamic'`, `revalidate = 0`, `fetchCache = 'force-no-store'`.
3. Запрос к публичной view `comic_public_chapter_pages` с фильтром `id = page` (клиент anon, без cookie и без service-ключа). Нет строки → `404` с `Cache-Control: private, no-store`. Этот шаг на каждом запросе заново проверяет публикацию, срок права, территорию, покрытие главы, `published_at` главы и условия источника.
4. Только после попадания во view серверный код (service_role, ключ только в процессе сервера) читает `comic_chapter_pages.storage_path` (и `format`, `byte_size`) по тому же `id`. Если строки внезапно нет → `404`.
5. Route скачивает объект из приватного bucket `comic-pages` по `storage_path` и **стримит** тело ответа (`ReadableStream` из `fetch` Storage API) без буферизации всего файла в памяти.
6. Заголовки ответа `200`: `Content-Type` по `format` (`image/png`, `image/jpeg`, `image/webp`, `image/avif`), `Content-Length` = `byte_size` (если Storage вернул длину), `Cache-Control: private, no-store, max-age=0`, `X-Content-Type-Options: nosniff`, `Content-Disposition: inline`. `storage_path`, подписанные URL, `ETag` и редиректы не возвращаются.
7. Ошибки: нет строки во view → `404`; объект отсутствует в Storage → `404`; ошибка/таймаут Storage → `502` (таймаут — `503`); повторная попытка клиента снова проходит шаги 3–5. Отрицательные ответы тоже не кешируются.
8. После отзыва права или истечения срока следующий запрос той же ранее открытой страницы получает `404` (строка исчезла из view на шаге 3), даже если объект физически ещё лежит в Storage до очистки. Уже сохранённые браузером копии — вне контроля сервера и не являются гарантией.
9. Никакого кеша CDN/ISR/Next Data Cache на маршруте: ни для 200, ни для 404; `Vary` не требуется, так как кеш запрещён.

Контрактные проверки (Local Supabase Integration + Playwright с моками): 200 с корректными заголовками; 404 для скрытой/неопубликованной страницы; 404 сразу после `comic_revoke_right` и после наступления `valid_until + 1 день`; отсутствие `Location` и отсутствие `storage_path`/signed-URL в теле и заголовках; корректный `Content-Type` для каждого формата.

---

## 6. Внутренние функции и фоновые процессы

Все функции `comics_internal` — владелец `postgres`, `SECURITY DEFINER`, `SET search_path = public, pg_temp`; схема закрыта (`REVOKE USAGE/CREATE` у `public`, `anon`, `authenticated`); `EXECUTE` получает только `service_role` (кроме `emit_event` и `apply_right_loss` — их `EXECUTE` не выдан никому, они вызываются только из definer-функций владельца).

### 6.1. `comics_internal.emit_event`

```sql
comics_internal.emit_event(
  p_entity_type text, p_entity_id uuid, p_work_id uuid, p_action text,
  p_actor_uid uuid, p_actor_key text, p_actor_role text, p_actor_display text,
  p_request_key text, p_from_state jsonb, p_to_state jsonb, p_reason text, p_details jsonb
) returns bigint
```

Проверяет: `p_entity_type` ∈ {`import`, `work`, `right`, `source`, `content`, `verification`, `publication`}; `p_request_key` 8..120; `p_from_state` / `p_to_state` / `p_details` — объекты (пустые по умолчанию); `p_work_id` существует. Вставляет строку в `comic_pipeline_events` и возвращает `id`. Вся защита append-only (триггеры UPDATE/DELETE/TRUNCATE, REVOKE) — на таблице.

### 6.2. Trusted verifier

Верификатор — серверный route `POST /api/comics/pipeline/verify-content` (раздел 7.4). Он аутентифицирует оператора по JWT (`auth.getUser(token)`), затем действует через `service_role` и вызывает три внутренние функции. Клиент не выбирает файлы, пути или ожидания: `storage_path`, хеши, размеры и описание берутся только из БД (`comic_pipeline_verification_requests.expected`, снимок из манифеста).

#### 6.2.1. `comics_internal.comic_verifier_fetch(p_verification_id uuid, p_actor_uid uuid) returns jsonb`

`p_actor_uid` — `auth.users.id`, полученный route из проверенного JWT оператора.

Проверки (при нарушении — соответствующая ошибка 4.2, без возврата данных):
1. `p_actor_uid` не NULL; в `comic_pipeline_actors` есть `(p_actor_uid, 'operator')` с `is_active=true` → иначе `AUTH_REQUIRED` / `ROLE_REQUIRED`.
2. Верификация существует (`NOT_FOUND`), `status='pending'` (иначе `INVALID_STATE`), `requested_by = p_actor_uid` (иначе `FORBIDDEN_OWNERSHIP`).
3. Импорт верификации `status='submitted'`; работа не `approved` (иначе `WORK_LIVE_EDIT_FORBIDDEN`, повторная проверка после публикации не нужна); страницы главы ещё не зарегистрированы (иначе `INVALID_STATE`).
4. Права `hosting` (источник главы) и `translation` всё ещё действуют и покрывают главу (как в 4.3.7); если отзыв произошёл между запросом и проверкой → `GATE_FAILED` (`DETAIL`: `hosting_right_missing` / `translation_right_missing`), и `comic_confirm_content` позже тоже это перепроверит.

Возвращает: `{verification_id, chapter_id, import_id, work_id, request_key, pages: [{page_number, storage_path, sha256, width, height, format, byte_size}]}` — ровно снимок `expected` из БД. Ничего из тела запроса клиента, кроме `verification_id`, не используется.

#### 6.2.2. `comics_internal.comic_confirm_content(p_verification_id uuid, p_actor_uid uuid, p_verified jsonb, p_request_key text) returns jsonb`

Route передаёт измеренные доверенным процессом значения: `p_verified = {pages: [{page_number, sha256, byte_size, mime_sig, width, height}]}`, где `sha256` — SHA-256 реально скачанных байтов, `byte_size` — фактический размер, `mime_sig` — MIME, определённый по сигнатуре (magic bytes) файла, `width` / `height` — фактические размеры. `storage_path` в `p_verified` отсутствует: путь берётся из `expected` БД.

Транзакция:
1. Идемпотентность: реестр `comic_pipeline_requests` с `actor_key='system:content_verifier'`, `operation='comic_confirm_content'` (повтор с тем же телом → прежний результат с `deduped: true`; другой хэш при занятом ключе → `REQUEST_KEY_CONFLICT`; при другом `request_key` на уже не-pending верификации → `INVALID_STATE`).
2. Блокировки: работа → импорт → верификация (`FOR UPDATE`) → глава (`FOR UPDATE`).
3. Повторная проверка: `p_actor_uid` — активный `operator` и `requested_by = p_actor_uid`; верификация `pending`; импорт `submitted`; работа не `approved`; права `hosting` и `translation` действуют и покрывают главу (отзыв во время проверки → `GATE_FAILED`, контент не регистрируется).
4. Сверка: множество `page_number` в `p_verified.pages` точно равно множеству из `expected` (без пропусков, дублей и лишних страниц), значения — целые числа. Для каждой страницы:
   - `sha256 = expected.sha256` (иначе несовпадение контрольной суммы);
   - `byte_size = expected.byte_size` (иначе превышение/усечение размера);
   - `mime_sig = expected.mime`, где `expected.mime` выводится из `format` (`image/png`, `image/jpeg`, `image/webp`, `image/avif`) — MIME не по сигнатуре отвергается;
   - `width = expected.width`, `height = expected.height` (иначе превышение/несоответствие разрешения).
5. Если есть хотя бы одно несовпадение:
   - страницы **не** регистрируются (ни одной строки в `comic_chapter_pages`);
   - верификация: `status='rejected'`, `rejection_code='CONTENT_REJECTED'`, `details = {mismatches: [{page_number, field}]}` (без путей и без содержимого файлов), `verified_by='system:content_verifier'`, `verified_at=now()`;
   - событие `verification_rejected` (`entity_type='verification'`, `entity_id=p_verification_id`, `work_id`, `request_key`, `reason` — краткий код без имён файлов, `details`: `{code:"CONTENT_REJECTED", mismatches: N}`);
   - возврат `{status:"rejected", code:"CONTENT_REJECTED", verification_id, chapter_id, mismatches: N, request_key, deduped:false}`. Исключение не поднимается, чтобы отказ верификации был зафиксирован в аудите и состоянии.
6. Если всё совпало:
   - вставка всех страниц в `comic_chapter_pages`: `chapter_id`, `page_number`, `storage_path` из `expected`, `width`, `height`, `format`, `byte_size`, `checksum_sha256 = expected.sha256`; гонка (страницы уже вставлены) → `CONTENT_LOCKED` и откат всей транзакции;
   - `comic_chapters.page_count = N` (число страниц);
   - верификация: `status='confirmed'`, `result = p_verified`, `verified_by='system:content_verifier'`, `verified_at=now()`; `requested_by` остаётся реальным `auth.users.id` оператора;
   - события: `verification_confirmed` (`entity_type='verification'`) и `content_registered` (`entity_type='content'`, `entity_id=chapter_id`, `to_state`: `{pages: N}`) — тот же `request_key`;
   - возврат `{status:"confirmed", verification_id, chapter_id, page_count: N, request_key, deduped:false}`.
7. `verified_by` всегда `'system:content_verifier'`; `actor_uid` в событиях — NULL, `actor_key='system:content_verifier'`, `actor_role='system'`, `actor_display='Trusted content verifier'`; личность оператора-заявителя хранится в `verification.requested_by` и в `details.requested_by` события.

#### 6.2.3. `comics_internal.comic_reject_content_verification(p_verification_id uuid, p_actor_uid uuid, p_code text, p_details jsonb, p_request_key text) returns jsonb`

Для отказов, которые route обнаруживает до/без передачи измеренных значений: объект отсутствует в Storage или загрузка не завершена (`CONTENT_MISSING`), сигнатура/формат файла не поддерживается или файл повреждён (`CONTENT_UNSUPPORTED`), а также иные несовпадения, если route предпочитает единый путь отказа (`CONTENT_REJECTED`).

- Допустимые `p_code`: `CONTENT_MISSING`, `CONTENT_UNSUPPORTED`, `CONTENT_REJECTED`; иначе `INVALID_ARGUMENT`. `p_details` ≤ 4096 байт, без путей и содержимого.
- Проверки актора, владения, pending-статуса, импорта, работы и действующих прав — как в 6.2.2 шаге 3; идемпотентность — реестр с `actor_key='system:content_verifier'`, `operation='comic_reject_content_verification'`.
- Изменения: верификация → `status='rejected'`, `rejection_code=p_code`, `details=p_details`, `verified_by='system:content_verifier'`, `verified_at=now()`; страницы не регистрируются; событие `verification_rejected` (`details`: `{code: p_code}`).
- Возврат: `{status:"rejected", code: p_code, verification_id, chapter_id, request_key, deduped: bool}`.

#### 6.2.4. Поведение при сбое верификатора

- Падение/таймаут route, недоступность БД или Storage, обрыв загрузки **до** вызова `comic_confirm_content` / `comic_reject_content_verification` → верификация остаётся `pending`, страницы не регистрируются, работа непубликуема (`content_not_verified` в `comic_publish`), контент не становится публичным.
- Запрос возобновляем: повторный вызов `POST /api/comics/pipeline/verify-content` с тем же `verification_id` заново получает снимок через `comic_verifier_fetch` (или повторно использует существующий `pending` через `comic_request_page_verification` с `reused: true`) и проходит проверку с начала; частичных записей нет.
- Если route обнаружил необратимый отказ (объекта нет, файл не читается) — он вызывает `comic_reject_content_verification`; после `rejected` оператор может устранить проблему (дозагрузить/заменить ещё не зарегистрированные файлы по тем же путям) и запросить проверку заново новым `request_key`.
- Зависший `pending` не блокирует навсегда: его можно завершить повторным запуском верификатора; отдельного «таймаута» в БД нет.

### 6.3. Плановое истечение: `comics_internal.comic_sync_expiry() returns jsonb`

- `EXECUTE` только у `service_role`; вызывается route `POST /api/cron/comics-expiry` (заголовок `x-cron-secret`, сравнение с `CRON_SECRET` за постоянное время; без верного секрета — 401/404). Расписание (Vercel Cron / внешний планировщик) в репозитории по умолчанию не включается — это отдельное решение владельца.
- Актор события: `actor_uid = NULL`, `actor_key='system:expiry'`, `actor_role='system'`, `actor_display='Expiry sync'`.
- Логика в одной транзакции: выбрать права `comic_rights` со `status='approved'`, `import_id IS NOT NULL`, `valid_until IS NOT NULL AND valid_until < current_date`, упорядоченные по `work_id, id`; для каждого права: заблокировать работу → право `FOR UPDATE`; перевести право в `status='expired'` (поля договора сохраняются); событие `right_expired` (`entity_type='right'`, `entity_id=right.id`, `request_key='expire:' || right_id`, `from_state`: `{status:"approved"}`, `to_state`: `{status:"expired", valid_until}`); затем та же внутренняя процедура `comics_internal.apply_right_loss` с `p_new_status='expired'` применяет матрицу 3.5 (полное снятие работы для `metadata`/`translation`; скрытие покрываемых глав для `hosting` и полное снятие, если не осталось полностью покрытых глав; для `cover` — ничего): при полном снятии `publication_status='expired'`, `published_at=NULL`, все главы `hidden`, событие `publication_withdrawn` (`entity_type='publication'`, `details`: `{trigger:"expiry", publication_status:"expired"}`, тот же `request_key`).
- Legacy-права (`import_id IS NULL`) не изменяются (вне рамок MVP); их невидимость уже обеспечена fail-closed гейтом view (нет территорий/срока). Работы без прав нового контура также не переводятся.
- Идемпотентность: повторный запуск не находит прав в статусе `approved` с истёкшим сроком → 0 изменений, новых событий нет; `request_key` события детерминирован (`expire:<right_id>`) и защищён уникальностью `(entity_type, entity_id, action, request_key)`. Любое исключение откатывает весь запуск — следующий запуск повторит его целиком.
- Возвращает: `{ "expired_rights": int, "withdrawn_works": int, "hidden_chapters": int }`.
- Публичная выдача не зависит от запуска: view скрывают контент с первого дня после `valid_until`; `comic_sync_expiry` лишь фиксирует статус `expired`, снимает публикацию и пишет аудит.

---

## 7. CLI, манифест, Storage и верификатор

### 7.1. CLI `scripts/comics/cli.mjs` (новый)

Node ESM, минимальные зависимости (`@supabase/supabase-js`, для TUS — `tus-js-client`). Работает **только с JWT оператора** (access token из Supabase Auth; переменная окружения `COMICS_OPERATOR_ACCESS_TOKEN` или `--token-file`); anon key и URL проекта — из окружения. `service_role`-ключ CLI не нужен и не используется. Токен не печатается в лог и не попадает в состояние.

Команды (все — тонкие обёртки над RPC/HTTP из разделов 4–6):

| Команда | Что делает |
|---|---|
| `stage --manifest <file>` | валидирует манифест локально (та же схема 4.3.1), канонизирует JSON, вызывает `comic_stage_import`, печатает `import_id`, `work_id` |
| `plan --import <id>` | `comic_import_view` → план загрузки: `chapter_key` → `chapter_id` → страницы с `storage_path` (выведены БД) |
| `submit --import <id>` | `comic_submit_import` |
| `request-verification --import <id> --chapter <key>` | `comic_request_page_verification` (нужен перед загрузкой страниц) |
| `upload --import <id> [--chapter <key>]` | загружает файлы страниц в Storage строго по `storage_path` из плана (7.2) |
| `verify --verification <id>` | вызывает `POST /api/comics/pipeline/verify-content` с JWT оператора, печатает итог |
| `register-text --import <id> --chapter <key> --file <path>` | читает файл как строгий UTF-8, локально нормализует и сверяет SHA-256 с манифестом (ранняя диагностика), отправляет исходный текст в `comic_register_text`; нормализация и хэш на сервере всё равно пересчитываются БД |
| `status --import <id>` | краткая сводка из `comic_import_view` (статусы импорта, прав, условий источников, глав, верификаций) |

- Решения `rights_reviewer` / `publisher` (одобрение, отказ, публикация, отзыв) CLI **не выполняет** — только `/admin/comics`.
- `request_key`: по умолчанию CLI генерирует UUID и сохраняет его в локальном файле состояния (`.comics-state/<import_id>.json` в рабочей папке, не в репозитории) вместе с хэшем канонического тела; повторный запуск той же команды после сетевого сбоя переиспользует ключ и получает `deduped: true`. `--request-key` позволяет задать ключ явно. Новое намеренное действие (например, повторный запрос верификации после `rejected`) получает новый ключ.
- Манифест: каноническая форма — рекурсивно отсортированные ключи, без лишних пробелов, UTF-8; `manifest_sha256` = `sha256` канонической формы; та же канонизация используется для `request_hash`. В манифесте нет `storage_path`, идентичностей и `request_key`.
- Коды ошибок RPC (4.2) выводятся с человекочитаемым пояснением и ненулевым кодом выхода; CLI не повторяет запрос молча с новым ключом.

### 7.2. Storage: bucket, пути и загрузка

Bucket `comic-pages` (уже создан): `public=false`, `file_size_limit=20971520` (20 MiB), `allowed_mime_types=[image/webp, image/avif, image/jpeg, image/png]` — не меняется. Обложки в Storage не загружаются (M1: `cover_url` — https-ссылка).

- Путь объекта (выводит только БД): `comics/<work_id>/<chapter_id>/<import_id>/<page_number>-<sha256>.<ext>`, где `ext` совпадает с `format` (`png`, `webp`, `avif`, `jpeg`). Полный SHA-256 в имени файла; идентификатор импорта отделяет версии друг от друга: новый импорт получает новые пути, поэтому «занять» путь чужого/старого импорта нельзя, а замена незарегистрированного контента делается новой версией импорта.
- Предусловие загрузки: существует `pending` запрос верификации главы (`comic_request_page_verification`), в снимке `expected` которого есть этот точный путь; и страница ещё не зарегистрирована. Поэтому повторная загрузка/замена зарегистрированного контента невозможна ни через Storage, ни через RPC (`CONTENT_LOCKED`).
- Способ загрузки: файлы ≤ 6 MiB — обычная загрузка (single request, `x-upsert: false`); файлы > 6 MiB — resumable TUS (`tus-js-client`, endpoint `/storage/v1/upload/resumable`, `bucketName=comic-pages`, `objectName=<storage_path>`, `contentType` по формату, заголовок `Authorization: Bearer <JWT оператора>`, `upsert=false`). Оба способа идут от имени пользователя (JWT оператора), `service_role` в браузере/CLI не используется.
- Клиентских `SELECT` / `UPDATE` / `DELETE` политик для `comic-pages` нет и не добавляется: CLI не может перечислять или скачивать объекты, перезаписывать или удалять их. `INSERT` в занятый путь отвергается уникальностью `storage.objects (bucket_id, name)`; `upsert` запрещён. `service_role` (только сервер: streaming-proxy, верификатор) читает объекты в обход RLS.
- Единственная новая политика:

```sql
create policy comic_pages_insert_operator on storage.objects
for insert to authenticated
with check (
  bucket_id = 'comic-pages'
  and public.comic_storage_page_upload_allowed(bucket_id, name)
);
```

- `public.comic_storage_page_upload_allowed(p_bucket text, p_name text) returns boolean` — `SECURITY DEFINER`, `STABLE`, `SET search_path = public, pg_temp`; `REVOKE ALL FROM PUBLIC, anon`; `GRANT EXECUTE TO authenticated` (вызывается из политики). Возвращает `true`, только если одновременно:
  1. `auth.uid()` не NULL и это активный `operator` в `comic_pipeline_actors`;
  2. есть `pending` верификация `v` (`comic_pipeline_verification_requests`), её импорт `status='submitted'` и `imported_by = auth.uid()`, работа не `approved`;
  3. в `v.expected->'pages'` есть элемент с `storage_path = p_name` (точный объект манифеста, а не шаблон); `page_number` этого элемента ещё отсутствует в `comic_chapter_pages` для `v.chapter_id` (повторная загрузка зарегистрированной страницы запрещена);
  4. лимиты согласованы с манифестом: `byte_size` элемента 1..20971520, `page_number` 1..5000; общее число страниц в `expected` ≤ 5000.
  Иначе `false` (ошибка RLS `new row violates row-level security policy`). Функция ничего не изменяет и не раскрывает путей других импортов.
- Лимиты объёма: размер одного файла — bucket `file_size_limit` (20 MiB) и проверка верификатором фактического `byte_size` против манифеста; общий объём главы — не более 5000 страниц × 20 MiB (ограничение достигается лимитами страниц на главу и размером файла, отдельных счётчиков в Storage нет); фактический размер страницы, не совпавший с манифестом, приводит к отказу верификации.
- Очистка «осиротевших» объектов (загруженных, но не подтверждённых) в MVP не автоматизируется: они не видны публично (нет строк в `comic_chapter_pages`, view их не видят, proxy по ним не вызывается) и могут быть удалены владельцем/service_role вручную вне контура.

### 7.3. Тексты

Тексты не проходят через Storage: `comic_register_text` (4.3.8) принимает `text`, нормализует, считает SHA-256 в БД и пишет в `comic_chapter_texts` только при действующих `hosting` и `translation`. Публичная запись появляется через `comic_public_chapter_texts` (5.3) только после публикации работы.

### 7.4. Доверенный верификатор `POST /api/comics/pipeline/verify-content`

- Аутентификация: заголовок `Authorization: Bearer <access token оператора>`; route проверяет токен через Supabase Auth (`auth.getUser(token)`) и берёт `uid` только из проверенного ответа (никакой идентичности из тела). Нет/невалиден токен → `401` (`AUTH_REQUIRED`).
- Тело (JSON, ≤ 4 КБ): `{ "verification_id": uuid }`; лишние ключи → `400 INVALID_ARGUMENT`. `request_key` route генерирует сам (UUID на попытку) для идемпотентности внутренних вызовов.
- Серверный клиент `service_role` создаётся только внутри route (переменные окружения сервера; никогда не отдаётся клиенту и не логируется).
- Последовательность:
  1. `comics_internal.comic_verifier_fetch(verification_id, uid)` → снимок `expected`; ошибки 42501/55000/P0002 отображаются в HTTP `403/409/404` с кодом сообщения.
  2. Для каждой страницы из `pages`: скачать объект из bucket `comic-pages` по `storage_path` (service_role). Объект отсутствует / пуст → `comic_reject_content_verification(…, 'CONTENT_MISSING', …)`. Фактические байты: `byte_size` = размер; `sha256` = SHA-256 потока; `mime_sig` — по сигнатуре первых байтов (PNG `89 50 4E 47 0D 0A 1A 0A`, JPEG `FF D8 FF`, WebP `RIFF….WEBP`, AVIF `ftyp` с брендом `avif`/`avis`); `width` / `height` — из заголовка изображения (PNG IHDR, JPEG SOF, WebP VP8/VP8L/VP8X, AVIF `ispe`). Не удалось распознать формат/размеры → `comic_reject_content_verification(…, 'CONTENT_UNSUPPORTED', …)`.
  3. Все страницы измерены → `comics_internal.comic_confirm_content(verification_id, uid, p_verified, request_key)`; БД сама сравнивает с `expected` и либо регистрирует, либо фиксирует `rejected` (6.2.2).
  4. Ответ `200`: `{ "status": "confirmed"|"rejected", "code"?: text, "verification_id": uuid, "chapter_id": uuid, "page_count"?: int }`; `Cache-Control: private, no-store`.
- Внутренние сбои (таймаут/исключение до вызова confirm/reject) → `502`/`503`; состояние БД не меняется, верификация остаётся `pending`, повторный вызов возобновляет проверку (6.2.4). Никаких путей, тел файлов и токенов в логах и ответах.
- Route не принимает от клиента `storage_path`, ожидаемые хэши, размеры или описание страниц: источник — только БД (`comic_verifier_fetch`).

---

## 8. `/admin/comics`

### 8.1. Аутентификация и сессия

- Только cookie-сессия Supabase Auth (`@supabase/ssr`, `createServerSupabase()` в `lib/supabase/server.ts`): `auth.getUser()` (или `getClaims()` с проверкой подписи) вызывается **на каждом запросе** — в layout и в каждом route handler; результат не кешируется между запросами.
- Legacy-cookie `anistream_admin` (HMAC по `ADMIN_TOKEN`, `lib/admin-auth.ts`) не несёт личности и для `/admin/comics`, и для pipeline-RPC не принимается: запрос только с ним не даёт `auth.uid()` → редирект на вход или `AUTH_REQUIRED`. Старые разделы `/admin` продолжают работать на legacy-cookie без изменений.
- Нет сессии → редирект на страницу входа Supabase Auth (`/admin/login?next=…`). Сессия есть, но нет активной роли в `comic_pipeline_actors` (`comic_pipeline_whoami` возвращает пустые `roles`) → страница «Нет доступа» (HTTP 403), без раскрытия данных очереди.
- Видимость разделов и кнопок зависит от роли (`operator` / `rights_reviewer` / `publisher`), но это только UX: каждая RPC и read-RPC повторно проверяет роль и владение. Reviewer и publisher могут быть одним пользователем; пользователь с ролью `operator` не может одобрить свой импорт (проверка в БД).
- Все ответы `/admin/comics` и `/api/admin/comics/*`: `Cache-Control: private, no-store`; `X-Frame-Options: DENY` / `frame-ancestors 'none'`; `Referrer-Policy: same-origin`.

### 8.2. Страницы

| Маршрут | Содержимое | Read-RPC |
|---|---|---|
| `/admin/comics` | очередь: импорты `submitted` (review), опубликованные (`published`), все (`all`); счётчики прав, условий источников, глав и верификаций | `comic_pipeline_queue` |
| `/admin/comics/[importId]` | карточка импорта: метаданные (форма patch), права (approve/reject с patch), условия источников (approve/reject с `terms_url`), отклонение импорта, кнопка публикации (для `publisher`), отзыв прав (`revoke`), снятие публикации (`withdraw`) | `comic_import_view`, `comic_pipeline_whoami` |
| `/admin/comics/audit/[workId]` | журнал событий работы (новые сверху) | `comic_pipeline_audit` |

Админка не читает таблицы pipeline напрямую (нет `SELECT`-грантов и политик) и не использует `service_role` — только read-RPC (4.4) и изменяющие RPC (4.3) с JWT пользователя из cookie-сессии.

### 8.3. Формы и route handlers `/api/admin/comics/*`

Один POST-маршрут на действие (или общий с `action`): `metadata`, `rights`, `terms`, `reject-import`, `publish`, `revoke-right`, `withdraw`. Порядок обработки:

1. Проверка сессии: `auth.getUser()`; нет пользователя → `401` / редирект на вход. JWT пользователя из cookie-сессии уходит в PostgREST, поэтому внутри RPC `auth.uid()` — это реальный пользователь.
2. CSRF/Origin: для cookie-мутаций обязателен `Origin` (или `Sec-Fetch-Site: same-origin`), совпадающий с origin приложения; отсутствие/несовпадение → `403` без вызова RPC. Дополнительно проверяется `Content-Type: application/x-www-form-urlencoded` (или `multipart/form-data`) и `SameSite=Lax` у cookie сессии.
3. Валидация формы (типы, длины, обязательность `reason` для reject/needs_review/revoke/withdraw) до RPC; окончательная валидация — в RPC.
4. `request_key`: при рендере каждой формы сервер генерирует новый ключ (`crypto.randomUUID()`) и кладёт его в скрытое поле. Повторная отправка той же формы (двойной клик, «Назад» + повтор, повтор после сетевого сбоя) присылает тот же ключ → RPC возвращает прежний результат с `deduped: true`, второго события и второго изменения нет. Новая страница/новая форма — новый ключ; попытка повторно одобрить уже рассмотренное право с новым ключом → `ALREADY_REVIEWED`. Кнопка отправки блокируется на время запроса (UX, не защита).
5. Вызов RPC; ответ: PRG-редирект (`303`) на карточку с сообщением (flash в query/одноразовом cookie) либо JSON для `fetch`-форм; всегда `Cache-Control: private, no-store`.
6. Ошибки RPC сопоставляются по коду сообщения: 42501 (`ROLE_REQUIRED`, `SELF_REVIEW_FORBIDDEN`, `FORBIDDEN_OWNERSHIP`, `FORBIDDEN`, `AUTH_REQUIRED`) → `403`; 55000 (`INVALID_STATE`, `ALREADY_REVIEWED`, `ALREADY_PUBLISHED`, `NOT_PUBLISHED`, `GATE_FAILED`, `CONTENT_LOCKED`, `LEGACY_RIGHT`, `WORK_LIVE_EDIT_FORBIDDEN`) → `409` с кодом и `DETAIL` (для `GATE_FAILED` — список кодов гейтов); `REQUEST_KEY_CONFLICT` → `409`; `INVALID_ARGUMENT` / `MANIFEST_INVALID` → `422` (в админке `MANIFEST_INVALID` не возникает); `NOT_FOUND` → `404`. Текст ошибки БД не пробрасывается дословно как HTML — выводится код и безопасное пояснение.

---

## 9. Миграции, preflight, rollback и влияние на legacy-данные

### 9.1. Состав миграций

Две новые миграции в `supabase/migrations/`, обе с версиями позже последней применённой на staging `20261227030000` (формат репозитория — 14-значная метка времени; точные имена фиксируются в плане реализации, ниже — рабочие):

**Миграция 1 — `20261230…_comics_rights_pipeline_fields.sql` (расширение прав).** Только `comic_rights`:

1. Снять и пересоздать `comic_rights_permission_check` со значениями `('metadata','cover','translation','chapter_link','embed','hosting')` (столбец остаётся `text` + CHECK, не enum).
2. Пересоздать `comic_rights_scope_check`: `translation` — work-level (`reading_source_id IS NULL`), как `metadata` и `cover`; `chapter_link` / `embed` / `hosting` по-прежнему требуют `reading_source_id IS NOT NULL`.
3. Добавить колонки `rights_holder`, `legal_basis`, `territories`, `chapters_all`, `allowed_chapter_keys`, `language`, `import_id` (типы и CHECK — 3.3). `import_id` ссылается на `comic_pipeline_imports`, поэтому таблица создаётся в миграции 2, а FK-ограничение `comic_rights_import_id_fkey` добавляется в миграции 2 (в миграции 1 колонка `import_id uuid` без FK; допустимый вариант — обе миграции применяются одной транзакцией деплоя, но каждая остаётся валидной по отдельности: после миграции 1 старый код продолжает работать).
4. Добавить CHECK для строк нового контура (`import_id IS NOT NULL`) с `NOT VALID` (3.3, п. 4) — не блокируют миграцию при legacy-строках, действуют на новые INSERT/UPDATE.
5. Индексы: `(import_id)`, частичный `(work_id, permission) WHERE status='approved'` (если ещё нет), `(work_id, reading_source_id) WHERE permission='hosting'`.

**Миграция 2 — `20261230…_comics_content_pipeline.sql`.** Всё остальное, в одном файле (или логических секциях):

1. Новые таблицы (3.2): `comic_pipeline_actors`, `comic_pipeline_imports`, `comic_pipeline_import_items`, `comic_pipeline_requests`, `comic_pipeline_events` (+ триггеры append-only: row-level UPDATE/DELETE и statement-level TRUNCATE), `comic_pipeline_verification_requests` (+ частичный уникальный индекс один `pending` на главу); RLS `ENABLE`, `REVOKE ALL` у `public`, `anon`, `authenticated`, без политик и без прямых грантов `service_role`.
2. `comic_rights`: FK `import_id → comic_pipeline_imports(id) ON DELETE RESTRICT` и вспомогательные индексы.
3. `comic_chapter_texts`: колонки `content_sha256 text CHECK (content_sha256 ` '^[a-f0-9]{64}$')` и `char_count integer CHECK (char_count > 0)` (NULL для legacy-строк); существующие колонки и CHECK не меняются.
4. Схема `comics_internal`: `CREATE SCHEMA`; `REVOKE ALL ON SCHEMA … FROM PUBLIC, anon, authenticated`; `GRANT USAGE ON SCHEMA comics_internal TO service_role`; внутр. функции `comics_internal.emit_event`, `apply_right_loss`, `comic_verifier_fetch`, `comic_confirm_content`, `comic_reject_content_verification`, `comic_sync_expiry` (6.1–6.3).
5. Публичные RPC: `comic_stage_import`, `comic_submit_import`, `comic_review_metadata`, `comic_review_rights`, `comic_review_source_terms`, `comic_reject_import`, `comic_request_page_verification`, `comic_register_text`, `comic_publish`, `comic_revoke_right`, `comic_withdraw_publication` (4.3); read-only `comic_pipeline_whoami`, `comic_import_view`, `comic_pipeline_queue`, `comic_pipeline_audit` (4.4). Каждая — `SECURITY DEFINER`, `SET search_path`, полные имена объектов; `REVOKE ALL … FROM PUBLIC, anon, service_role`; `GRANT EXECUTE … TO authenticated`; `COMMENT ON FUNCTION` с кратким контрактом и кодами ошибок.
6. `public.comic_storage_page_upload_allowed` и политика `comic_pages_insert_operator` на `storage.objects` (7.2). Перед `CREATE POLICY` — `DROP POLICY IF EXISTS`; других политик для `comic-pages` не добавляется.
7. Пересоздание публичных view (5.1–5.3): `DROP VIEW IF EXISTS … ; CREATE VIEW … WITH (security_barrier = true, security_invoker = false)`; восстановление `GRANT SELECT` для `anon`, `authenticated` (как в текущих грантах) и комментариев; колонки/типы/порядок сверяются с предыдущими определениями (эталон — `20261225000000_comics_public_views_definer_drift_repair.sql` и `20261227000000_comics_reader_rev2_pages_texts_novels.sql`). При пересоздании — `DROP … CASCADE` только для зависимых view и их немедленное пересоздание в том же файле.
8. `ANALYZE` изменённых таблиц не обязателен; `NOTIFY pgrst, 'reload schema'` — при необходимости (PostgREST обычно подхватывает сам).

Порядок применения: миграция 1 → миграция 2, обе — на Local Supabase с нуля и поверх текущей схемы репозитория; на staging — только после preflight (9.2) и разрешения владельца. Discovery-миграция и 12 ledger-only миграций staging не восстанавливаются и не трогаются.

### 9.2. Read-only preflight (до применения на staging)

Отдельный скрипт (не миграция), например `scripts/comics/preflight.sql` + обёртка `scripts/comics/preflight.mjs`, только читает каталог и данные; отчёт в JSON/таблицу (без секретов):

1. История миграций: последняя применённая версия = `20261227030000`, нет версий новее наших из неизвестных источников, список ledger-расхождений (12 ledger-only записей — справочно, не ошибка preflight).
2. Объёмы `comic_works` по `publication_status` и `comic_rights` по `(permission, status)` с разделением `import_id IS NULL` / `NOT NULL`.
3. Legacy-влияние (9.3): сколько опубликованных работ имеют действующее право `metadata` по старому правилу (`valid_until IS NULL` или `territories IS NULL`), сколько из них скроется после миграции 2; сколько legacy-глав `external_link`/`permitted_embed` скроется; сколько прав `approved` без `evidence_ref` / `reviewed_by` / `reviewed_at`.
4. Конфликты имён: существующие схемы/таблицы/функции/политики/индексы с именами из миграций; владельцы таблиц; гранты `comic_pipeline_*` (должны отсутствовать); число объектов в bucket `comic-pages` и общий объём.
5. Права ролей: наличие ролей `anon`, `authenticated`, `service_role`; наличие `comics_internal` (должна отсутствовать); текущие `reloptions` и гранты 13 публичных view (снимок «до» для сверки «после»).

Preflight фиксирует снимок «до»; тот же скрипт после применения даёт снимок «после» для сверки. Staging-применение — только после проверенной резервной копии, плана восстановления и отдельного разрешения владельца; production `zroevqmqnsyglyodgunz` запрещён.

### 9.3. Влияние на legacy-данные (ожидаемое, fail-closed)

- Legacy-права (`import_id IS NULL`) не имеют `territories` и/или срока; после миграции 2 канонический предикат 5.1 их не пропускает. Следствие: все работы, видимые сейчас только за счёт legacy-прав (включая опубликованные ранее), **исчезнут из публичных view** после миграции 2; в таблицах их статусы не меняются (кроме явных действий pipeline). Это намеренное ужесточение (ADR-005); preflight (п. 3) показывает точный список до применения, и владелец решает до staging: принять (работы скрываются до нового импорта с правами), сначала выполнить бэкфилл вне рамок MVP или отложить применение.
- Legacy-права нельзя одобрить/отозвать через pipeline-RPC (`LEGACY_RIGHT`); `comic_sync_expiry` их не меняет.
- Legacy-главы `external_link` / `permitted_embed` в `comic_public_chapters` также ужесточаются (территории + обязательный срок у прав `metadata`, `chapter_link`, `embed`) — при несоответствии скрываются.
- Существующие колонки, типы и порядок колонок всех 13 публичных view сохраняются, поэтому `lib/comics/data.ts` и Reader продолжают работать без изменений контракта; единственное обязательное изменение кода чтения — замена 307-редиректа в `app/api/comics/pages/[page]/route.ts` на streaming-proxy (5.5).
- `comic_moderation_events`, `comic_metadata_moderate`, админские view и старые разделы `/admin` не изменяются; `anistream_admin` остаётся только для них.
- Таблица `comic_chapter_texts` получает nullable-колонки (`content_sha256`, `char_count`) — старые строки читаются как раньше (значения NULL), hosted-view их не покажет без действующих pipeline-прав.

### 9.4. Rollback

Два сценария, граница — наличие данных нового контура:

- **Структурный откат допустим, только если данных ещё нет** (сразу после применения, до первого импорта; проверка: `comic_pipeline_imports`, `comic_pipeline_events`, `comic_pipeline_requests`, `comic_pipeline_verification_requests`, `comic_pipeline_actors`, `comic_pipeline_import_items` пусты, нет прав с `import_id IS NOT NULL`, нет строк в `comic_chapter_pages` с путями новых импортов, в bucket `comic-pages` нет объектов по новым путям, ни одна работа не переведена pipeline-RPC в другой статус). Тогда допустим откат скриптами из репозитория (`supabase/rollback/` или пара `down`-файлов, не миграции):
  1. вернуть определения 13 публичных view из `20261225000000_comics_public_views_definer_drift_repair.sql` и `20261227000000_…` (с `reloptions` и грантами) — снимок «до» из preflight;
  2. удалить политику `comic_pages_insert_operator` и функцию `comic_storage_page_upload_allowed`;
  3. удалить 15 публичных RPC и 6 внутренних функций, схему `comics_internal`;
  4. удалить колонки `content_sha256`, `char_count` из `comic_chapter_texts`;
  5. удалить `comic_pipeline_*` таблицы, FK `comic_rights_import_id_fkey` и колонки/индексы миграции 1, восстановить прежние `comic_rights_permission_check` и `comic_rights_scope_check`;
  6. сверить снимок «после отката» со снимком «до» из preflight.
  Rollback-скрипт сам проверяет условие пустоты и при непустом результате отказывается выполняться.
- **При наличии любых данных** (есть импорты, события, зарегистрированный контент, загруженные файлы, права нового контура, изменённые статусы публикации) destructive rollback **запрещён**: только forward-миграция (исправляющая) или восстановление резервной копии по отдельному разрешению владельца. Удаление объектов Storage, созданных импортами, — отдельное решение владельца (в MVP автоматической очистки нет).

---

## 10. Тестирование

### 10.1. Три уровня

| Уровень | Что проверяет | Что не проверяет | Где запускается |
|---|---|---|---|
| **PGlite** (`tests/comics-pipeline/*.test.ts`, новый набор) | SQL-контракт целиком: применение миграций 1–2 поверх репозитория (с `supabase/tests/migrations/supabase_stubs.sql`), CHECK/уникальности/FK, триггеры append-only (UPDATE/DELETE/TRUNCATE), RLS и гранты (`has_table_privilege`, `has_function_privilege`, `has_schema_privilege` для `public`, `anon`, `authenticated`, `service_role`), преамбулы и коды ошибок RPC, идемпотентность, переходы состояний, матрица отзыва/истечения, определения и гейты 13 view (synthetic-данные), лимиты манифеста, нормализация текста и SHA-256 | реальную конкурентность блокировок, реальный ``auth.uid()`` (в stub — `request.jwt.claim.sub`), настоящий Storage и Storage-политику, HTTP/UI | локально и в CI быстро, без Docker |
| **Local Supabase Integration** (`tests/integration/comics-pipeline/*.test.ts`, обязательный автоматический QA) | реальный стек: PostgreSQL + Auth + PostgREST + Storage + RLS/JWT (пользователи operator/reviewer/publisher, anon, service_role); вызовы RPC через PostgREST с настоящими JWT (`auth.uid()`); запреты `anon` / `service_role`; read-RPC и изоляция чужих импортов; **Storage policy** (загрузка своим JWT по точному пути из `expected`, отказ чужому пути/чужому оператору/без pending/на занятый путь/upsert); RLS на `storage.objects`; конкурентные сценарии (10.2) | staging-данные и секреты; UI | `supabase start` локально и в CI (Docker) — **обязательный** job |
| **Playwright с моками** (`tests/e2e/comics-admin.spec.ts`, `comics-reader.spec.ts`) | UI и формы `/admin/comics`: редирект без сессии, 403 без роли, скрытие/показ кнопок по роли, стабильный `request_key`, повторная отправка → `deduped`, отображение кодов ошибок RPC, отказ при чужом `Origin`; Reader: каталог/карточка/глава/прокси страницы (200 stream, 404 скрытой), обновление после мок-отзыва | реальную БД/Storage | локально и в CI (моки сети на границе Supabase/Storage, без секретов) |

Обязательный автоматический запуск Local Supabase Integration: в `.github/workflows/rls.yml` job `local-contracts` переводится из `continue-on-error: true` и запуска `только по schedule/manual` в **обязательный** (запуск на `pull_request` / `push` в релевантные ветки, `continue-on-error` убирается, добавлен шаг `supabase start` / применение миграций + новые integration-тесты). Если Docker в GitHub Actions недоступен, job выполняется на self-hosted runner владельца; до перевода job в обязательный локальный прогон `supabase start` + integration-набор обязателен перед каждым PR. Staging в тестах не используется.

### 10.2. Обязательные конкурентные тесты (Local Supabase, две и более параллельные сессии)

1. **Два одновременных `comic_publish`** одной работы: ровно один `approved` и одно событие `work_published`; проигравший получает `ALREADY_PUBLISHED` (или `deduped: true` при одинаковом `request_key` и теле).
2. **Два одновременных `comic_review_rights approve`** одного права (разные reviewer, разные `request_key`): один успех, второй `ALREADY_REVIEWED`; одно событие `rights_approved`; право `approved`.
3. **`approve` права + `comic_revoke_right` того же права одновременно**: допустимый исход — либо approve, затем revoke (итог `rejected`, события `rights_approved` и `right_revoked` подряд), либо revoke видит `pending_review` и получает `INVALID_STATE` (итог `approved`); запрещён исход «`rejected` без события `right_revoked`» и «`approved` после `right_revoked`».
4. **Отзыв права во время верификации**: `comic_verifier_fetch` прошёл, затем `comic_revoke_right` (hosting или translation), затем `comic_confirm_content` → `GATE_FAILED`, страницы не зарегистрированы, событий `content_registered` нет; верификация остаётся `pending`, публикация невозможна.
5. **Повтор с одинаковым `request_key`**: одновременный и последовательный вызов с тем же телом → один эффект, второму `deduped: true`, событий/строк не прибавилось; с другим телом → `REQUEST_KEY_CONFLICT` (23505); проверяется на `comic_stage_import`, `comic_review_rights` и `comic_publish`.

Дополнительно (не конкурентные, но обязательные в integration): гранты `service_role` на пользовательские RPC (`permission denied`), `anon` без JWT, вызов RPC с подделанным телом (попытка передать `reviewer_id` / `actor` / `storage_path` — лишние ключи отвергаются как `INVALID_ARGUMENT`), загрузка в Storage от `anon` и от `operator` в чужой путь.

### 10.3. Acceptance-сценарии

Все 12 сценариев из ревью — обязательны; каждый покрывается PGlite (логика/гейты) и/или Local Supabase Integration (реальные JWT/Storage), помеченные ниже; UI-часть — Playwright с моками.

| № | Сценарий | Ожидаемый результат | Уровень |
|---|---|---|---|
| 1 | Чужой импорт: `operator` B вызывает `comic_submit_import` / `comic_request_page_verification` / `comic_register_text` для импорта `operator` A; `operator` A вызывает `comic_import_view` чужого импорта | `403`/`42501`, `FORBIDDEN_OWNERSHIP`; состояние не меняется, событий нет | PGlite + Local Supabase |
| 2 | Замена файла: страницы уже зарегистрированы; попытка повторно загрузить/заменить объект (Storage `upsert`/повторный `INSERT` в занятый путь) или повторно зарегистрировать текст (`comic_register_text`) / новые дескрипторы того же контента в новом импорте | Storage: ошибка политики/уникальности; RPC: `CONTENT_LOCKED`; зарегистрированные страницы/текст и их хэши не изменились | PGlite + Local Supabase |
| 3 | Чужой путь: загрузка в Storage по пути, не входящему в `expected` pending-верификации (другой `import_id`/`chapter_id`/`sha256`/`page_number`, объект вне `comics/…`) | отказ политики `comic_pages_insert_operator`; объект не создан; верификатор не может быть обманут путём — путь берётся из БД | Local Supabase (+ PGlite для helper-функции) |
| 4 | Несовпадение checksum → `CONTENT_REJECTED` без регистрации | `comic_confirm_content` возвращает `rejected`/`CONTENT_REJECTED`, в `comic_chapter_pages` пусто, верификация `rejected`, событие `verification_rejected`, `comic_publish` не публикует главу | PGlite + Local Supabase |
| 5 | MIME не по сигнатуре (файл не является изображением своего формата) | route/верификатор отклоняет: `CONTENT_UNSUPPORTED` / `CONTENT_REJECTED`, страницы не зарегистрированы, работа непубликуема | Local Supabase (Storage + route-логика) |
| 6 | Превышение размера/разрешения | манифест: `byte_size > 20971520`, `width` / `height > 20000` → `MANIFEST_INVALID` на stage; фактические значения больше/меньше ожидаемых → `CONTENT_REJECTED` (или отказ Storage по лимиту bucket), регистрации нет | PGlite + Local Supabase |
| 7 | Повтор `request_key` | то же тело → прежний результат, `deduped: true`, без новых строк/событий; другое тело → `REQUEST_KEY_CONFLICT`; одновременно — один эффект | PGlite + Local Supabase (10.2 п. 5) |
| 8 | Отзыв до верификации → остановка | `comic_reject_import` переводит pending-верификации в `cancelled` (+события `verification_cancelled`); `comic_revoke_right` до подтверждения: `comic_verifier_fetch` и `comic_confirm_content` → `GATE_FAILED`/`INVALID_STATE`; загрузка страниц после этого невозможна (нет `pending`); контент не зарегистрирован и непубличен | PGlite + Local Supabase |
| 9 | Отзыв после публикации → блокировка доступа | по матрице 3.5: view больше не отдают работу/главы/страницы/тексты; `GET /api/comics/pages/[page]` → `404`; событие `right_revoked` (+ `publication_withdrawn` при полном снятии); `published_at` обнулён только при полном снятии | PGlite + Local Supabase + Playwright (моки) |
| 10 | Cookie без роли → `ROLE_REQUIRED` | аутентифицированный пользователь без активной строки в `comic_pipeline_actors` (или с другой ролью) вызывает изменяющую/read-RPC → `403`, `ROLE_REQUIRED`; legacy-cookie `anistream_admin` без Supabase-сессии → нет `auth.uid()` (`AUTH_REQUIRED` / редирект на вход); `/admin/comics` показывает «Нет доступа» | PGlite + Local Supabase + Playwright |
| 11 | Сбой верификатора → контент непубличен и запрос возобновляем | падение до `comic_confirm_content`: верификация остаётся `pending`, страницы не зарегистрированы, `comic_publish` → `GATE_FAILED` (глава остаётся `hidden`); повторный `verify-content` с тем же `verification_id` успешно подтверждает и регистрирует страницы | Local Supabase + Playwright (моки) |
| 12 | Повторный запрос ранее открытой страницы после отзыва | страница отдавалась `200`; после `comic_revoke_right` тот же URL → `404` на следующий запрос (без кеша: `Cache-Control: private, no-store`, отсутствие 307/signed URL) | Local Supabase (route против локального стека) + Playwright (моки) |
| 13 | Повреждённая/незавершённая загрузка | усечённый/пустой/отсутствующий объект → `CONTENT_MISSING` / `CONTENT_REJECTED`, верификация `rejected`, регистрации нет; повторная загрузка по тому же (занятому) пути запрещена → новая версия импорта (новый `import_id`) даёт новые пути и проходит | Local Supabase (+ PGlite) |
| 14 | Неполный набор страниц | манифест с пропуском/дублем `page_number` или >5000 страниц → `MANIFEST_INVALID` на `comic_stage_import`; `p_verified` с пропуском/лишней страницей → `CONTENT_REJECTED` | PGlite |
| 15 | Осиротевшие объекты Storage | объект в bucket без строки в `comic_chapter_pages` (отклонённый импорт, ручная загрузка service_role) не отдаётся ни одной view и недоступен через proxy (`404` по внутреннему `id` не найти), не влияет на гейты; bucket остаётся приватным | Local Supabase |
| 16 | Истечение срока без планировщика и с ним | после `valid_until` (без `comic_sync_expiry`) view пусты, proxy → `404`; запуск `comic_sync_expiry` → права `expired`, работа снята по матрице, события `right_expired` (+ `publication_withdrawn`), повторный запуск — 0 изменений | PGlite + Local Supabase |
| 17 | Отзыв/истечение `cover` | `cover_url` → `NULL` в `comic_public_works`, `comic_public_catalog`, `comic_public_relations`; метаданные и чтение доступны; `publication_status` и `published_at` не меняются | PGlite |
| 18 | Территории и язык | право с `territories`, не содержащими `'RU'` / `'WORLDWIDE'` (или `NULL` / `'{}'`) → работа/контент скрыты; `WORLDWIDE` → видны; `translation` с `language<>'ru'` не открывает hosted-контент; глава с `published_at IS NULL` или будущей датой скрыта; глава `availability='hidden'` скрыта | PGlite |
| 19 | Неизменность аудита и грантов | `UPDATE` / `DELETE` / `TRUNCATE` `comic_pipeline_events` от любой роли отвергаются; `authenticated`, `anon`, `service_role` не имеют `INSERT/UPDATE/DELETE` на таблицы pipeline; `service_role` не имеет `EXECUTE` на пользовательские RPC; `anon` не имеет `EXECUTE` ни на что, кроме публичных view | PGlite + Local Supabase |
| 20 | Публикация: гейты глав | `comic_publish` при отсутствии `terms approved` / `hosting` / `translation` / подтверждения контента у части глав: прошедшие публикуются (`availability='public'`), остальные `hidden`; при нуле прошедших → `GATE_FAILED` (`no_publishable_chapters`), статус работы не меняется | PGlite |
| 21 | Частичное скрытие при отзыве `hosting` источника | у работы два источника; отзыв `hosting` одного скрывает его главы, главы второго остаются `public`, `published_at` работы сохраняется; при потере последнего покрытия — полное снятие с `publication_withdrawn` | PGlite |

---

## 11. Первый вертикальный срез (M1) и порядок работ

**M1 — готовый к демонстрации на Local Supabase вертикальный срез** (первый результат после начала реализации):

1. Миграции 1 и 2 + PGlite-набор (10.1).
2. Local Supabase Integration-набор, включая конкурентные тесты (10.2), и обязательный job `local-contracts` в CI.
3. CLI: `stage → plan → submit → request-verification → upload → verify → register-text → status` (7.1).
4. Серверные route: `POST /api/comics/pipeline/verify-content` (7.4) и streaming-proxy `GET /api/comics/pages/[page]` (5.5).
5. `/admin/comics`: очередь, карточка импорта (метаданные, права, условия источников, отклонение импорта, публикация, отзыв права, снятие публикации), журнал аудита (8.2–8.3).
6. Playwright-сценарии с моками по 10.1; preflight-скрипт (9.2) и rollback-скрипт для пустой БД (9.4).

Вне M1 (отдельные решения после среза): автоматическая очистка осиротевших объектов Storage; бэкфилл legacy-прав; включение расписания `comic-expiry`; discovery источников и пакетные импортёры; замена зарегистрированного контента; UI управления акторами; мобильный клиент.

**Порядок работ для плана реализации** (`writing-plans`, отдельный документ после одобрения этой спецификации):

1. Миграция 1 + PGlite-тесты прав и CHECK.
2. Миграция 2 (таблицы → `comics_internal` → RPC → view → Storage policy) + PGlite-тесты, включая аудит/гранты/view-гейты.
3. Local Supabase Integration + перевод `local-contracts` в обязательный.
4. CLI.
5. Верификатор (route + внутренние вызовы) и streaming-proxy.
6. `/admin/comics` и `/api/admin/comics/*`.
7. Playwright с моками.
8. Preflight/rollback-скрипты.
9. Staging — только по отдельному разрешению владельца после проверенной резервной копии и плана восстановления; production `zroevqmqnsyglyodgunz` запрещён.

**Проверка готовности спецификации (self-review):** имена таблиц/колонок/статусов сверены с фактическими миграциями репозитория (PGlite-introspection); все 13 публичных view, роли, RPC, коды ошибок и события перечислены; незаполненных мест и заглушек нет. Открытые решения для владельца: судьба legacy-опубликованных работ при вводе территорий (принять скрытие / бэкфилл до staging); расписание для `comic_sync_expiry`; runner для обязательного `local-contracts`.






