# SaferNET pilot acceptance checklist

The following checks are release gates, not claims of completed validation.
Record the commit SHA, package checksum, environment, date, operator, observed
result and supporting evidence for each run. Use synthetic accounts until the
privacy and authorization gates are approved.

| Gate | Evidence required |
|---|---|
| CI | Laravel tests on PostgreSQL, frontend lint/build and extension tests, Windows agent tests, installer regression checks, package artifact |
| Policy contract | Actual managed Chrome applies synchronized allow/block/SafeSearch/restricted-video rules; agent verifies a complete hash-matching payload; malformed policies preserve the last usable policy |
| Identity | Two assigned synthetic learners sign in and out on the same workstation; an outage, failed sign-in and stale session never silently attribute activity to the wrong child |
| Privacy | Browser storage, API requests, database and exported reports inspected for URL paths, queries, fragments, credentials, titles and arbitrary metadata; legacy records/backups separately reviewed |
| Tenancy | DBA provisioned restricted request role; direct unscoped read/write tests for CDE, SCDE, HOI and CLM; verify scopes/drain/reset under connection reuse, migrations and queue workers |
| Deployment | Disposable Windows 10/11 VM with original DNS recorded; first installation, failures, upgrade, new adapter, reconnect, DHCP/static DNS restore, Secure DNS policy restore and uninstall |
| Coverage | Managed Chrome, OS DNS path, IPv4/IPv6, approved gateway/application controls, scope limitations and endpoint health; document unsupported platforms |
| Offline | Valid cached policy, corrupted cache, first enrollment without connectivity, queue overflow, retries, focus expiry and recovery |
| Capacity | Run the synthetic [load harness](load-testing.md), record dataset size, p95/p99, errors, database plans, CPU/memory, DNS latency and policy propagation |
| Safeguarding | An independent security assessment, privacy impact assessment, lawful processing/retention arrangements, role-based access review, incident escalation process and institutional authorization |

A failure in safety enforcement, attribution, privacy, isolation or recovery
blocks deployment on real school workstations. A device reporting healthy is
not by itself evidence that every application or traffic path is filtered.
