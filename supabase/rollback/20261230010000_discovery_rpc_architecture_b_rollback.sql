-- Rollback for 20261230010000_discovery_rpc_architecture_b.sql (Architecture B discovery RPC).
-- Owner action only, run as role postgres in a single transaction.
-- Drops the 12 public.discovery_rpc_* RPC and 2 internal helpers.
-- Does NOT touch discovery.* tables, grants, RLS policies or exposed schemas.

begin;
drop function if exists public.discovery_rpc_observations_create(text, jsonb);
drop function if exists public.discovery_rpc_observations_find(text, text[]);
drop function if exists public.discovery_rpc_works_merge(uuid, jsonb);
drop function if exists public.discovery_rpc_works_resolve(jsonb);
drop function if exists public.discovery_rpc_works_touch(uuid[], timestamp with time zone);
drop function if exists public.discovery_rpc_works_create(text, jsonb);
drop function if exists public.discovery_rpc_works_find(text[]);
drop function if exists public.discovery_rpc_run_update(uuid, text, integer, integer, integer, integer, integer, jsonb, text, boolean);
drop function if exists public.discovery_rpc_run_create(text, text, integer, jsonb);
drop function if exists public.discovery_rpc_search_state_save(text, uuid, jsonb, text, integer, text, text);
drop function if exists public.discovery_rpc_search_state_get(text);
drop function if exists public.discovery_rpc_source_get(text);
drop function if exists public.discovery_rpc_assert_source_approved(text);
drop function if exists public.discovery_rpc_assert_caller();
commit;
