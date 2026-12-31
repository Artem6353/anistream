-- B5.3-R (Android runtime validation): profile_lists never received the
-- `favorite` column that the B4 library code selects and upserts
-- (lib/profile/library-server.ts). Against the migration schema the SELECT
-- in loadLibrary failed with 42703 and every list row was silently dropped
-- from GET /api/library, so a status saved from the app never came back.
-- Found on device 2026-12-10: «Добавить в планы» wrote the row, the library
-- screen still showed only history entries.
alter table public.profile_lists
  add column if not exists favorite boolean not null default false;
