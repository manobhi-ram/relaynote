\set ON_ERROR_STOP on

BEGIN;
-- Run as the administrator in a dedicated, empty RelayNote database.
REVOKE ALL ON DATABASE :"DBNAME" FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT CONNECT ON DATABASE :"DBNAME" TO relaynote_migration, relaynote_runtime;
GRANT USAGE, CREATE ON SCHEMA public TO relaynote_migration;
GRANT USAGE ON SCHEMA public TO relaynote_runtime;
COMMIT;
