-- 20261227: AniNova User Platform — Direction B: social graph, reviews, feed, clubs, reco feedback.
-- Additive and idempotent. No production assumptions, no data deletion.

-- ---------------------------------------------------------------------------
-- 1. Blocks + follows (private profiles need pending requests)
-- ---------------------------------------------------------------------------
create table if not exists public.user_blocks (
  blocker_id uuid not null references auth.users on delete cascade,
  blocked_id uuid not null references auth.users on delete cascade,
  created_at timestamptz not null default now(),
  primary key (blocker_id, blocked_id),
  constraint user_blocks_no_self check (blocker_id <> blocked_id)
);
alter table public.user_blocks enable row level security;
drop policy if exists user_blocks_select_own on public.user_blocks;
create policy user_blocks_select_own on public.user_blocks for select to authenticated
  using ((select auth.uid()) = blocker_id or (select auth.uid()) = blocked_id);
drop policy if exists user_blocks_insert_own on public.user_blocks;
create policy user_blocks_insert_own on public.user_blocks for insert to authenticated
  with check ((select auth.uid()) = blocker_id);
drop policy if exists user_blocks_delete_own on public.user_blocks;
create policy user_blocks_delete_own on public.user_blocks for delete to authenticated
  using ((select auth.uid()) = blocker_id);
revoke all on public.user_blocks from anon;

create or replace function public.social_try_uuid(p text)
returns uuid language plpgsql immutable as $$
begin
  return p::uuid;
exception when others then
  return null;
end $$;
revoke all on function public.social_try_uuid(text) from public;
grant execute on function public.social_try_uuid(text) to anon, authenticated, service_role;

create or replace function public.social_blocked(p_a uuid, p_b uuid)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select p_a is not null and p_b is not null and exists (
    select 1 from public.user_blocks b
    where (b.blocker_id = p_a and b.blocked_id = p_b) or (b.blocker_id = p_b and b.blocked_id = p_a)
  );
$$;
revoke all on function public.social_blocked(uuid, uuid) from public;
grant execute on function public.social_blocked(uuid, uuid) to anon, authenticated, service_role;

alter table public.follows add column if not exists status text not null default 'accepted';
alter table public.follows drop constraint if exists follows_status_check;
alter table public.follows add constraint follows_status_check check (status in ('pending', 'accepted'));
alter table public.follows drop constraint if exists follows_no_self;
alter table public.follows add constraint follows_no_self check (follower_id <> following_id);
create index if not exists follows_following_status_idx on public.follows (following_id, status);

drop policy if exists follows_select_all on public.follows;
drop policy if exists follows_select_visible on public.follows;
create policy follows_select_visible on public.follows for select to authenticated
  using ((select auth.uid()) = follower_id or (select auth.uid()) = following_id);
-- pending requests are visible only to the two parties; all graph reads go through RPC below.

-- ---------------------------------------------------------------------------
-- 2. Social graph RPCs (resolve username server-side; auth.uid() only)
-- ---------------------------------------------------------------------------
create or replace function public.social_follow(p_username text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_me uuid := auth.uid();
  v_target uuid;
  v_vis text;
  v_status text;
  v_result text;
begin
  if v_me is null then raise exception 'authentication required'; end if;
  select p.user_id, p.visibility into v_target, v_vis
    from public.profiles p
   where p.username is not null and lower(p.username) = lower(btrim(coalesce(p_username, '')))
   limit 1;
  if v_target is null then raise exception 'user not found'; end if;
  if v_target = v_me then raise exception 'cannot follow self'; end if;
  if public.social_blocked(v_me, v_target) then raise exception 'blocked'; end if;
  v_status := case when v_vis = 'private' then 'pending' else 'accepted' end;
  insert into public.follows (follower_id, following_id, status)
  values (v_me, v_target, v_status)
  on conflict (follower_id, following_id) do update
    set status = case when public.follows.status = 'accepted' then 'accepted' else excluded.status end;
  select f.status into v_result from public.follows f
   where f.follower_id = v_me and f.following_id = v_target;
  return jsonb_build_object('status', v_result);
end $$;
revoke all on function public.social_follow(text) from public, anon;
grant execute on function public.social_follow(text) to authenticated;

create or replace function public.social_unfollow(p_username text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_me uuid := auth.uid();
  v_target uuid;
begin
  if v_me is null then raise exception 'authentication required'; end if;
  select p.user_id into v_target from public.profiles p
   where p.username is not null and lower(p.username) = lower(btrim(coalesce(p_username, ''))) limit 1;
  if v_target is null then raise exception 'user not found'; end if;
  delete from public.follows where follower_id = v_me and following_id = v_target;
  return jsonb_build_object('status', 'none');
end $$;
revoke all on function public.social_unfollow(text) from public, anon;
grant execute on function public.social_unfollow(text) to authenticated;

create or replace function public.social_respond_follow(p_username text, p_accept boolean)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_me uuid := auth.uid();
  v_follower uuid;
begin
  if v_me is null then raise exception 'authentication required'; end if;
  select p.user_id into v_follower from public.profiles p
   where p.username is not null and lower(p.username) = lower(btrim(coalesce(p_username, ''))) limit 1;
  if v_follower is null then raise exception 'user not found'; end if;
  if public.social_blocked(v_me, v_follower) then
    delete from public.follows where follower_id = v_follower and following_id = v_me;
    raise exception 'blocked';
  end if;
  if not exists (select 1 from public.follows f where f.follower_id = v_follower and f.following_id = v_me and f.status = 'pending') then
    raise exception 'request not found';
  end if;
  if coalesce(p_accept, false) then
    update public.follows set status = 'accepted' where follower_id = v_follower and following_id = v_me;
    return jsonb_build_object('status', 'accepted');
  end if;
  delete from public.follows where follower_id = v_follower and following_id = v_me;
  return jsonb_build_object('status', 'rejected');
end $$;
revoke all on function public.social_respond_follow(text, boolean) from public, anon;
grant execute on function public.social_respond_follow(text, boolean) to authenticated;

create or replace function public.social_block(p_username text, p_block boolean)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_me uuid := auth.uid();
  v_target uuid;
begin
  if v_me is null then raise exception 'authentication required'; end if;
  select p.user_id into v_target from public.profiles p
   where p.username is not null and lower(p.username) = lower(btrim(coalesce(p_username, ''))) limit 1;
  if v_target is null then raise exception 'user not found'; end if;
  if v_target = v_me then raise exception 'cannot block self'; end if;
  if coalesce(p_block, false) then
    insert into public.user_blocks (blocker_id, blocked_id) values (v_me, v_target)
    on conflict (blocker_id, blocked_id) do nothing;
    delete from public.follows
     where (follower_id = v_me and following_id = v_target) or (follower_id = v_target and following_id = v_me);
    return jsonb_build_object('blocked', true);
  end if;
  delete from public.user_blocks where blocker_id = v_me and blocked_id = v_target;
  return jsonb_build_object('blocked', false);
end $$;
revoke all on function public.social_block(text, boolean) from public, anon;
grant execute on function public.social_block(text, boolean) to authenticated;

create or replace function public.social_graph(p_username text)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_me uuid := auth.uid();
  v_target uuid;
  v_vis text;
  v_blocked boolean := false;
  v_allowed boolean := false;
  v_following boolean := false;
  v_requested boolean := false;
  v_follows_me boolean := false;
  v_incoming boolean := false;
  v_followers jsonb := '[]'::jsonb;
  v_following_list jsonb := '[]'::jsonb;
  v_followers_count integer := 0;
  v_following_count integer := 0;
begin
  select p.user_id, p.visibility into v_target, v_vis
    from public.profiles p
   where p.username is not null and lower(p.username) = lower(btrim(coalesce(p_username, ''))) limit 1;
  if v_target is null then return null; end if;
  v_blocked := public.social_blocked(v_me, v_target);
  v_following := v_me is not null and exists (
    select 1 from public.follows f where f.follower_id = v_me and f.following_id = v_target and f.status = 'accepted');
  v_requested := v_me is not null and exists (
    select 1 from public.follows f where f.follower_id = v_me and f.following_id = v_target and f.status = 'pending');
  v_follows_me := v_me is not null and not v_blocked and exists (
    select 1 from public.follows f where f.follower_id = v_target and f.following_id = v_me and f.status = 'accepted');
  v_incoming := v_me is not null and not v_blocked and exists (
    select 1 from public.follows f where f.follower_id = v_target and f.following_id = v_me and f.status = 'pending');
  v_allowed := not v_blocked and (v_me = v_target or coalesce(v_vis, 'public') = 'public' or v_following);
  if v_allowed then
    select count(*) into v_followers_count from public.follows f where f.following_id = v_target and f.status = 'accepted';
    select count(*) into v_following_count from public.follows f where f.follower_id = v_target and f.status = 'accepted';
    select coalesce(jsonb_agg(jsonb_build_object('username', x.username, 'display_name', x.display_name, 'avatar_url', x.avatar_url) order by x.created_at desc), '[]'::jsonb)
      into v_followers
      from (
        select pr.username, pr.display_name, pr.avatar_url, f.created_at
          from public.follows f join public.profiles pr on pr.user_id = f.follower_id
         where f.following_id = v_target and f.status = 'accepted' and pr.username is not null
           and not public.social_blocked(v_me, pr.user_id)
         order by f.created_at desc limit 100) x;
    select coalesce(jsonb_agg(jsonb_build_object('username', x.username, 'display_name', x.display_name, 'avatar_url', x.avatar_url) order by x.created_at desc), '[]'::jsonb)
      into v_following_list
      from (
        select pr.username, pr.display_name, pr.avatar_url, f.created_at
          from public.follows f join public.profiles pr on pr.user_id = f.following_id
         where f.follower_id = v_target and f.status = 'accepted' and pr.username is not null
           and not public.social_blocked(v_me, pr.user_id)
         order by f.created_at desc limit 100) x;
  end if;
  return jsonb_build_object(
    'username', p_username,
    'is_self', v_me is not null and v_me = v_target,
    'authenticated', v_me is not null,
    'is_blocked', v_blocked,
    'is_following', v_following,
    'follow_requested', v_requested,
    'follows_me', v_follows_me,
    'incoming_request', v_incoming,
    'can_view_connections', v_allowed,
    'followers_count', case when v_allowed then v_followers_count else null end,
    'following_count', case when v_allowed then v_following_count else null end,
    'followers', case when v_allowed then v_followers else '[]'::jsonb end,
    'following', case when v_allowed then v_following_list else '[]'::jsonb end
  );
end $$;
revoke all on function public.social_graph(text) from public;
grant execute on function public.social_graph(text) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- 3. Reviews: spoilers, soft delete, one active rating per user per work
-- ---------------------------------------------------------------------------
alter table public.reviews add column if not exists kind text not null default 'anime';
alter table public.reviews add column if not exists is_spoiler boolean not null default false;
alter table public.reviews add column if not exists deleted_at timestamptz;
alter table public.reviews add column if not exists updated_at timestamptz not null default now();
alter table public.reviews add column if not exists reply_to_id text references public.reviews (id) on delete set null;
alter table public.reviews drop constraint if exists reviews_kind_check;
alter table public.reviews add constraint reviews_kind_check check (kind in ('anime', 'comics'));
alter table public.reviews drop constraint if exists reviews_text_length_check;
alter table public.reviews add constraint reviews_text_length_check check (char_length(text) between 1 and 4000);
alter table public.reviews drop constraint if exists reviews_rating_check;
alter table public.reviews add constraint reviews_rating_check check (rating is null or rating between 1 and 10);

create unique index if not exists reviews_one_active_rating
  on public.reviews (user_id, kind, slug)
  where parent is null and rating is not null and deleted_at is null;
create index if not exists reviews_work_active_idx on public.reviews (kind, slug, ts desc) where deleted_at is null;
create index if not exists reviews_parent_active_idx on public.reviews (parent, ts) where deleted_at is null;

drop policy if exists reviews_read on public.reviews;
create policy reviews_read on public.reviews for select using (deleted_at is null);
drop policy if exists reviews_insert_authenticated on public.reviews;
create policy reviews_insert_authenticated on public.reviews for insert to authenticated
  with check ((select auth.uid()) is not null and user_id = (select auth.uid())::text);

revoke update, delete on public.reviews from anon;

create or replace function public.social_delete_review(p_id text)
returns boolean language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_me uuid := auth.uid();
  v_row public.reviews%rowtype;
begin
  if v_me is null then raise exception 'authentication required'; end if;
  select * into v_row from public.reviews where id = p_id and deleted_at is null;
  if not found or v_row.user_id is distinct from v_me::text then return false; end if;
  if v_row.parent is null then
    update public.reviews set deleted_at = now(), updated_at = now() where parent = p_id and deleted_at is null;
  end if;
  update public.reviews set deleted_at = now(), updated_at = now() where id = p_id;
  return true;
end $$;
revoke all on function public.social_delete_review(text) from public, anon;
grant execute on function public.social_delete_review(text) to authenticated;

create or replace function public.social_reviews_list(
  p_kind text, p_work_id text, p_sort text default 'new', p_limit integer default 20, p_offset integer default 0
) returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_me uuid := auth.uid();
  v_limit integer := greatest(1, least(50, coalesce(p_limit, 20)));
  v_offset integer := greatest(0, coalesce(p_offset, 0));
  v_sort text := case when p_sort in ('new', 'rating', 'helpful') then p_sort else 'new' end;
  v_items jsonb;
  v_total integer;
  v_avg numeric;
begin
  if coalesce(p_kind, '') not in ('anime', 'comics') or coalesce(btrim(p_work_id), '') = '' then
    return jsonb_build_object('items', '[]'::jsonb, 'total', 0, 'count', 0, 'average', 0);
  end if;
  with base as (
    select r.*, p.username, p.display_name, p.avatar_url
      from public.reviews r
      left join public.profiles p on p.user_id = public.social_try_uuid(r.user_id)
     where r.deleted_at is null and r.parent is null and r.rating is not null
       and r.kind = p_kind and r.slug = p_work_id
       and (p.user_id is null or p.visibility = 'public' or p.user_id = v_me)
       and (v_me is null or not public.social_blocked(v_me, public.social_try_uuid(r.user_id)))
  )
  select count(*), round(avg(rating)::numeric, 2) into v_total, v_avg from base;
  with base as (
    select r.*, p.username, p.display_name, p.avatar_url
      from public.reviews r
      left join public.profiles p on p.user_id = public.social_try_uuid(r.user_id)
     where r.deleted_at is null and r.parent is null and r.rating is not null
       and r.kind = p_kind and r.slug = p_work_id
       and (p.user_id is null or p.visibility = 'public' or p.user_id = v_me)
       and (v_me is null or not public.social_blocked(v_me, public.social_try_uuid(r.user_id)))
     order by
       case when v_sort = 'rating' then r.rating end desc nulls last,
       case when v_sort = 'helpful' then (r.likes - r.dislikes) end desc nulls last,
       r.ts desc, r.id desc
     limit v_limit offset v_offset
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', b.id, 'kind', b.kind, 'work_id', b.slug, 'rating', b.rating,
    'text', case when b.is_spoiler and b.user_id is distinct from v_me::text then null else b.text end,
    'is_spoiler', b.is_spoiler, 'likes', b.likes, 'dislikes', b.dislikes,
    'created_at', to_timestamp(b.ts / 1000.0), 'updated_at', b.updated_at,
    'is_own', v_me is not null and b.user_id = v_me::text,
    'author', jsonb_build_object('username', b.username, 'display_name', b.display_name, 'avatar_url', b.avatar_url),
    'my_reaction', (select rr.kind from public.review_reactions rr where rr.review_id = b.id and rr.user_id = v_me::text limit 1),
    'comments_count', (select count(*) from public.reviews c where c.parent = b.id and c.deleted_at is null)
  ) order by
    case when v_sort = 'rating' then b.rating end desc nulls last,
    case when v_sort = 'helpful' then (b.likes - b.dislikes) end desc nulls last,
    b.ts desc, b.id desc), '[]'::jsonb)
  into v_items from base b;
  return jsonb_build_object('items', v_items, 'total', v_total, 'count', v_total, 'average', coalesce(v_avg, 0));
end $$;
revoke all on function public.social_reviews_list(text, text, text, integer, integer) from public, anon;
grant execute on function public.social_reviews_list(text, text, text, integer, integer) to anon, authenticated;

create or replace function public.social_comments_list(p_review_id text)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_me uuid := auth.uid();
  v_root public.reviews%rowtype;
  v_root_author public.profiles%rowtype;
  v_items jsonb;
begin
  select * into v_root from public.reviews where id = p_review_id and deleted_at is null;
  if not found then return '[]'::jsonb; end if;
  select * into v_root_author from public.profiles where user_id = public.social_try_uuid(v_root.user_id);
  if v_me is not null and public.social_blocked(v_me, public.social_try_uuid(v_root.user_id)) then return '[]'::jsonb; end if;
  if v_root_author.user_id is not null and v_root_author.visibility = 'private' and v_root_author.user_id is distinct from v_me then return '[]'::jsonb; end if;
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', c.id, 'parent', c.parent, 'reply_to_id', c.reply_to_id,
      'text', case when c.is_spoiler and c.user_id is distinct from v_me::text then null else c.text end,
      'is_spoiler', c.is_spoiler, 'created_at', to_timestamp(c.ts / 1000.0),
      'likes', c.likes, 'dislikes', c.dislikes,
      'is_own', v_me is not null and c.user_id = v_me::text,
      'author', jsonb_build_object('username', p.username, 'display_name', p.display_name, 'avatar_url', p.avatar_url)
    ) order by c.ts asc, c.id asc), '[]'::jsonb)
    into v_items
    from public.reviews c
    left join public.profiles p on p.user_id = public.social_try_uuid(c.user_id)
   where c.parent = p_review_id and c.deleted_at is null
     and (p.user_id is null or p.visibility = 'public' or p.user_id = v_me)
     and (v_me is null or not public.social_blocked(v_me, public.social_try_uuid(c.user_id)));
  return v_items;
end $$;
revoke all on function public.social_comments_list(text) from public, anon;
grant execute on function public.social_comments_list(text) to anon, authenticated;

create or replace function public.social_activity_emit(
  p_type text, p_kind text, p_work_id text, p_dedupe_key text, p_visibility text default 'public', p_payload jsonb default '{}'::jsonb
) returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare v_me uuid := auth.uid();
begin
  if v_me is null then raise exception 'authentication required'; end if;
  insert into public.activity_events (actor_id, type, kind, work_id, visibility, payload, dedupe_key)
  values (v_me, p_type, p_kind, p_work_id,
          case when p_visibility = 'followers' then 'followers' else 'public' end,
          coalesce(p_payload, '{}'::jsonb), p_dedupe_key)
  on conflict (dedupe_key) do nothing;
end $$;
revoke all on function public.social_activity_emit(text, text, text, text, text, jsonb) from public, anon;
grant execute on function public.social_activity_emit(text, text, text, text, text, jsonb) to authenticated;

create or replace function public.social_feed(p_before_id bigint default null, p_limit integer default 20)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_me uuid := auth.uid();
  v_limit integer := greatest(1, least(50, coalesce(p_limit, 20)));
  v_items jsonb;
begin
  if v_me is null then raise exception 'authentication required'; end if;
  with base as (
    select e.*, p.username, p.display_name, p.avatar_url
      from public.activity_events e
      join public.profiles p on p.user_id = e.actor_id
     where (p_before_id is null or e.id < p_before_id)
       and e.actor_id <> v_me
       and exists (select 1 from public.follows f where f.follower_id = v_me and f.following_id = e.actor_id and f.status = 'accepted')
       and not public.social_blocked(v_me, e.actor_id)
       and not public.social_blocked(e.actor_id, v_me)
       and (p.visibility = 'public' or exists (select 1 from public.follows f2 where f2.follower_id = v_me and f2.following_id = e.actor_id and f2.status = 'accepted'))
       and (coalesce(p.visibility, 'public') = 'public' or exists (select 1 from public.follows f3 where f3.follower_id = v_me and f3.following_id = e.actor_id and f3.status = 'accepted'))
     order by e.id desc limit v_limit
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', b.id, 'type', b.type, 'kind', b.kind, 'work_id', b.work_id,
      'payload', b.payload, 'created_at', b.created_at,
      'actor', jsonb_build_object('username', b.username, 'display_name', b.display_name, 'avatar_url', b.avatar_url)
    ) order by b.id desc), '[]'::jsonb)
    into v_items from base b;
  return jsonb_build_object('items', v_items, 'next_cursor', case when jsonb_array_length(v_items) >= v_limit then (v_items -> -1 ->> 'id')::bigint else null end);
end $$;
revoke all on function public.social_feed(bigint, integer) from public, anon;
grant execute on function public.social_feed(bigint, integer) to authenticated;

-- ---------------------------------------------------------------------------
-- 4. Reactions: own writes only (service_role bypasses RLS)
-- ---------------------------------------------------------------------------
drop policy if exists reactions_insert on public.review_reactions;
drop policy if exists reactions_update on public.review_reactions;
drop policy if exists reactions_delete on public.review_reactions;
create policy reactions_insert on public.review_reactions for insert to authenticated
  with check (user_id = (select auth.uid())::text);
create policy reactions_update on public.review_reactions for update to authenticated
  using (user_id = (select auth.uid())::text) with check (user_id = (select auth.uid())::text);
create policy reactions_delete on public.review_reactions for delete to authenticated
  using (user_id = (select auth.uid())::text);
revoke insert, update, delete on public.review_reactions from anon;

-- ---------------------------------------------------------------------------
-- 5. Reports, recommendation feedback, activity events
-- ---------------------------------------------------------------------------
create table if not exists public.content_reports (
  id uuid primary key default gen_random_uuid(),
  reporter_id uuid not null references auth.users on delete cascade,
  target_type text not null check (target_type in ('review', 'comment', 'profile', 'club', 'club_post')),
  target_id text not null check (char_length(target_id) between 1 and 120),
  reason text not null check (reason in ('spam', 'abuse', 'spoilers', 'copyright', 'other')),
  details text not null default '' check (char_length(details) <= 500),
  status text not null default 'open' check (status in ('open', 'resolved', 'dismissed')),
  created_at timestamptz not null default now(),
  unique (reporter_id, target_type, target_id)
);
alter table public.content_reports enable row level security;
drop policy if exists content_reports_insert_own on public.content_reports;
create policy content_reports_insert_own on public.content_reports for insert to authenticated
  with check ((select auth.uid()) = reporter_id);
drop policy if exists content_reports_select_own on public.content_reports;
create policy content_reports_select_own on public.content_reports for select to authenticated
  using ((select auth.uid()) = reporter_id);
revoke all on public.content_reports from anon;

create table if not exists public.recommendation_feedback (
  user_id uuid not null references auth.users on delete cascade,
  kind text not null check (kind in ('anime', 'comics')),
  work_id text not null check (work_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$'),
  action text not null check (action in ('not_interested', 'hide', 'already_watched', 'less_like_this')),
  created_at timestamptz not null default now(),
  primary key (user_id, kind, work_id, action)
);
alter table public.recommendation_feedback enable row level security;
drop policy if exists recommendation_feedback_own on public.recommendation_feedback;
create policy recommendation_feedback_own on public.recommendation_feedback for all to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
revoke all on public.recommendation_feedback from anon;

create table if not exists public.activity_events (
  id bigserial primary key,
  actor_id uuid not null references auth.users on delete cascade,
  type text not null check (type in ('watch', 'review', 'follow', 'comment', 'club_post', 'list')),
  kind text check (kind is null or kind in ('anime', 'comics')),
  work_id text check (work_id is null or work_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$'),
  visibility text not null default 'public' check (visibility in ('public', 'followers')),
  payload jsonb not null default '{}'::jsonb,
  dedupe_key text not null unique,
  created_at timestamptz not null default now()
);
create index if not exists activity_events_actor_id_idx on public.activity_events (actor_id, id desc);
alter table public.activity_events enable row level security;
drop policy if exists activity_events_select_own on public.activity_events;
create policy activity_events_select_own on public.activity_events for select to authenticated using ((select auth.uid()) = actor_id);
drop policy if exists activity_events_insert_own on public.activity_events;
create policy activity_events_insert_own on public.activity_events for insert to authenticated
  with check ((select auth.uid()) = actor_id);
revoke all on public.activity_events from anon;
grant select, insert on public.activity_events to authenticated;
grant usage, select on sequence public.activity_events_id_seq to authenticated;

-- ---------------------------------------------------------------------------
-- 6. Clubs MVP: private clubs, privacy-aware reads, member-only posting
-- ---------------------------------------------------------------------------
alter table public.clubs add column if not exists is_private boolean not null default false;
create index if not exists club_members_user_idx on public.club_members (user_id);

drop policy if exists clubs_select_all on public.clubs;
drop policy if exists clubs_select_visible on public.clubs;
create policy clubs_select_visible on public.clubs for select using (
  not is_private
  or owner_id = (select auth.uid())
  or exists (select 1 from public.club_members m where m.club_id = clubs.id and m.user_id = (select auth.uid()))
);
drop policy if exists club_members_insert_own on public.club_members;
create policy club_members_insert_own on public.club_members for insert to authenticated with check (
  (select auth.uid()) = user_id
  and exists (select 1 from public.clubs c where c.id = club_id and (not c.is_private or c.owner_id = (select auth.uid())))
);
drop policy if exists club_posts_select_all on public.club_posts;
drop policy if exists club_posts_select_visible on public.club_posts;
create policy club_posts_select_visible on public.club_posts for select using (
  exists (
    select 1 from public.clubs c
    where c.id = club_posts.club_id
      and (not c.is_private or c.owner_id = (select auth.uid())
           or exists (select 1 from public.club_members m where m.club_id = c.id and m.user_id = (select auth.uid())))
  )
);
drop policy if exists club_posts_insert_own on public.club_posts;
create policy club_posts_insert_own on public.club_posts for insert to authenticated with check (
  (select auth.uid()) = author_id
  and exists (select 1 from public.club_members m where m.club_id = club_id and m.user_id = (select auth.uid()))
  and exists (
    select 1 from public.clubs c where c.id = club_id
      and not public.social_blocked((select auth.uid()), c.owner_id)
  )
);

create or replace function public.social_club_create(p_slug text, p_name text, p_description text default '', p_is_private boolean default false)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_me uuid := auth.uid();
  v_id uuid;
begin
  if v_me is null then raise exception 'authentication required'; end if;
  if coalesce(btrim(p_slug), '') !~ '^[a-z0-9][a-z0-9-]{2,39}$' then raise exception 'invalid slug'; end if;
  if char_length(btrim(coalesce(p_name, ''))) not between 2 and 60 then raise exception 'invalid name'; end if;
  if char_length(coalesce(p_description, '')) > 500 then raise exception 'invalid description'; end if;
  insert into public.clubs (slug, name, description, owner_id, is_private)
  values (btrim(p_slug), btrim(p_name), left(coalesce(p_description, ''), 500), v_me, coalesce(p_is_private, false))
  returning id into v_id;
  insert into public.club_members (club_id, user_id, role) values (v_id, v_me, 'owner') on conflict do nothing;
  return jsonb_build_object('id', v_id, 'slug', btrim(p_slug), 'name', btrim(p_name), 'is_private', coalesce(p_is_private, false));
exception
  when unique_violation then raise exception 'club slug exists';
  when check_violation then raise exception 'invalid club';
end $$;
revoke all on function public.social_club_create(text, text, text, boolean) from public, anon;
grant execute on function public.social_club_create(text, text, text, boolean) to authenticated;
