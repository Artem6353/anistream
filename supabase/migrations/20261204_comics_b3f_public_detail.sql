-- B3-F: safe public detail projections for the Comics UI.
--
-- Additive only. Every view is built ON TOP of comic_public_works, so the
-- existing publication, rights, adult and Russian-title gates remain the
-- single boundary. No internal source names, URLs, evidence refs or
-- moderation columns are exposed.
--
-- Exposed additions:
--   comic_public_aliases   - verified public Russian alternative titles
--   comic_public_credits   - verified public Russian names and safe roles
--   comic_public_relations - public comic <-> comic links
--
-- Access: revoke all from public; select for anon, authenticated, service_role.

create or replace view public.comic_public_aliases
with (security_invoker = false, security_barrier = true)
as
select
  a.work_id,
  a.alias,
  a.alias_type
from public.comic_aliases a
join public.comic_public_works w on w.id = a.work_id
where a.is_public
  and a.language = 'ru'
  and a.alias_type in ('alternative_title', 'official_russian', 'transliteration')
  and a.verification_status in ('source_verified', 'editorially_verified');

revoke all on table public.comic_public_aliases from public;
grant select on table public.comic_public_aliases to anon, authenticated;
grant select on table public.comic_public_aliases to service_role;
comment on view public.comic_public_aliases is
  'Safe public alternative-title projection. Only public verified Russian aliases of works that already pass comic_public_works.';

create or replace view public.comic_public_credits
with (security_invoker = false, security_barrier = true)
as
select
  c.work_id,
  p.display_name_ru as name,
  c.role,
  c.billing_order
from public.comic_credits c
join public.comic_public_works w on w.id = c.work_id
join public.comic_people p on p.id = c.person_id
where c.is_public
  and p.is_public
  and c.verification_status in ('source_verified', 'editorially_verified')
  and p.verification_status in ('source_verified', 'editorially_verified')
  and p.name_status in ('source_verified', 'editorially_verified')
  and c.role in ('author', 'writer', 'artist', 'illustrator', 'original_creator')
  and p.display_name_ru is not null;

revoke all on table public.comic_public_credits from public;
grant select on table public.comic_public_credits to anon, authenticated;
grant select on table public.comic_public_credits to service_role;
comment on view public.comic_public_credits is
  'Safe public credit projection. Only public verified Russian display names and safe creative roles.';

create or replace view public.comic_public_relations
with (security_invoker = false, security_barrier = true)
as
select
  r.from_work_id as work_id,
  r.to_work_id as related_work_id,
  r.relation_type,
  'outgoing'::text as direction,
  w2.slug,
  w2.title_ru,
  w2.kind,
  w2.publication_year,
  w2.cover_url
from public.comic_relations r
join public.comic_public_works w2 on w2.id = r.to_work_id
where r.is_public
  and r.verification_status in ('source_verified', 'editorially_verified')
  and exists (select 1 from public.comic_public_works w1 where w1.id = r.from_work_id)
union all
select
  r.to_work_id as work_id,
  r.from_work_id as related_work_id,
  r.relation_type,
  'incoming'::text as direction,
  w1.slug,
  w1.title_ru,
  w1.kind,
  w1.publication_year,
  w1.cover_url
from public.comic_relations r
join public.comic_public_works w1 on w1.id = r.from_work_id
where r.is_public
  and r.verification_status in ('source_verified', 'editorially_verified')
  and exists (select 1 from public.comic_public_works w2 where w2.id = r.to_work_id);

revoke all on table public.comic_public_relations from public;
grant select on table public.comic_public_relations to anon, authenticated;
grant select on table public.comic_public_relations to service_role;
comment on view public.comic_public_relations is
  'Safe public comic-comic relation projection. Both endpoints must pass comic_public_works.';
