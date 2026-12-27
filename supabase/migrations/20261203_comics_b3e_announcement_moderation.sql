-- B3-E closure: editorial moderation for the official-announcement queue.
--
-- Adds three server-only objects on top of 20261129_comics_b3e_announcement_monitor.sql:
--   * comic_announcement_ingest   - atomic monitor write (row + ingested event);
--   * comic_announcement_moderate - atomic editorial transition (validation +
--                                   announcement update + append-only event);
--   * comic_announcement_admin_queue - read projection for the admin UI.
--
-- Invariants kept by this migration:
--   * the monitor can only write pending_review rows and never touches
--     comic_adaptations, confirmation_url or confirmed_at;
--   * confirmed/delayed/cancelled/withdrawn require an official confirmation URL
--     whose host matches the candidate's own source domain;
--   * rejected requires reviewed_by/reviewed_at and a human reason;
--   * every state change writes exactly one comic_announcement_events row in the
--     same transaction, and a repeated submit is rejected instead of duplicated;
--   * no anon/authenticated execution: only service_role (server) may call these
--     functions or read the admin projection.

create or replace function public.comic_announcement_ingest(
  p_source_slug text,
  p_items jsonb,
  p_actor text default 'monitor'
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $b3e_ingest$
declare
  v_source public.comic_announcement_sources%rowtype;
  v_item jsonb;
  v_url text;
  v_host text;
  v_id uuid;
  v_inserted int := 0;
  v_total int := 0;
begin
  if p_actor is null or p_actor !~ '^(monitor|admin|system:[a-z0-9._-]{1,32})$' then
    raise exception 'invalid actor' using errcode = 'B3E03';
  end if;
  select * into v_source
    from public.comic_announcement_sources
   where slug = p_source_slug and is_enabled;
  if not found then
    raise exception 'unknown or disabled source: %', p_source_slug using errcode = 'B3E04';
  end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' then
    raise exception 'p_items must be a JSON array' using errcode = 'B3E03';
  end if;
  if jsonb_array_length(p_items) > 200 then
    raise exception 'too many items in one ingest call' using errcode = 'B3E03';
  end if;
  for v_item in select * from jsonb_array_elements(p_items) loop
    v_total := v_total + 1;
    v_url := nullif(btrim(v_item->>'url'), '');
    if v_url is null or v_url !~ '^https://[^[:space:]]+$' then
      raise exception 'item url must be an absolute https URL' using errcode = 'B3E03';
    end if;
    if coalesce(char_length(v_item->>'item_key'), 0) not between 1 and 512 then
      raise exception 'item_key length must be 1..512' using errcode = 'B3E03';
    end if;
    if coalesce(char_length(btrim(v_item->>'title')), 0) not between 1 and 500 then
      raise exception 'title length must be 1..500' using errcode = 'B3E03';
    end if;
    if coalesce(v_item->>'content_hash', '') !~ '^[a-f0-9]{64}$' then
      raise exception 'content_hash must be 64 lowercase hex characters' using errcode = 'B3E03';
    end if;
    v_host := lower(split_part(regexp_replace(v_url, '^https://', ''), '/', 1));
    v_host := split_part(v_host, ':', 1);
    if v_host <> lower(v_source.domain) and v_host not like '%.' || lower(v_source.domain) then
      raise exception 'item url host does not match source domain %', v_source.domain using errcode = 'B3E03';
    end if;
    insert into public.comic_adaptation_announcements
      (source_id, item_key, title, summary, url, published_at, detected_keywords,
       status, content_hash, raw_payload)
    values (
      v_source.id,
      v_item->>'item_key',
      btrim(v_item->>'title'),
      nullif(left(coalesce(v_item->>'summary', ''), 4000), ''),
      v_url,
      case when coalesce(btrim(v_item->>'published_at'), '') = '' then null
           else (v_item->>'published_at')::timestamptz end,
      array(select jsonb_array_elements_text(coalesce(v_item->'detected_keywords', '[]'::jsonb))),
      'pending_review',
      v_item->>'content_hash',
      jsonb_build_object(
        'strength', coalesce(nullif(v_item->>'strength', ''), 'none'),
        'rumour', coalesce(v_item->>'rumour', 'false') in ('true', 't', '1'),
        'monitor', 'b3e',
        'ingested_via', coalesce(nullif(v_item->>'ingested_via', ''), 'feed')
      )
    )
    on conflict (source_id, item_key) do nothing
    returning id into v_id;
    if v_id is not null then
      insert into public.comic_announcement_events
        (announcement_id, event_type, from_status, to_status, actor, detail)
      values (
        v_id, 'ingested', null, 'pending_review', p_actor,
        jsonb_build_object(
          'source', v_source.slug,
          'strength', coalesce(nullif(v_item->>'strength', ''), 'none'),
          'keywords', coalesce(v_item->'detected_keywords', '[]'::jsonb)
        )
      );
      v_inserted := v_inserted + 1;
      v_id := null;
    end if;
  end loop;
  return jsonb_build_object(
    'inserted', v_inserted,
    'duplicates', v_total - v_inserted,
    'source_id', v_source.id,
    'status', 'pending_review'
  );
end;
$b3e_ingest$;
revoke all on function public.comic_announcement_ingest(text, jsonb, text) from public, anon, authenticated;
grant execute on function public.comic_announcement_ingest(text, jsonb, text) to service_role;
comment on function public.comic_announcement_ingest(text, jsonb, text) is
  'Atomic monitor ingest: inserts pending_review candidates plus their ingested events, never confirms or links. service_role only.';

create or replace function public.comic_announcement_moderate(
  p_announcement_id uuid,
  p_action text,
  p_actor text,
  p_reason text default null,
  p_confirmation_url text default null,
  p_comic_work_id uuid default null,
  p_anime_id int default null,
  p_note text default null
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $b3e_moderate$
declare
  v_row public.comic_adaptation_announcements%rowtype;
  v_source public.comic_announcement_sources%rowtype;
  v_target text;
  v_url text;
  v_host text;
  v_confirmed_at timestamptz;
  v_event_id bigint;
  v_detail jsonb;
begin
  if p_actor is null or p_actor !~ '^(admin|system:[a-z0-9._-]{1,32})$' then
    raise exception 'invalid actor' using errcode = 'B3E03';
  end if;
  select a.* into v_row
    from public.comic_adaptation_announcements a
   where a.id = p_announcement_id
   for update;
  if not found then
    raise exception 'announcement not found' using errcode = 'B3E04';
  end if;
  select * into v_source from public.comic_announcement_sources where id = v_row.source_id;

  if p_action = 'note' then
    if coalesce(btrim(p_note), '') = '' or char_length(p_note) > 2000 then
      raise exception 'note text must be 1..2000 characters' using errcode = 'B3E03';
    end if;
    if exists (
      select 1 from public.comic_announcement_events e
       where e.announcement_id = v_row.id
         and e.event_type = 'note'
         and e.actor = p_actor
         and e.detail->>'kind' = 'note'
         and e.detail->>'text' = btrim(p_note)
         and e.created_at > now() - interval '60 seconds'
    ) then
      raise exception 'duplicate action' using errcode = 'B3E05';
    end if;
    insert into public.comic_announcement_events
      (announcement_id, event_type, from_status, to_status, actor, detail)
    values (v_row.id, 'note', v_row.status, v_row.status, p_actor,
      jsonb_build_object('kind', 'note', 'text', btrim(p_note)))
    returning id into v_event_id;
    return jsonb_build_object('ok', true, 'status', v_row.status, 'from_status', v_row.status,
      'event_id', v_event_id, 'changed', false);
  end if;

  if p_action = 'start_review' then
    if v_row.status not in ('pending_review', 'rumour') then
      raise exception 'review can only start from the queue' using errcode = 'B3E02';
    end if;
    if exists (
      select 1 from public.comic_announcement_events e
       where e.announcement_id = v_row.id
         and e.event_type = 'note'
         and e.actor = p_actor
         and e.detail->>'kind' = 'review_started'
         and e.created_at > now() - interval '60 seconds'
    ) then
      raise exception 'duplicate action' using errcode = 'B3E05';
    end if;
    update public.comic_adaptation_announcements
       set reviewed_by = left(p_actor, 64), reviewed_at = now()
     where id = v_row.id;
    insert into public.comic_announcement_events
      (announcement_id, event_type, from_status, to_status, actor, detail)
    values (v_row.id, 'note', v_row.status, v_row.status, p_actor,
      jsonb_build_object('kind', 'review_started'))
    returning id into v_event_id;
    return jsonb_build_object('ok', true, 'status', v_row.status, 'from_status', v_row.status,
      'event_id', v_event_id, 'changed', false);
  end if;

  if p_action = 'link' then
    if v_row.comic_work_id is not distinct from p_comic_work_id
       and v_row.anime_id is not distinct from p_anime_id then
      raise exception 'duplicate action' using errcode = 'B3E05';
    end if;
    if p_comic_work_id is not null and not exists (
      select 1 from public.comic_works w where w.id = p_comic_work_id
    ) then
      raise exception 'unknown comic_work_id' using errcode = 'B3E03';
    end if;
    if p_anime_id is not null and not exists (
      select 1 from public.titles t where t.id = p_anime_id
    ) then
      raise exception 'unknown anime_id' using errcode = 'B3E03';
    end if;
    update public.comic_adaptation_announcements
       set comic_work_id = p_comic_work_id,
           anime_id = p_anime_id
     where id = v_row.id;
    insert into public.comic_announcement_events
      (announcement_id, event_type, from_status, to_status, actor, detail)
    values (v_row.id, 'linked', v_row.status, v_row.status, p_actor,
      jsonb_build_object('comic_work_id', p_comic_work_id, 'anime_id', p_anime_id,
        'cleared', p_comic_work_id is null and p_anime_id is null))
    returning id into v_event_id;
    return jsonb_build_object('ok', true, 'status', v_row.status, 'from_status', v_row.status,
      'event_id', v_event_id, 'changed', true);
  end if;

  -- Action names are the target status for the confirmed family, so the client
  -- can pass the same vocabulary it renders. Short aliases stay accepted for
  -- callers written against the earlier draft of this contract.
  v_target := case p_action
    when 'confirm' then 'confirmed'
    when 'reject' then 'rejected'
    when 'delay' then 'delayed'
    when 'delayed' then 'delayed'
    when 'cancel' then 'cancelled'
    when 'cancelled' then 'cancelled'
    when 'withdraw' then 'withdrawn'
    when 'withdrawn' then 'withdrawn'
    when 'requeue' then 'pending_review'
    else null
  end;
  if v_target is null then
    raise exception 'unsupported action' using errcode = 'B3E01';
  end if;
  if v_row.status = v_target then
    raise exception 'duplicate action: status is already %', v_target using errcode = 'B3E05';
  end if;
  if not (
       (v_target = 'rejected' and v_row.status in ('pending_review', 'rumour'))
    or (v_target = 'confirmed' and v_row.status in ('pending_review', 'delayed'))
    -- Lifecycle: a candidate can be delayed or called off before it is ever
    -- confirmed (docs/comics/B3E_CLOSURE_REPORT.md, "Lifecycle"). Each of these
    -- statuses still requires an official confirmation URL, so a missing URL is
    -- rejected by the CHECK constraint below rather than silently accepted.
    or (v_target in ('delayed', 'cancelled', 'withdrawn') and v_row.status in ('pending_review', 'confirmed', 'delayed'))
    or (v_target = 'pending_review' and v_row.status in ('rumour', 'rejected', 'confirmed', 'delayed', 'cancelled', 'withdrawn'))
  ) then
    raise exception 'status transition % -> % is not allowed', v_row.status, v_target
      using errcode = 'B3E02';
  end if;

  if v_target = 'pending_review' then
    update public.comic_adaptation_announcements
       set status = 'pending_review',
           confirmation_url = null,
           confirmed_at = null
     where id = v_row.id;
    v_url := null;
  else
    if v_target = 'rejected' then
      if coalesce(char_length(btrim(p_reason)), 0) not between 5 and 500 then
        raise exception 'rejection reason must be 5..500 characters' using errcode = 'B3E03';
      end if;
      v_url := null;
      v_confirmed_at := null;
    else
      v_url := nullif(btrim(p_confirmation_url), '');
      if v_url is null or v_url !~ '^https://[^[:space:]]+$' then
        raise exception 'confirmation_url must be an absolute https URL' using errcode = 'B3E03';
      end if;
      if char_length(v_url) > 1000 then
        raise exception 'confirmation_url is too long' using errcode = 'B3E03';
      end if;
      v_host := lower(split_part(regexp_replace(v_url, '^https://', ''), '/', 1));
      v_host := split_part(v_host, ':', 1);
      if v_host <> lower(v_source.domain) and v_host not like '%.' || lower(v_source.domain) then
        raise exception 'confirmation_url host does not match source domain %', v_source.domain
          using errcode = 'B3E03';
      end if;
      v_confirmed_at := coalesce(v_row.confirmed_at, now());
    end if;
    update public.comic_adaptation_announcements
       set status = v_target,
           confirmation_url = v_url,
           confirmed_at = v_confirmed_at,
           reviewed_by = left(p_actor, 64),
           reviewed_at = now()
     where id = v_row.id;
  end if;

  v_detail := jsonb_build_object(
    'action', p_action,
    'reason', nullif(btrim(p_reason), ''),
    'confirmation_url', v_url
  );
  insert into public.comic_announcement_events
    (announcement_id, event_type, from_status, to_status, actor, detail)
  values (v_row.id, 'status_changed', v_row.status, v_target, p_actor, v_detail)
  returning id into v_event_id;
  return jsonb_build_object('ok', true, 'status', v_target, 'from_status', v_row.status,
    'event_id', v_event_id, 'changed', true);
end;
$b3e_moderate$;
revoke all on function public.comic_announcement_moderate(uuid, text, text, text, text, uuid, int, text) from public, anon, authenticated;
grant execute on function public.comic_announcement_moderate(uuid, text, text, text, text, uuid, int, text) to service_role;
comment on function public.comic_announcement_moderate(uuid, text, text, text, text, uuid, int, text) is
  'Atomic editorial transition: validates the queue state, official confirmation URL and links, updates the candidate and appends exactly one event. service_role only.';

create index if not exists comic_announcement_events_actor_idx
  on public.comic_announcement_events (announcement_id, actor, created_at desc);

create or replace view public.comic_announcement_admin_queue
with (security_invoker = false, security_barrier = true)
as
select
  a.id,
  a.status,
  a.title,
  a.summary,
  a.url,
  a.published_at,
  a.observed_at,
  a.detected_keywords,
  a.confirmation_url,
  a.confirmed_at,
  a.reviewed_by,
  a.reviewed_at,
  a.comic_work_id,
  w.title_ru as comic_work_title,
  w.slug as comic_work_slug,
  a.anime_id,
  coalesce(t.title_ru, t.title_en) as anime_title,
  t.slug as anime_slug,
  s.id as source_id,
  s.slug as source_slug,
  s.name as source_name,
  s.domain as source_domain,
  s.kind as source_kind,
  s.is_official as source_is_official,
  coalesce(a.raw_payload->>'strength', 'none') as signal_strength,
  coalesce(a.raw_payload->>'rumour', 'false') in ('true', 't', '1') as is_rumour,
  coalesce(a.raw_payload->>'ingested_via', 'feed') as ingested_via,
  (select count(*)::int from public.comic_announcement_events e where e.announcement_id = a.id) as event_count,
  (select max(e.created_at) from public.comic_announcement_events e where e.announcement_id = a.id) as last_event_at
from public.comic_adaptation_announcements a
join public.comic_announcement_sources s on s.id = a.source_id
left join public.comic_works w on w.id = a.comic_work_id
left join public.titles t on t.id = a.anime_id;
revoke all on table public.comic_announcement_admin_queue from public, anon, authenticated;
grant select on table public.comic_announcement_admin_queue to service_role;
comment on view public.comic_announcement_admin_queue is
  'Admin-only announcement queue projection (candidate + source allowlist + linked work/anime). Reads the private queue, so it is granted to service_role only and never exposed publicly.';
