<?php

namespace App\Support\Tenancy;

use App\Models\User;
use Closure;
use Illuminate\Support\Facades\DB;
use RuntimeException;

/**
 * An additional database guard against accidentally unscoped operational
 * queries. It is not a replacement for API authorization or isolation from
 * a compromised application/database owner.
 */
class PostgresTenantScope
{
    public function run(User $principal, Closure $operation): mixed
    {
        return DB::transaction(function () use ($principal, $operation): mixed {
            // No request-supplied SQL identifiers or session context. The role
            // must be provisioned by a DBA and may never own protected tables.
            $role = DB::selectOne("SELECT CASE WHEN rolsuper OR rolbypassrls OR rolcanlogin OR rolcreaterole OR rolcreatedb THEN 1 ELSE 0 END AS unsafe FROM pg_roles WHERE rolname = 'safernet_request'");
            if ($role === null || (int) $role->unsafe !== 0) {
                throw new RuntimeException('SAFERNET restricted database role is not safely provisioned.');
            }

            DB::statement('SET LOCAL ROLE safernet_request');
            $guard = DB::selectOne(<<<'SQL'
                SELECT count(*) AS guarded
                FROM pg_class c JOIN pg_namespace n ON c.relnamespace = n.oid
                WHERE n.nspname = 'public' AND c.relname IN (
                    'learner_groups', 'learners', 'laboratories', 'device_groups', 'devices',
                    'device_learner_assignments', 'learner_sessions', 'protection_components',
                    'incidents', 'incident_actions', 'web_events', 'security_events',
                    'exception_requests', 'audit_logs', 'notification_deliveries'
                ) AND row_security_active(c.oid)
                SQL);
            if ((int) $guard->guarded !== 15) {
                throw new RuntimeException('SAFERNET operational row policies are not active for the restricted role.');
            }
            DB::selectOne("SELECT set_config('safernet.role', ?, true), set_config('safernet.subcounty_id', ?, true), set_config('safernet.institution_id', ?, true)", [
                $principal->role->value,
                (string) ($principal->subcounty_id ?? ''),
                (string) ($principal->institution_id ?? ''),
            ]);

            $result = $operation();

            // Clear explicitly even if this runs inside a test/outer
            // transaction. An exception rolls the savepoint back instead.
            DB::selectOne("SELECT set_config('safernet.role', '', true), set_config('safernet.subcounty_id', '', true), set_config('safernet.institution_id', '', true)");
            DB::statement('SET LOCAL ROLE NONE');

            return $result;
        });
    }
}
