# SaferNET staging capacity and rollout evidence

Do not point this test at a live school or a database containing learner data.
Use an isolated PostgreSQL 17 database and staging API.

1. Set `DB_DATABASE=safernet_loadtest`, migrate an empty disposable database.
2. Start with a small fixture, then rebuild the disposable database and increase
   the fixture dimensions to the county-sized target:

   `psql -d safernet_loadtest -v schools=400 -v devices=48 -v events=200 -f database/postgresql/load-fixtures.sql`

   This creates up to 400 synthetic institutions, 19,200 active sessions and
   3,840,000 synthetic web events. It does not create real learner identities,
   PINs, or administrator credentials.
3. Provision staging-only test officers through the existing account onboarding
   flow. Obtain scoped portal tokens for a CDE and school HOIs/CLMs. Put their
   tokens in a local permission-restricted JSON file outside the repository:

   ```json
   [
     {"label":"county-dashboard","path":"/dashboard","token":"STAGING_TOKEN"},
     {"label":"school-01-classroom","path":"/classrooms/live","token":"STAGING_SCHOOL_TOKEN"}
   ]
   ```

4. Run from the repository root, first at concurrency 1, then 8, 20 and 40 as
   staging capacity allows. The runner is bounded, read-only, does not print
   tokens or response bodies, and rejects remote URLs unless explicitly enabled
   and HTTPS.

   ```sh
   SAFERNET_LOAD_CONFIRM=SYNTHETIC_STAGING_ONLY \
   SAFERNET_LOAD_TARGETS_FILE=/secure/path/targets.json \
   SAFERNET_LOAD_BASE_URL=http://127.0.0.1:8000/api/v1 \
   SAFERNET_LOAD_CONCURRENCY=8 SAFERNET_LOAD_REQUESTS=400 \
   SAFERNET_LOAD_P95_MS=1500 node scripts/staging-load.mjs
   ```

   For an authorized HTTPS staging endpoint only, set `SAFERNET_LOAD_REMOTE=1`.
5. Capture the JSON report, PostgreSQL plans, CPU and memory, API worker
   saturation, error rate, and p50/p95/p99 latency. Set acceptance targets before
   execution; the default 1.5-second p95 is a proposed starting target, not a
   measured service-level claim. Include policy sync and event-ingestion capacity
   in a separate controlled test with synthetic device credentials.

A passing harness unit test is not a passing county deployment. Report measured
results and environmental details, retain evidence, then revoke all test tokens
and delete the disposable database.
