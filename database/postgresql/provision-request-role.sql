-- Run as a database administrator AFTER migration, in the SaferNET database.
-- Example: psql -v app_role=safernet_app -f database/postgresql/provision-request-role.sql
-- app_role is the existing application's database login. Keep it private.
\set ON_ERROR_STOP on
BEGIN;
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'safernet_request') THEN
        CREATE ROLE safernet_request NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS;
    END IF;
    IF EXISTS (
        SELECT 1 FROM pg_roles WHERE rolname = 'safernet_request'
        AND (rolsuper OR rolbypassrls OR rolcanlogin OR rolcreaterole OR rolcreatedb)
    ) THEN
        RAISE EXCEPTION 'safernet_request must be a restricted NOLOGIN role';
    END IF;
    IF EXISTS (
        SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_roles r ON r.oid = c.relowner
        WHERE n.nspname = 'public' AND r.rolname = 'safernet_request'
    ) THEN
        RAISE EXCEPTION 'safernet_request must not own application tables';
    END IF;
END
$$;
GRANT USAGE ON SCHEMA public TO safernet_request;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO safernet_request;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO safernet_request;
-- Rerun after migrations that create more tables/sequences.
GRANT safernet_request TO :"app_role";
-- Enable only when preparing the scoped-role rollout. Keep trusted maintenance
-- and background job connections on the table owner role.
DO $$
DECLARE
    table_name text;
BEGIN
    FOREACH table_name IN ARRAY ARRAY[
        'learner_groups', 'learners', 'laboratories', 'device_groups', 'devices',
        'device_learner_assignments', 'learner_sessions', 'protection_components',
        'incidents', 'incident_actions', 'web_events', 'security_events',
        'exception_requests', 'audit_logs', 'notification_deliveries'
    ] LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', table_name);
    END LOOP;
END
$$;
COMMIT;
