-- B3-H: editorial moderation of imported Comics metadata candidates.
--
-- B3-G turned the importer into a working pipeline (source -> candidate -> draft).
-- B3-H adds the administrative contour candidate -> moderation -> verification ->
-- publication eligibility WITHOUT granting anything automatically:
--
--   1. explicit moderation state on comic_works (independent of publication_status);
--   2. an append-only editorial audit trail (comic_moderation_events);
--   3. one atomic server-only RPC per moderator action: validation + state change +
--      exactly one audit event in the same transaction;
--   4. content rating evidence can only be recorded by that RPC, never by input.
--
-- Deliberately NOT granted here: publication (publication_status stays whatever the
-- moderator set only through publish, which has its own gate), metadata/cover rights
-- (comic_rights), chapters, reading sources, anime relations, source terms approval.
--
-- Additive only: no existing column, policy, view or row is rewritten.

-- ---------------------------------------------------------------------------
-- 1. Moderation state (orthogonal to publication_status).
-- ---------------------------------------------------------------------------
alter table public.comic_works
  add column if not exists metadata_review_status text not null default 'pending',
  add column if not exists moderation_note_internal text,
  add column if not exists duplicate_of_work_id uuid references public.comic_works (id) on delete set null,
  add column if not exists duplicate_marked_at timestamptz,
  add column if not exists title_ru_previous text,
  add column if not exists title_ru_corrected_at timestamptz,
  add column if not exists title_ru_corrected_by text;

alter table public.comic_works drop constraint if exists comic_works_metadata_review_status_check;
alter table public.comic_works add constraint comic_works_metadata_review_status_check
  check (metadata_review_status in ('pending', 'approved', 'needs_review', 'rejected', 'incomplete'));
alter table public.comic_works drop constraint if exists comic_works_moderation_note_len_check;
alter table public.comic_works add constraint comic_works_moderation_note_len_check
  check (moderation_note_internal is null or char_length(moderation_note_internal) <= 2000);
alter table public.comic_works drop constraint if exists comic_works_title_ru_previous_len_check;
alter table public.comic_works add constraint comic_works_title_ru_previous_len_check
  check (title_ru_previous is null or char_length(title_ru_previous) between 1 and 300);
alter table public.comic_works drop constraint if exists comic_works_title_ru_corrected_by_len_check;
alter table public.comic_works add constraint comic_works_title_ru_corrected_by_len_check
  check (title_ru_corrected_by is null or char_length(title_ru_corrected_by) between 1 and 64);
alter table public.comic_works drop constraint if exists comic_works_duplicate_of_check;
alter table public.comic_works add constraint comic_works_duplicate_of_check
  check (duplicate_of_work_id is null or duplicate_of_work_id <> id);
alter table public.comic_works drop constraint if exists comic_works_title_corrected_provenance_check;
alter table public.comic_works add constraint comic_works_title_corrected_provenance_check
  check (
    (title_ru_previous is null and title_ru_corrected_at is null and title_ru_corrected_by is null)
    or (title_ru_previous is not null and title_ru_corrected_at is not null and title_ru_corrected_by is not null)
  );

comment on column public.comic_works.metadata_review_status is
  'Editorial metadata review: pending/approved/needs_review/rejected/incomplete. Independent of publication_status, rights and content availability.';
comment on column public.comic_works.duplicate_of_work_id is
  'Explicit moderator decision that this row duplicates another work. The duplicate row is never merged or deleted automatically.';
comment on column public.comic_works.title_ru_previous is
  'Previous Russian title, kept when a moderator corrects title_ru. The full history is in comic_moderation_events.';

create index if not exists comic_works_metadata_review_idx
  on public.comic_works (metadata_review_status, updated_at desc);
create index if not exists comic_works_duplicate_idx
  on public.comic_works (duplicate_of_work_id) where duplicate_of_work_id is not null;

-- ---------------------------------------------------------------------------
-- 2. Append-only editorial audit trail.
-- ---------------------------------------------------------------------------
create table if not exists public.comic_moderation_events (
  id bigserial primary key,
  work_id uuid not null references public.comic_works (id) on delete restrict,
  action text not null,
  actor text not null,
  from_state jsonb not null default '{}'::jsonb,
  to_state jsonb not null default '{}'::jsonb,
  reason text,
  request_key text,
  created_at timestamptz not null default now(),
  constraint comic_moderation_events_action_check check (action in (
    'approve_metadata', 'reject_candidate', 'request_review', 'mark_possible_duplicate',
    'link_duplicate', 'correct_russian_title', 'mark_incomplete', 'record_content_rating',
    'publish'
  )),
  constraint comic_moderation_events_actor_len check (char_length(actor) between 1 and 64),
  constraint comic_moderation_events_reason_len check (reason is null or char_length(reason) between 1 and 500),
  constraint comic_moderation_events_request_key_len check (request_key is null or char_length(request_key) between 8 and 120),
  constraint comic_moderation_events_state_check check (jsonb_typeof(from_state) = 'object' and jsonb_typeof(to_state) = 'object'),
  constraint comic_moderation_events_state_size check (pg_column_size(from_state) <= 8192 and pg_column_size(to_state) <= 8192)
);
comment on table public.comic_moderation_events is
  'Append-only editorial audit trail for metadata moderation. UPDATE/DELETE/TRUNCATE are rejected by triggers.';
create index if not exists comic_moderation_events_work_idx
  on public.comic_moderation_events (work_id, created_at desc);
-- Idempotency: one event per (work, action, request_key). A repeated click or a
-- retried request cannot append a second event for the same decision.
create unique index if not exists comic_moderation_events_request_unique_idx
  on public.comic_moderation_events (work_id, action, request_key)
  where request_key is not null;

-- ---------------------------------------------------------------------------
-- 3. Append-only enforcement (same pattern as the B3-C.1 journal and B3-E events).
-- ---------------------------------------------------------------------------
create or replace function public.comic_moderation_events_append_only()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'comic_moderation_events is append-only; insert a new event instead'
    using errcode = 'restrict_violation';
end;
$$;
revoke all on function public.comic_moderation_events_append_only() from public, anon, authenticated;
grant execute on function public.comic_moderation_events_append_only() to service_role;
drop trigger if exists comic_moderation_events_no_update_delete on public.comic_moderation_events;
create trigger comic_moderation_events_no_update_delete
  before update or delete on public.comic_moderation_events
  for each row execute function public.comic_moderation_events_append_only();
drop trigger if exists comic_moderation_events_no_truncate on public.comic_moderation_events;
create trigger comic_moderation_events_no_truncate
  before truncate on public.comic_moderation_events
  for each statement execute function public.comic_moderation_events_append_only();

alter table public.comic_moderation_events enable row level security;
revoke all on table public.comic_moderation_events from public, anon, authenticated, service_role;
grant select, insert on table public.comic_moderation_events to service_role;
grant usage, select on sequence public.comic_moderation_events_id_seq to service_role;
drop policy if exists comic_moderation_events_service_select on public.comic_moderation_events;
create policy comic_moderation_events_service_select on public.comic_moderation_events
  for select to service_role using (true);
drop policy if exists comic_moderation_events_service_insert on public.comic_moderation_events;
create policy comic_moderation_events_service_insert on public.comic_moderation_events
  for insert to service_role with check (true);

-- ---------------------------------------------------------------------------
-- 4. One atomic server-only RPC per moderator action.
-- ---------------------------------------------------------------------------
-- Every branch validates the transition, writes the row, and appends exactly one
-- audit event in the same transaction. A repeated request (same request_key) or a
-- concurrent losing moderator raises B3H05 instead of duplicating state.
-- A moderation action NEVER touches comic_rights, comic_chapters,
-- comic_reading_sources, comic_adaptations, published_at or the content rating
-- columns (only record_content_rating does, and only from explicit evidence).
create or replace function public.comic_metadata_moderate(
  p_work_id uuid,
  p_action text,
  p_actor text,
  p_reason text default null,
  p_title_ru text default null,
  p_target_work_id uuid default null,
  p_request_key text default null,
  p_content_rating text default null,
  p_content_rating_evidence_url text default null
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_work public.comic_works%rowtype;
  v_from jsonb;
  v_to jsonb;
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
  v_title text := nullif(btrim(coalesce(p_title_ru, '')), '');
  v_evidence text := nullif(btrim(coalesce(p_content_rating_evidence_url, '')), '');
  v_request text := nullif(btrim(coalesce(p_request_key, '')), '');
  v_event_id bigint;
  v_existing text;
begin
  if p_actor is null or p_actor !~ '^(admin|system:[a-z0-9._-]{1,32})$' then
    raise exception 'invalid actor' using errcode = 'B3H01';
  end if;
  if p_action is null or p_action not in (
    'approve_metadata', 'reject_candidate', 'request_review', 'mark_possible_duplicate',
    'link_duplicate', 'correct_russian_title', 'mark_incomplete', 'record_content_rating',
    'publish'
  ) then
    raise exception 'unknown moderation action' using errcode = 'B3H01';
  end if;
  if v_request is not null and char_length(v_request) not between 8 and 120 then
    raise exception 'request_key length must be 8..120' using errcode = 'B3H01';
  end if;

  select * into v_work from public.comic_works where id = p_work_id;
  if not found then
    raise exception 'comic work not found' using errcode = 'B3H04';
  end if;

  if v_request is not null and exists (
    select 1 from public.comic_moderation_events
     where work_id = p_work_id and action = p_action and request_key = v_request
  ) then
    raise exception 'moderation request already applied' using errcode = 'B3H05';
  end if;

  v_from := jsonb_build_object(
    'metadata_review_status', v_work.metadata_review_status,
    'publication_status', v_work.publication_status,
    'title_ru', v_work.title_ru,
    'title_ru_status', v_work.title_ru_status,
    'duplicate_of_work_id', v_work.duplicate_of_work_id,
    'content_rating_status', v_work.content_rating_status
  );

  if p_action = 'approve_metadata' then
    if v_work.publication_status in ('rejected', 'expired') then
      raise exception 'cannot approve metadata of a rejected or expired work' using errcode = 'B3H02';
    end if;
    if v_work.duplicate_of_work_id is not null then
      raise exception 'resolve the duplicate mark before approving metadata' using errcode = 'B3H02';
    end if;
    update public.comic_works
       set metadata_review_status = 'approved', metadata_checked_at = now(), updated_at = now()
     where id = p_work_id;
  elsif p_action = 'reject_candidate' then
    if v_reason is null or char_length(v_reason) < 8 then
      raise exception 'rejection requires a reason of at least 8 characters' using errcode = 'B3H03';
    end if;
    update public.comic_works
       set metadata_review_status = 'rejected', updated_at = now()
     where id = p_work_id;
  elsif p_action = 'request_review' then
    update public.comic_works
       set metadata_review_status = 'needs_review', updated_at = now()
     where id = p_work_id;
  elsif p_action in ('mark_possible_duplicate', 'link_duplicate') then
    if p_target_work_id is null or p_target_work_id = p_work_id then
      raise exception 'duplicate target must be an exact other work id' using errcode = 'B3H03';
    end if;
    if not exists (select 1 from public.comic_works where id = p_target_work_id) then
      raise exception 'duplicate target work not found' using errcode = 'B3H04';
    end if;
    if v_work.duplicate_of_work_id is not null and v_work.duplicate_of_work_id <> p_target_work_id then
      raise exception 'work is already marked as a duplicate of another work' using errcode = 'B3H05';
    end if;
    if p_action = 'link_duplicate' and (v_reason is null or char_length(v_reason) < 8) then
      raise exception 'linking requires a confirmation reason of at least 8 characters' using errcode = 'B3H03';
    end if;
    update public.comic_works
       set duplicate_of_work_id = p_target_work_id,
           duplicate_marked_at = now(),
           updated_at = now()
     where id = p_work_id;
  elsif p_action = 'correct_russian_title' then
    if v_title is null then
      raise exception 'title_ru is required' using errcode = 'B3H03';
    end if;
    if char_length(v_title) not between 1 and 300 then
      raise exception 'title_ru length must be 1..300' using errcode = 'B3H03';
    end if;
    if v_title !~ '[А-Яа-яЁё]' then
      raise exception 'a Russian title must contain Cyrillic characters' using errcode = 'B3H03';
    end if;
    if v_title = v_work.title_ru then
      raise exception 'title_ru is unchanged' using errcode = 'B3H05';
    end if;
    update public.comic_works
       set title_ru_previous = coalesce(v_work.title_ru_previous, v_work.title_ru),
           title_ru = v_title,
           title_ru_status = 'editorially_verified',
           title_ru_corrected_at = now(),
           title_ru_corrected_by = p_actor,
           updated_at = now()
     where id = p_work_id;
  elsif p_action = 'mark_incomplete' then
    update public.comic_works
       set metadata_review_status = 'incomplete', updated_at = now()
     where id = p_work_id;
  elsif p_action = 'record_content_rating' then
    if p_content_rating is null or p_content_rating not in ('adult', 'non_adult') then
      raise exception 'content rating must be adult or non_adult' using errcode = 'B3H03';
    end if;
    if v_evidence is null or v_evidence !~ '^https://' then
      raise exception 'content rating needs an https evidence URL' using errcode = 'B3H03';
    end if;
    if v_work.is_adult and p_content_rating = 'non_adult' then
      raise exception 'work is already flagged adult' using errcode = 'B3H05';
    end if;
    update public.comic_works
       set content_rating_status = case when p_content_rating = 'adult' then 'adult' else 'verified_non_adult' end,
           content_rating_source = 'admin',
           content_rating_checked_at = now(),
           content_rating_evidence_url = v_evidence,
           is_adult = (p_content_rating = 'adult'),
           updated_at = now()
     where id = p_work_id;
  elsif p_action = 'publish' then
    -- Every independent gate is re-checked server-side; no partial pass.
    if v_work.metadata_review_status <> 'approved' then
      raise exception 'metadata is not approved' using errcode = 'B3H06';
    end if;
    if v_work.duplicate_of_work_id is not null then
      raise exception 'unresolved duplicate mark blocks publication' using errcode = 'B3H06';
    end if;
    if v_work.title_ru is null or v_work.title_ru !~ '[А-Яа-яЁё]' or v_work.title_ru_status not in ('source_verified', 'editorially_verified') then
      raise exception 'Russian title is not verified' using errcode = 'B3H06';
    end if;
    if v_work.content_rating_status not in ('verified_non_adult') or v_work.is_adult then
      raise exception 'content rating is not verified as non-adult' using errcode = 'B3H06';
    end if;
    if not exists (
      select 1 from public.comic_rights r
       where r.work_id = p_work_id and r.permission = 'metadata'
         and r.reading_source_id is null and r.status = 'approved'
         and r.evidence_ref is not null and char_length(btrim(r.evidence_ref)) > 0
         and r.reviewed_by is not null and char_length(btrim(r.reviewed_by)) > 0
         and r.reviewed_at is not null
         and (r.valid_from is null or r.valid_from <= current_date)
         and (r.valid_until is null or r.valid_until >= current_date)
    ) then
      raise exception 'metadata display right is not approved' using errcode = 'B3H06';
    end if;
    if exists (
      select 1 from public.comic_review_queue q
       where q.work_id = p_work_id
         and q.status in ('open', 'in_review')
         and q.severity = 'high'
         and q.reason in ('source_conflict', 'source_metadata_conflict', 'duplicate_alias',
                          'duplicate_external_id', 'relation_evidence_conflict',
                          'ambiguous_people_identity', 'name_mismatch')
    ) then
      raise exception 'blocking moderation findings are still open' using errcode = 'B3H06';
    end if;
    update public.comic_works
       set publication_status = 'approved', published_at = now(), updated_at = now()
     where id = p_work_id;
  end if;

  v_to := jsonb_build_object(
    'metadata_review_status', (select metadata_review_status from public.comic_works where id = p_work_id),
    'publication_status', (select publication_status from public.comic_works where id = p_work_id),
    'title_ru', (select title_ru from public.comic_works where id = p_work_id),
    'title_ru_status', (select title_ru_status from public.comic_works where id = p_work_id),
    'duplicate_of_work_id', (select duplicate_of_work_id from public.comic_works where id = p_work_id),
    'content_rating_status', (select content_rating_status from public.comic_works where id = p_work_id)
  );

  insert into public.comic_moderation_events (work_id, action, actor, from_state, to_state, reason, request_key)
  values (p_work_id, p_action, p_actor, v_from, v_to, v_reason, v_request)
  returning id into v_event_id;

  select metadata_review_status into v_existing from public.comic_works where id = p_work_id;
  return jsonb_build_object(
    'ok', true,
    'action', p_action,
    'event_id', v_event_id,
    'from_state', v_from,
    'to_state', v_to,
    'metadata_review_status', v_existing,
    'changed', v_from <> v_to
  );
end;
$$;

revoke all on function public.comic_metadata_moderate(uuid, text, text, text, text, uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.comic_metadata_moderate(uuid, text, text, text, text, uuid, text, text, text) to service_role;
comment on function public.comic_metadata_moderate(uuid, text, text, text, text, uuid, text, text, text) is
  'Atomic B3-H moderation action: validates the transition, writes one work row and appends exactly one audit event. Never grants rights, chapters or reader access.';

-- ---------------------------------------------------------------------------
-- 5. Admin read projection: queue + candidate detail in one place.
-- ---------------------------------------------------------------------------
create or replace view public.comic_metadata_moderation_queue
with (security_invoker = false, security_barrier = true)
as
select
  w.id,
  w.internal_key,
  w.slug,
  w.title_ru,
  w.title_ru_status,
  w.title_ru_previous,
  w.title_ru_corrected_at,
  w.title_ru_corrected_by,
  w.kind,
  w.source_kind_raw,
  w.publication_year,
  w.publishing_status,
  w.publication_status,
  w.metadata_review_status,
  w.moderation_note_internal,
  w.duplicate_of_work_id,
  w.duplicate_marked_at,
  w.description_ru,
  w.cover_url,
  w.genres,
  w.total_chapters_known,
  w.volumes_known,
  w.is_adult,
  w.content_rating_status,
  w.content_rating_source,
  w.content_rating_checked_at,
  w.content_rating_evidence_url,
  w.origin_source_name,
  w.origin_source_url,
  w.origin_fetched_at,
  w.metadata_checked_at,
  w.created_at,
  w.updated_at,
  (select array_agg(distinct c.role) from public.comic_credits c where c.work_id = w.id and c.role = 'author') as has_author,
  (select count(*)::int from public.comic_source_observations o where o.work_id = w.id) as observation_count,
  (select count(*)::int from public.comic_aliases a where a.work_id = w.id) as alias_count,
  (select count(*)::int from public.comic_external_ids e where e.work_id = w.id) as external_id_count,
  (select count(*)::int from public.comic_rights r where r.work_id = w.id and r.status = 'approved' and r.reading_source_id is null) as approved_metadata_rights,
  (select count(*)::int from public.comic_review_queue q where q.work_id = w.id and q.status in ('open', 'in_review')) as open_review_items,
  (select count(*)::int from public.comic_review_queue q where q.work_id = w.id and q.status in ('open', 'in_review') and q.severity = 'high') as blocking_review_items,
  (select count(*)::int from public.comic_adaptations ad where ad.comic_work_id = w.id) as adaptation_count,
  (select count(*)::int from public.comic_chapters ch where ch.work_id = w.id) as chapter_count
from public.comic_works w;
revoke all on table public.comic_metadata_moderation_queue from public, anon, authenticated;
grant select on table public.comic_metadata_moderation_queue to service_role;
comment on view public.comic_metadata_moderation_queue is
  'B3-H admin projection. Server-only: never granted to anon/authenticated, so a draft candidate cannot leak through it.';