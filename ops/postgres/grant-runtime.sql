\set ON_ERROR_STOP on

BEGIN;
-- Run as the migration owner after upgrading or restoring the schema.
GRANT SELECT, INSERT ON public.users, public.notes, public.note_changes,
    public.sync_operations TO relaynote_runtime;
GRANT SELECT ON public.sync_generation TO relaynote_runtime;
GRANT UPDATE (sync_sequence) ON public.users TO relaynote_runtime;
GRANT UPDATE (title, content, version, updated_at, deleted_at)
    ON public.notes TO relaynote_runtime;
COMMIT;
