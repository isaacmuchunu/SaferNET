<?php

namespace Tests\Feature\Api\V1;

use App\Models\Device;
use App\Models\Institution;
use App\Models\Subcounty;
use App\Models\User;
use App\Support\Tenancy\PostgresTenantScope;
use Illuminate\Database\QueryException;
use Illuminate\Foundation\Testing\LazilyRefreshDatabase;
use Illuminate\Support\Facades\DB;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

class PostgresRequestRlsTest extends TestCase
{
    use LazilyRefreshDatabase;

    private function provisionRestrictedRole(): void
    {
        if (! filter_var(env('SAFERNET_RLS_TESTS', false), FILTER_VALIDATE_BOOL)) {
            $this->markTestSkipped('Requires a disposable PostgreSQL database with role-creation privileges.');
        }

        DB::unprepared(<<<'SQL'
            DO $$
            BEGIN
                IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'safernet_request') THEN
                    CREATE ROLE safernet_request NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS;
                END IF;
            END
            $$;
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
            GRANT USAGE ON SCHEMA public TO safernet_request;
            GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO safernet_request;
            GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO safernet_request;
            SQL);
    }

    public function test_raw_queries_are_scoped_even_without_eloquent(): void
    {
        $this->provisionRestrictedRole();
        $subcounty = Subcounty::factory()->create();
        $own = Institution::factory()->for($subcounty)->create();
        $sameSubcounty = Institution::factory()->for($subcounty)->create();
        $outside = Institution::factory()->create();

        foreach ([$own, $sameSubcounty, $outside] as $school) {
            Device::factory()->for($school)->create();
        }

        $scope = app(PostgresTenantScope::class);
        $hoi = User::factory()->hoi($own)->create();
        $scde = User::factory()->scde($subcounty)->create();
        $cde = User::factory()->cde()->create();

        $this->assertSame(1, $scope->run($hoi, fn () => DB::table('devices')->count()));
        $this->assertSame(2, $scope->run($scde, fn () => DB::table('devices')->count()));
        $this->assertSame(3, $scope->run($cde, fn () => DB::table('devices')->count()));
        $this->assertSame(0, $scope->run($hoi, fn () => DB::table('devices')->where('institution_id', $outside->id)->update(['status' => 'retired'])));
        $this->assertSame(3, DB::table('devices')->count());
    }

    public function test_authenticated_request_uses_the_restricted_role(): void
    {
        $this->provisionRestrictedRole();
        $own = Institution::factory()->create();
        $other = Institution::factory()->create();
        Device::factory()->for($own)->create();
        Device::factory()->for($other)->create();

        config(['deployment.postgres_request_rls' => true]);
        Sanctum::actingAs(User::factory()->hoi($own)->create(), ['portal:access']);

        $this->getJson(route('api.v1.dashboard'))
            ->assertOk()
            ->assertJsonPath('data.devices', 1);

        // The next database operation did not inherit the request role.
        $this->assertSame(2, DB::table('devices')->count());
    }

    public function test_cross_tenant_insert_fails_database_with_check(): void
    {
        $this->provisionRestrictedRole();
        $own = Institution::factory()->create();
        $outside = Institution::factory()->create();
        $principal = User::factory()->hoi($own)->create();
        $row = Device::factory()->for($outside)->make()->getAttributes();

        $this->expectException(QueryException::class);
        app(PostgresTenantScope::class)->run($principal, fn () => DB::table('devices')->insert($row));
    }
}
