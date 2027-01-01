-- Rollback for 20261233000000_catalog_titles_episodes_total_fix.sql (W4.1 episodes_total fix).
-- Owner action only, run as role postgres in a single transaction.
--
-- Drops the two catalog RPCs and the internal caller-guard helper. It does NOT
-- restore episodes_total values: value restoration is a data operation and must
-- go through public.catalog_rpc_titles_episodes_total_restore (audited, uses the
-- nullify manifest), so that public.titles_episodes_total_history stays complete.
--
-- public.titles_episodes_total_history is intentionally NOT dropped: it is the
-- audit trail of the operation. Drop it manually only after the owner archived it
-- and no nullified title remains:
--   -- drop table if exists public.titles_episodes_total_history;
--
-- Does NOT touch public.titles rows, other RPCs, grants, RLS policies or data.

begin;

drop function if exists public.catalog_rpc_titles_episodes_total_restore(jsonb, text);
drop function if exists public.catalog_rpc_titles_episodes_total_null(jsonb, text);
drop function if exists public.catalog_rpc_assert_caller();

commit;