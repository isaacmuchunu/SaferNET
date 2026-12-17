<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Support\Facades\DB;

return new class extends Migration
{
    /** Institution-owned records containing operational and learner data. */
    private const TABLES = [
        'learner_groups', 'learners', 'laboratories', 'device_groups', 'devices',
        'device_learner_assignments', 'learner_sessions', 'protection_components',
        'incidents', 'incident_actions', 'web_events', 'security_events',
        'exception_requests', 'audit_logs', 'notification_deliveries',
    ];

    public function up(): void
    {
        // The migration owner deliberately retains its normal privileges for
        // maintenance and queue workers. Authenticated requests assume the
        // non-owner, NOBYPASSRLS role configured by the deployment administrator.
        $predicate = <<<'SQL'
            (
                current_setting('safernet.role', true) = 'cde'
                OR (
                    current_setting('safernet.role', true) = 'scde'
                    AND institution_id IN (
                        SELECT id FROM institutions
                        WHERE subcounty_id = NULLIF(current_setting('safernet.subcounty_id', true), '')::bigint
                    )
                )
                OR (
                    current_setting('safernet.role', true) IN ('hoi', 'clm', 'service')
                    AND institution_id = NULLIF(current_setting('safernet.institution_id', true), '')::bigint
                )
            )
            SQL;

        foreach (self::TABLES as $table) {
            // Activation is an explicit DBA step so an existing installation
            // with a non-owner runtime login is not locked out on migration.
            DB::statement("CREATE POLICY safernet_operational_scope ON {$table} FOR ALL USING ({$predicate}) WITH CHECK ({$predicate})");
        }
    }

    public function down(): void
    {
        foreach (self::TABLES as $table) {
            DB::statement("DROP POLICY IF EXISTS safernet_operational_scope ON {$table}");
            DB::statement("ALTER TABLE {$table} DISABLE ROW LEVEL SECURITY");
        }
    }
};
