-- Synthetic load dataset. Only run against an EMPTY disposable *_loadtest DB.
-- Usage: psql -d safernet_loadtest -v schools=400 -v devices=48 -v events=200 -f database/postgresql/load-fixtures.sql
\set ON_ERROR_STOP on
BEGIN;
SELECT set_config('safernet.load_schools', :'schools', true),
       set_config('safernet.load_devices', :'devices', true),
       set_config('safernet.load_events', :'events', true);
DO $$
BEGIN
    IF current_database() NOT LIKE '%\_loadtest' ESCAPE '\' OR EXISTS (SELECT 1 FROM institutions) THEN
        RAISE EXCEPTION 'An empty disposable database ending in _loadtest is required';
    END IF;
    IF current_setting('safernet.load_schools')::int NOT BETWEEN 1 AND 400
        OR current_setting('safernet.load_devices')::int NOT BETWEEN 1 AND 48
        OR current_setting('safernet.load_events')::int NOT BETWEEN 1 AND 200 THEN
        RAISE EXCEPTION 'Fixture dimensions exceed supported bounds';
    END IF;
END
$$;

INSERT INTO subcounties (name, code, is_active, created_at, updated_at)
VALUES ('Synthetic load sub-county', 'LOAD-TEST', true, now(), now());

INSERT INTO institutions (subcounty_id, name, nemis_code, institution_type, ownership, status,
    physical_location, hoi_name, hoi_email, hoi_phone, learner_population, computing_devices_count,
    laboratories_count, created_at, updated_at)
SELECT s.id, 'Synthetic school ' || n, 'LOAD-' || n, 'primary', 'public', 'approved',
    'Synthetic site', 'Synthetic officer', 'school-' || n || '@example.invalid', '000000000',
    current_setting('safernet.load_devices')::int, current_setting('safernet.load_devices')::int, 1, now(), now()
FROM subcounties s CROSS JOIN generate_series(1, current_setting('safernet.load_schools')::int) n
WHERE s.code = 'LOAD-TEST';

INSERT INTO laboratories (institution_id, name, created_at, updated_at)
SELECT id, 'Synthetic laboratory', now(), now() FROM institutions;

INSERT INTO learners (institution_id, learner_number, first_name, last_name, status, created_at, updated_at)
SELECT i.id, 'LOAD-' || n, 'Synthetic', 'Learner ' || n, 'active', now(), now()
FROM institutions i CROSS JOIN generate_series(1, current_setting('safernet.load_devices')::int) n;

INSERT INTO devices (public_id, institution_id, laboratory_id, asset_tag, hostname, platform,
    usage_type, status, last_seen_at, created_at, updated_at)
SELECT gen_random_uuid(), l.institution_id, l.id, 'LOAD-' || n, 'synthetic-' || n, 'windows',
    'learner', 'active', now(), now(), now()
FROM laboratories l CROSS JOIN generate_series(1, current_setting('safernet.load_devices')::int) n;

INSERT INTO learner_sessions (public_id, institution_id, learner_id, device_id, identity_source,
    started_at, last_activity_at, created_at, updated_at)
SELECT gen_random_uuid(), l.institution_id, l.id, d.id, 'roster_selection',
    now() - interval '2 hours', now(), now(), now()
FROM learners l JOIN devices d ON d.institution_id = l.institution_id AND d.asset_tag = l.learner_number;

INSERT INTO web_events (event_uuid, institution_id, learner_session_id, learner_id, device_id, url, domain,
    request_kind, action, enforcement_source, severity, reason, occurred_at, created_at, updated_at)
SELECT gen_random_uuid(), s.institution_id, s.id, s.learner_id, s.device_id,
    'https://lesson.example', 'lesson.example', 'top_level', 'allow', 'extension',
    'low', 'Synthetic simulated navigation', now() - n * interval '30 seconds', now(), now()
FROM learner_sessions s CROSS JOIN generate_series(1, current_setting('safernet.load_events')::int) n;

COMMIT;
ANALYZE;
