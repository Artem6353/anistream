-- Rollback for 20261232000000_discovery_works_rekey.sql (W5.2 legacy AniList re-key).
-- Owner action only, run as role postgres in a single transaction.
--
-- Drops the two re-key RPCs. It does NOT restore canonical_key values: key
-- restoration is a data operation and must go through
-- public.discovery_rpc_works_rekey_rollback_legacy_anilist (audited, uses the
-- re-key manifest), so that discovery.works_canonical_key_history stays complete.
--
-- discovery.works_canonical_key_history is intentionally NOT dropped: it is the
-- audit trail of the operation. Drop it manually only after the owner has archived
-- it and no re-keyed work remains:
--   -- drop table if exists discovery.works_canonical_key_history;
--
-- Does NOT touch discovery.* data rows, other RPCs, grants, RLS policies or
-- exposed schemas.

begin;

drop function if exists public.discovery_rpc_works_rekey_rollback_legacy_anilist(jsonb, text);
drop function if exists public.discovery_rpc_works_rekey_legacy_anilist(jsonb, text);

commit;