-- GB-16 / Comics Reader rev2: hosted chapter pages, text chapters, novels and
-- volume structure. Additive only: the nine pinned public Comics views from
-- 20261225000000 are NOT touched by this migration.
--
-- Scope:
--   1. comic_works.kind accepts novel kinds: novel, light_novel, web_novel.
--   2. comic_chapter_pages  - ordered image pages of licensed_hosted chapters
--      (private Storage bucket comic-pages, storage_path never exposed publicly).
--   3. comic_chapter_texts  - text chapters/novels, a SEPARATE table (novels never
--      reuse the image pages table).
--   4. comic_volumes        - volume structure (number/title/description/date).
--   5. five NEW owner-rights public views mirroring the Stage 3 gates:
--        comic_public_hosted_chapters, comic_public_chapter_pages,
--        comic_public_chapter_texts, comic_public_volumes
--      plus the hosted chapter projection. licensed_hosted requires:
--        work gates == comic_public_works;
--        chapter public, language = 'ru', non-future date;
--        active RU source with approved terms and reading_mode = 'licensed_hosted';
--        currently valid approved hosting right (work_id, reading_source_id)
--        with evidence, reviewer and reviewed_at.
--      Text chapters require language = 'ru' and non-empty content; pages require
--      at least one page row. Non-RU and unverified rows never match.
--   6. Storage bucket comic-pages (public = false, image mime types only).
--   7. Base tables stay closed to anon/authenticated/PUBLIC: RLS on, explicit
--      service_role policies, DML grants only to service_role.
--   8. New views follow the accepted Stage 3 security model
--      (docs/comics/PUBLIC_VIEW_DEFINER_SECURITY.md): security_invoker = false,
--      security_barrier = true, revoke ALL from public/anon/authenticated, grant
--      SELECT to anon/authenticated/service_role. Never revoke from service_role.
--
-- Rollback: drop the five new views, drop comic_volumes, comic_chapter_texts,
-- comic_chapter_pages, delete the comic-pages bucket (only if empty), restore the
-- previous comic_works_kind_check. Never roll back the nine pinned views.

-- ---------------------------------------------------------------------------
-- 1. Pre-flight guard
-- ---------------------------------------------------------------------------
do $pre_guard$
declare
  missing text := '';
  rel record;
begin
  for rel in
    select name from unnest(array[
      'comic_works', 'comic_chapters', 'comic_rights', 'comic_reading_sources'
    ]) as name
  loop
    if not exists (
      select 1 from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relname = rel.name and c.relkind = 'r'
    ) then
      missing := missing || rel.name || ', ';
    end if;
  end loop;

  if missing <> '' then
    raise exception 'comics reader rev2 pre-flight failed: missing base tables: %', missing;
  end if;

  if not exists (
    select 1 from information_schema.schemata where schema_name = 'storage'
  ) then
    raise exception 'comics reader rev2 pre-flight failed: storage schema is missing';
  end if;

  if exists (
    select 1 from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relname in (
        'comic_public_hosted_chapters', 'comic_public_chapter_pages',
        'comic_public_chapter_texts', 'comic_public_volumes'
      )
      and c.relkind <> 'v'
  ) then
    raise exception 'comics reader rev2 pre-flight failed: a new view name is occupied by a non-view relation';
  end if;
end
$pre_guard$;

-- ---------------------------------------------------------------------------
-- 2. Novel kinds. Does not change any pinned public view body.
--    'unknown' is kept: it is the column default since 20261125 and existing
--    catalogue rows (staging: 216) carry it, so dropping it would fail the
--    constraint validation and break inserts that rely on the default.
-- ---------------------------------------------------------------------------
alter table public.comic_works drop constraint if exists comic_works_kind_check;
alter table public.comic_works add constraint comic_works_kind_check
  check (kind in ('manga', 'manhwa', 'manhua', 'webtoon', 'comic', 'one_shot',
                  'unknown', 'novel', 'light_novel', 'web_novel'));

-- ---------------------------------------------------------------------------
-- 3. Hosted chapter pages (images). Only for licensed_hosted chapters with an
--    approved hosting right; storage_path lives in the private comic-pages bucket.
-- ---------------------------------------------------------------------------
create table if not exists public.comic_chapter_pages (
  id uuid primary key default gen_random_uuid(),
  chapter_id uuid not null references public.comic_chapters (id) on delete cascade,
  page_number int not null,
  storage_path text not null,
  width int not null,
  height int not null,
  format text not null,
  byte_size int not null,
  checksum_sha256 text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint comic_chapter_pages_page_number_check check (page_number between 1 and 5000),
  constraint comic_chapter_pages_storage_path_check check (
    char_length(storage_path) between 1 and 400
    and storage_path ~ '^comics/[a-z0-9][a-z0-9/_-]*[.](webp|avif|jpeg|jpg|png)$'
  ),
  constraint comic_chapter_pages_width_check check (width between 1 and 20000),
  constraint comic_chapter_pages_height_check check (height between 1 and 20000),
  constraint comic_chapter_pages_format_check check (format in ('webp', 'avif', 'jpeg', 'png')),
  constraint comic_chapter_pages_format_ext_check check (
    (format = 'webp' and storage_path like '%.webp')
    or (format = 'avif' and storage_path like '%.avif')
    or (format in ('jpeg', 'jpg') and (storage_path like '%.jpeg' or storage_path like '%.jpg'))
    or (format = 'png' and storage_path like '%.png')
  ),
  constraint comic_chapter_pages_byte_size_check check (byte_size between 1 and 20971520),
  constraint comic_chapter_pages_checksum_check check (checksum_sha256 ~ '^[a-f0-9]{64}$'),
  constraint comic_chapter_pages_unique_number unique (chapter_id, page_number),
  constraint comic_chapter_pages_unique_path unique (storage_path)
);
create index if not exists comic_chapter_pages_chapter_order_idx
  on public.comic_chapter_pages (chapter_id, page_number);

comment on table public.comic_chapter_pages is
  'GB-16 ordered image pages of a licensed_hosted chapter. Internal only: served through the storage-path-free comic_public_chapter_pages view plus a signed-URL server route. Requires an approved hosting right in the read gate.';

-- ---------------------------------------------------------------------------
-- 4. Text chapters / novels. Separate table on purpose: novels never reuse
--    the image pages table.
-- ---------------------------------------------------------------------------
create table if not exists public.comic_chapter_texts (
  id uuid primary key default gen_random_uuid(),
  chapter_id uuid not null references public.comic_chapters (id) on delete cascade,
  language text not null default 'ru',
  format text not null default 'markdown',
  content text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint comic_chapter_texts_chapter_key unique (chapter_id),
  constraint comic_chapter_texts_language_check check (language = 'ru'),
  constraint comic_chapter_texts_format_check check (format in ('markdown', 'plain')),
  constraint comic_chapter_texts_content_len check (char_length(btrim(content)) between 1 and 2000000)
);

comment on table public.comic_chapter_texts is
  'GB-16 Russian text chapters and novels. One row per chapter; language is restricted to ru. Internal only: publicly readable through comic_public_chapter_texts when all work/chapter/source/terms/hosting gates pass.';

-- ---------------------------------------------------------------------------
-- 5. Volumes. Volume structure for different work types (comics, novels).
-- ---------------------------------------------------------------------------
create table if not exists public.comic_volumes (
  id uuid primary key default gen_random_uuid(),
  work_id uuid not null references public.comic_works (id) on delete cascade,
  volume_number numeric(6,2) not null,
  title_ru text,
  description_ru text,
  published_at date,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint comic_volumes_number_check check (volume_number > 0),
  constraint comic_volumes_title_len check (title_ru is null or char_length(title_ru) between 1 and 300),
  constraint comic_volumes_description_len check (description_ru is null or char_length(description_ru) <= 4000),
  constraint comic_volumes_work_number_key unique (work_id, volume_number)
);
create index if not exists comic_volumes_work_idx on public.comic_volumes (work_id, volume_number);

comment on table public.comic_volumes is
  'GB-16 volume structure of a work. Chapters reference volumes by comic_chapters.volume_number; public projection is comic_public_volumes.';

-- Updated-at triggers reuse the existing invoker touch function.
drop trigger if exists comic_chapter_pages_touch on public.comic_chapter_pages;
create trigger comic_chapter_pages_touch before update on public.comic_chapter_pages
  for each row execute function public.comic_touch_updated_at();
drop trigger if exists comic_chapter_texts_touch on public.comic_chapter_texts;
create trigger comic_chapter_texts_touch before update on public.comic_chapter_texts
  for each row execute function public.comic_touch_updated_at();
drop trigger if exists comic_volumes_touch on public.comic_volumes;
create trigger comic_volumes_touch before update on public.comic_volumes
  for each row execute function public.comic_touch_updated_at();

-- ---------------------------------------------------------------------------
-- 6. RLS and privileges for the new base tables (closed to client roles).
-- ---------------------------------------------------------------------------
alter table public.comic_chapter_pages enable row level security;
alter table public.comic_chapter_texts enable row level security;
alter table public.comic_volumes enable row level security;

revoke all on table public.comic_chapter_pages, public.comic_chapter_texts, public.comic_volumes
  from public, anon, authenticated;

grant select, insert, update, delete on table public.comic_chapter_pages, public.comic_chapter_texts, public.comic_volumes
  to service_role;

drop policy if exists comic_chapter_pages_service_all on public.comic_chapter_pages;
create policy comic_chapter_pages_service_all on public.comic_chapter_pages
  for all to service_role using (true) with check (true);
drop policy if exists comic_chapter_texts_service_all on public.comic_chapter_texts;
create policy comic_chapter_texts_service_all on public.comic_chapter_texts
  for all to service_role using (true) with check (true);
drop policy if exists comic_volumes_service_all on public.comic_volumes;
create policy comic_volumes_service_all on public.comic_volumes
  for all to service_role using (true) with check (true);

-- ---------------------------------------------------------------------------
-- 7. Private Storage bucket for hosted pages. No client policies are added on
--    storage.objects: only the server (service_role) signs download URLs.
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'comic-pages', 'comic-pages', false, 20971520,
  array['image/webp', 'image/avif', 'image/jpeg', 'image/png']
)
on conflict (id) do update set
  public = false,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

-- ---------------------------------------------------------------------------
-- 8. Owner-rights public views for hosted reading. Same gates as the Stage 3
--    views; only licensed_hosted sources with a valid hosting right qualify.
-- ---------------------------------------------------------------------------

-- 8.1 Hosted chapter list (images or text). merged in the data layer with
--     comic_public_chapters (external_link / permitted_embed).
create or replace view public.comic_public_hosted_chapters
with (security_invoker = false, security_barrier = true)
as
select
  c.id, c.work_id, c.chapter_number, c.chapter_number_text, c.chapter_kind,
  c.volume_number, c.volume_text, c.title_ru, c.language,
  case
    when exists (
      select 1 from public.comic_chapter_pages p where p.chapter_id = c.id
    ) then (select count(*)::int from public.comic_chapter_pages p where p.chapter_id = c.id)
    else 0
  end as page_count,
  c.published_at,
  s.id as reading_source_id, s.source_name, s.attribution_text,
  'licensed_hosted'::text as reading_mode,
  null::text as reading_url,
  case
    when exists (
      select 1 from public.comic_chapter_pages p where p.chapter_id = c.id
    ) then 'images'
    when exists (
      select 1 from public.comic_chapter_texts t
      where t.chapter_id = c.id and char_length(btrim(t.content)) > 0
    ) then 'text'
    else null
  end as content_type,
  coalesce((
    select array_length(regexp_split_to_array(btrim(t.content), '\s+'), 1)
    from public.comic_chapter_texts t
    where t.chapter_id = c.id and char_length(btrim(t.content)) > 0
  ), 0) as word_count
from public.comic_chapters c
join public.comic_works w on w.id = c.work_id
join public.comic_reading_sources s on s.id = c.reading_source_id
where w.publication_status = 'approved'
  and w.published_at is not null and w.published_at <= now()
  and w.title_ru is not null
  and w.title_ru_status in ('source_verified', 'editorially_verified')
  and w.is_adult = false
  and w.content_rating_status = 'verified_non_adult'
  and w.metadata_review_status = 'approved'
  and exists (
    select 1 from public.comic_rights r
    where r.work_id = w.id and r.permission = 'metadata'
      and r.reading_source_id is null and r.status = 'approved'
      and r.evidence_ref is not null and char_length(btrim(r.evidence_ref)) > 0
      and r.reviewed_by is not null and char_length(btrim(r.reviewed_by)) > 0
      and r.reviewed_at is not null
      and (r.valid_from is null or r.valid_from <= current_date)
      and (r.valid_until is null or r.valid_until >= current_date)
  )
  and c.availability = 'public' and c.language = 'ru'
  and (c.published_at is null or c.published_at <= current_date)
  and s.is_active and s.language = 'ru'
  and s.terms_review_status = 'approved'
  and s.terms_url is not null and char_length(btrim(s.terms_url)) > 0
  and s.terms_checked_at is not null
  and s.terms_reviewed_by is not null and char_length(btrim(s.terms_reviewed_by)) > 0
  and s.reading_mode = 'licensed_hosted'
  and exists (
    select 1 from public.comic_rights r
    where r.work_id = w.id and r.reading_source_id = s.id
      and r.permission = 'hosting' and r.status = 'approved'
      and r.evidence_ref is not null and char_length(btrim(r.evidence_ref)) > 0
      and r.reviewed_by is not null and char_length(btrim(r.reviewed_by)) > 0
      and r.reviewed_at is not null
      and (r.valid_from is null or r.valid_from <= current_date)
      and (r.valid_until is null or r.valid_until >= current_date)
  )
  and (
    exists (select 1 from public.comic_chapter_pages p where p.chapter_id = c.id)
    or exists (
      select 1 from public.comic_chapter_texts t
      where t.chapter_id = c.id and char_length(btrim(t.content)) > 0
    )
  );

-- 8.2 Ordered page metadata for hosted image chapters. storage_path is NOT
--     exposed: the reader asks the server route for a short-lived signed URL.
create or replace view public.comic_public_chapter_pages
with (security_invoker = false, security_barrier = true)
as
select
  p.id, p.chapter_id, c.work_id, p.page_number, p.width, p.height,
  p.format, p.byte_size, p.checksum_sha256
from public.comic_chapter_pages p
join public.comic_chapters c on c.id = p.chapter_id
join public.comic_works w on w.id = c.work_id
join public.comic_reading_sources s on s.id = c.reading_source_id
where w.publication_status = 'approved'
  and w.published_at is not null and w.published_at <= now()
  and w.title_ru is not null
  and w.title_ru_status in ('source_verified', 'editorially_verified')
  and w.is_adult = false
  and w.content_rating_status = 'verified_non_adult'
  and w.metadata_review_status = 'approved'
  and exists (
    select 1 from public.comic_rights r
    where r.work_id = w.id and r.permission = 'metadata'
      and r.reading_source_id is null and r.status = 'approved'
      and r.evidence_ref is not null and char_length(btrim(r.evidence_ref)) > 0
      and r.reviewed_by is not null and char_length(btrim(r.reviewed_by)) > 0
      and r.reviewed_at is not null
      and (r.valid_from is null or r.valid_from <= current_date)
      and (r.valid_until is null or r.valid_until >= current_date)
  )
  and c.availability = 'public' and c.language = 'ru'
  and (c.published_at is null or c.published_at <= current_date)
  and s.is_active and s.language = 'ru'
  and s.terms_review_status = 'approved'
  and s.terms_url is not null and char_length(btrim(s.terms_url)) > 0
  and s.terms_checked_at is not null
  and s.terms_reviewed_by is not null and char_length(btrim(s.terms_reviewed_by)) > 0
  and s.reading_mode = 'licensed_hosted'
  and exists (
    select 1 from public.comic_rights r
    where r.work_id = w.id and r.reading_source_id = s.id
      and r.permission = 'hosting' and r.status = 'approved'
      and r.evidence_ref is not null and char_length(btrim(r.evidence_ref)) > 0
      and r.reviewed_by is not null and char_length(btrim(r.reviewed_by)) > 0
      and r.reviewed_at is not null
      and (r.valid_from is null or r.valid_from <= current_date)
      and (r.valid_until is null or r.valid_until >= current_date)
  );

-- 8.3 Russian text chapters and novels. Content is exposed only through this
--     gated view; language is ru and content must be non-empty.
create or replace view public.comic_public_chapter_texts
with (security_invoker = false, security_barrier = true)
as
select
  t.chapter_id, c.work_id, t.language, t.format, t.content,
  char_length(t.content)::int as char_count,
  array_length(regexp_split_to_array(btrim(t.content), '\s+'), 1) as word_count,
  t.updated_at
from public.comic_chapter_texts t
join public.comic_chapters c on c.id = t.chapter_id
join public.comic_works w on w.id = c.work_id
join public.comic_reading_sources s on s.id = c.reading_source_id
where w.publication_status = 'approved'
  and w.published_at is not null and w.published_at <= now()
  and w.title_ru is not null
  and w.title_ru_status in ('source_verified', 'editorially_verified')
  and w.is_adult = false
  and w.content_rating_status = 'verified_non_adult'
  and w.metadata_review_status = 'approved'
  and exists (
    select 1 from public.comic_rights r
    where r.work_id = w.id and r.permission = 'metadata'
      and r.reading_source_id is null and r.status = 'approved'
      and r.evidence_ref is not null and char_length(btrim(r.evidence_ref)) > 0
      and r.reviewed_by is not null and char_length(btrim(r.reviewed_by)) > 0
      and r.reviewed_at is not null
      and (r.valid_from is null or r.valid_from <= current_date)
      and (r.valid_until is null or r.valid_until >= current_date)
  )
  and c.availability = 'public' and c.language = 'ru'
  and (c.published_at is null or c.published_at <= current_date)
  and s.is_active and s.language = 'ru'
  and s.terms_review_status = 'approved'
  and s.terms_url is not null and char_length(btrim(s.terms_url)) > 0
  and s.terms_checked_at is not null
  and s.terms_reviewed_by is not null and char_length(btrim(s.terms_reviewed_by)) > 0
  and s.reading_mode = 'licensed_hosted'
  and exists (
    select 1 from public.comic_rights r
    where r.work_id = w.id and r.reading_source_id = s.id
      and r.permission = 'hosting' and r.status = 'approved'
      and r.evidence_ref is not null and char_length(btrim(r.evidence_ref)) > 0
      and r.reviewed_by is not null and char_length(btrim(r.reviewed_by)) > 0
      and r.reviewed_at is not null
      and (r.valid_from is null or r.valid_from <= current_date)
      and (r.valid_until is null or r.valid_until >= current_date)
  )
  and t.language = 'ru'
  and char_length(btrim(t.content)) > 0;

-- 8.4 Volume structure of public works (same work gates as comic_public_works).
create or replace view public.comic_public_volumes
with (security_invoker = false, security_barrier = true)
as
select v.id, v.work_id, v.volume_number, v.title_ru, v.description_ru, v.published_at
from public.comic_volumes v
join public.comic_works w on w.id = v.work_id
where w.publication_status = 'approved'
  and w.published_at is not null and w.published_at <= now()
  and w.title_ru is not null
  and w.title_ru_status in ('source_verified', 'editorially_verified')
  and w.is_adult = false
  and w.content_rating_status = 'verified_non_adult'
  and w.metadata_review_status = 'approved'
  and exists (
    select 1 from public.comic_rights r
    where r.work_id = w.id and r.permission = 'metadata'
      and r.reading_source_id is null and r.status = 'approved'
      and r.evidence_ref is not null and char_length(btrim(r.evidence_ref)) > 0
      and r.reviewed_by is not null and char_length(btrim(r.reviewed_by)) > 0
      and r.reviewed_at is not null
      and (r.valid_from is null or r.valid_from <= current_date)
      and (r.valid_until is null or r.valid_until >= current_date)
  );

-- ---------------------------------------------------------------------------
-- 9. Read-only ACL boundary for the new views (same shape as Stage 3).
-- ---------------------------------------------------------------------------
revoke all on table
  public.comic_public_hosted_chapters,
  public.comic_public_chapter_pages,
  public.comic_public_chapter_texts,
  public.comic_public_volumes
from public, anon, authenticated;

grant select on table
  public.comic_public_hosted_chapters,
  public.comic_public_chapter_pages,
  public.comic_public_chapter_texts,
  public.comic_public_volumes
to anon, authenticated;

grant select on table
  public.comic_public_hosted_chapters,
  public.comic_public_chapter_pages,
  public.comic_public_chapter_texts,
  public.comic_public_volumes
to service_role;

comment on view public.comic_public_hosted_chapters is
  'GB-16 hosted chapter projection (licensed_hosted only). Runs with owner rights (security_invoker=false, security_barrier=true) BY DESIGN: work gate == comic_public_works, public RU chapter, non-future date, active RU source with approved terms and a currently valid approved hosting right; content_type=images needs page rows, content_type=text needs non-empty RU text. Accepted exception (docs/comics/PUBLIC_VIEW_DEFINER_SECURITY.md). Do NOT set security_invoker=on; client roles get SELECT only.';
comment on view public.comic_public_chapter_pages is
  'GB-16 ordered page metadata of hosted image chapters (no storage_path). Runs with owner rights (security_invoker=false, security_barrier=true) BY DESIGN with the same work/chapter/source/terms/hosting-right gates as comic_public_hosted_chapters. Accepted exception; client roles get SELECT only. Do NOT set security_invoker=on.';
comment on view public.comic_public_chapter_texts is
  'GB-16 Russian text chapters and novels (separate from image pages). Runs with owner rights (security_invoker=false, security_barrier=true) BY DESIGN with the same work/chapter/source/terms/hosting-right gates; language=ru and non-empty content only. Accepted exception; client roles get SELECT only. Do NOT set security_invoker=on.';
comment on view public.comic_public_volumes is
  'GB-16 volume structure of public works. Runs with owner rights (security_invoker=false, security_barrier=true) BY DESIGN and inherits the comic_public_works gates. Accepted exception; client roles get SELECT only. Do NOT set security_invoker=on.';

-- ---------------------------------------------------------------------------
-- 10. Post-condition guard: the migration is recorded as applied only if the
--     contract above actually holds.
-- ---------------------------------------------------------------------------
do $post_guard$
declare
  new_views text[] := array[
    'comic_public_hosted_chapters',
    'comic_public_chapter_pages',
    'comic_public_chapter_texts',
    'comic_public_volumes'
  ];
  new_tables text[] := array[
    'comic_chapter_pages',
    'comic_chapter_texts',
    'comic_volumes'
  ];
  v record;
  opts text[];
  bad text := '';
  cnt bigint;
  bucket_public boolean;
  kind_def text;
  apply_role name := current_user;
begin
  for v in select name from unnest(new_views) as name loop
    select c.reloptions into opts
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relname = v.name and c.relkind = 'v';

    if not found then
      bad := bad || format('%s: missing view; ', v.name);
      continue;
    end if;

    if opts is null or not ('security_barrier=true' = any(opts)) then
      bad := bad || format('%s: security_barrier is not true; ', v.name);
    end if;
    if opts is null
       or not (('security_invoker=false' = any(opts)) or ('security_invoker=off' = any(opts))) then
      bad := bad || format('%s: security_invoker is not false; ', v.name);
    end if;

    if not has_table_privilege('anon', format('public.%I', v.name), 'SELECT') then
      bad := bad || format('%s: anon lost SELECT; ', v.name);
    end if;
    if not has_table_privilege('authenticated', format('public.%I', v.name), 'SELECT') then
      bad := bad || format('%s: authenticated lost SELECT; ', v.name);
    end if;
    if not has_table_privilege('service_role', format('public.%I', v.name), 'SELECT') then
      bad := bad || format('%s: service_role lost SELECT; ', v.name);
    end if;

    if has_table_privilege('anon', format('public.%I', v.name), 'INSERT')
       or has_table_privilege('anon', format('public.%I', v.name), 'UPDATE')
       or has_table_privilege('anon', format('public.%I', v.name), 'DELETE')
       or has_table_privilege('anon', format('public.%I', v.name), 'TRUNCATE')
       or has_table_privilege('anon', format('public.%I', v.name), 'REFERENCES')
       or has_table_privilege('anon', format('public.%I', v.name), 'TRIGGER') then
      bad := bad || format('%s: anon has a non-SELECT privilege; ', v.name);
    end if;
    if has_table_privilege('authenticated', format('public.%I', v.name), 'INSERT')
       or has_table_privilege('authenticated', format('public.%I', v.name), 'UPDATE')
       or has_table_privilege('authenticated', format('public.%I', v.name), 'DELETE')
       or has_table_privilege('authenticated', format('public.%I', v.name), 'TRUNCATE')
       or has_table_privilege('authenticated', format('public.%I', v.name), 'REFERENCES')
       or has_table_privilege('authenticated', format('public.%I', v.name), 'TRIGGER') then
      bad := bad || format('%s: authenticated has a non-SELECT privilege; ', v.name);
    end if;
    if has_table_privilege('public', format('public.%I', v.name), 'SELECT')
       or has_table_privilege('public', format('public.%I', v.name), 'INSERT')
       or has_table_privilege('public', format('public.%I', v.name), 'UPDATE')
       or has_table_privilege('public', format('public.%I', v.name), 'DELETE') then
      bad := bad || format('%s: PUBLIC retains privileges; ', v.name);
    end if;
  end loop;

  for v in select name from unnest(new_tables) as name loop
    if has_table_privilege('anon', format('public.%I', v.name), 'SELECT')
       or has_table_privilege('anon', format('public.%I', v.name), 'INSERT')
       or has_table_privilege('anon', format('public.%I', v.name), 'UPDATE')
       or has_table_privilege('anon', format('public.%I', v.name), 'DELETE') then
      bad := bad || format('base table %s: anon has direct privileges; ', v.name);
    end if;
    if has_table_privilege('authenticated', format('public.%I', v.name), 'SELECT')
       or has_table_privilege('authenticated', format('public.%I', v.name), 'INSERT')
       or has_table_privilege('authenticated', format('public.%I', v.name), 'UPDATE')
       or has_table_privilege('authenticated', format('public.%I', v.name), 'DELETE') then
      bad := bad || format('base table %s: authenticated has direct privileges; ', v.name);
    end if;
    if has_table_privilege('public', format('public.%I', v.name), 'SELECT') then
      bad := bad || format('base table %s: PUBLIC has direct privileges; ', v.name);
    end if;
    if not has_table_privilege('service_role', format('public.%I', v.name), 'SELECT') then
      bad := bad || format('base table %s: service_role lost SELECT; ', v.name);
    end if;
  end loop;

  select b.public into bucket_public from storage.buckets b where b.id = 'comic-pages';
  if bucket_public is null then
    bad := bad || 'storage bucket comic-pages is missing; ';
  elsif bucket_public then
    bad := bad || 'storage bucket comic-pages must be private; ';
  end if;

  select pg_get_constraintdef(c.oid) into kind_def
  from pg_constraint c
  join pg_class t on t.oid = c.conrelid
  join pg_namespace n on n.oid = t.relnamespace
  where n.nspname = 'public' and t.relname = 'comic_works' and c.conname = 'comic_works_kind_check';
  if kind_def is null or kind_def not like '%novel%' or kind_def not like '%light_novel%' or kind_def not like '%web_novel%' then
    bad := bad || 'comic_works_kind_check does not accept novel kinds; ';
  end if;

  -- Live read probe as anon: new views answer through owner rights, base tables stay closed.
  if bad = '' then
    begin
      execute 'set role anon';
      for v in select name from unnest(new_views) as name loop
        execute format('select count(*)::bigint from public.%I', v.name) into cnt;
      end loop;
      begin
        execute 'select count(*)::bigint from public.comic_chapter_pages' into cnt;
        bad := bad || 'anon can read base table comic_chapter_pages directly; ';
      exception when insufficient_privilege then
        null;
      end;
      execute format('set role %I', apply_role);
    exception when others then
      begin
        execute format('set role %I', apply_role);
      exception when others then
        null;
      end;
      bad := bad || 'anon read probe failed: ' || sqlerrm || '; ';
    end;
  end if;

  if bad <> '' then
    raise exception 'comics reader rev2 post-condition failed: %', bad;
  end if;
end
$post_guard$;
