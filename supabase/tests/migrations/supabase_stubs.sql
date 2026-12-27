-- Supabase runtime stubs for the local PGlite harness.
-- Mirrors what a Supabase project has before any project migration runs:
--   * the auth schema with auth.users and the JWT claim helpers;
--   * anon / authenticated / service_role;
--   * the public.titles table created later by 20261012 in a full Supabase DB.
-- Nothing here is applied to a real project; it only gives the project migrations
-- the objects they reference.
create schema if not exists auth;

create table if not exists auth.users (
  id uuid primary key,
  email text,
  raw_user_meta_data jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create or replace function auth.uid() returns uuid
language sql stable
as $fn$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$fn$;

create or replace function auth.role() returns text
language sql stable
as $fn$
  select coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), 'anon')
$fn$;

create or replace function auth.jwt() returns jsonb
language sql stable
as $fn$
  select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb
$fn$;

do $roles$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin noinherit bypassrls;
  end if;
end $roles$;

grant usage on schema public to anon, authenticated, service_role;
grant usage on schema auth to anon, authenticated, service_role;
grant execute on function auth.uid() to anon, authenticated, service_role;
grant execute on function auth.role() to anon, authenticated, service_role;
grant execute on function auth.jwt() to anon, authenticated, service_role;

create table if not exists public.titles (
  id int primary key,
  slug text not null unique,
  anilist_id int unique,
  mal_id int,
  shikimori_id int,
  title_ru text,
  title_en text,
  year int,
  hidden boolean not null default false,
  created_at timestamptz not null default now()
);

insert into public.titles (id, slug, anilist_id, title_ru, title_en)
values
  (1, 'fixture-anime-one', 30001, 'Тестовое аниме', 'Fixture Anime One'),
  (2, 'fixture-anime-two', 30002, 'Второе аниме', 'Fixture Anime Two')
on conflict (id) do nothing;
-- Storage metadata: only the columns the project migrations touch
-- (004 inserts buckets, 20261119 tightens file_size_limit/allowed_mime_types).
create schema if not exists storage;

create table if not exists storage.buckets (
  id text primary key,
  name text not null,
  public boolean not null default false,
  file_size_limit bigint,
  allowed_mime_types text[]
);

create table if not exists storage.objects (
  id uuid primary key default gen_random_uuid(),
  bucket_id text references storage.buckets (id),
  name text not null,
  owner uuid,
  created_at timestamptz not null default now()
);

create or replace function storage.foldername(name text) returns text[]
language sql immutable
as $fn$
  select (string_to_array(name, '/'))[1:greatest(array_length(string_to_array(name, '/'), 1) - 1, 0)]
$fn$;

grant usage on schema storage to anon, authenticated, service_role;
grant select on storage.buckets to anon, authenticated, service_role;
grant select, insert, update, delete on storage.objects to authenticated, service_role;
grant execute on function storage.foldername(text) to anon, authenticated, service_role;
