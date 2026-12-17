using System.Collections.Immutable;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Serialization;
using Microsoft.Extensions.Options;

namespace SaferNet.Agent;

public sealed class SaferNetApiClient(HttpClient client, IOptions<AgentOptions> options)
{
    private readonly AgentOptions _options = options.Value;

    public async Task<FilterPolicy> FetchPolicyAsync(CancellationToken cancellationToken)
    {
        var response = await client.GetFromJsonAsync<PolicyResponse>("agent/policy", cancellationToken)
            ?? throw new InvalidOperationException("The policy endpoint returned an empty response.");
        // Never replace a last-known-good policy with an incomplete, malformed
        // or corrupted delivery. In particular, an HTTP 200 and an empty JSON
        // object do not authorize removing all existing protections.
        if (response.Revision is <= 0 || response.InstitutionId <= 0
            || response.SyncedAt == default || response.BlockedDomains is null
            || response.AllowedDomains is null || response.Delivery is null
            || response.Delivery.Client != "endpoint_agent" || !response.Delivery.Complete
            || response.Delivery.TotalDomains != response.BlockedDomains.Length
            || response.Delivery.InstalledDomains != response.BlockedDomains.Length
            || !ValidDomains(response.BlockedDomains) || !ValidDomains(response.AllowedDomains))
        {
            throw new InvalidOperationException("The server returned an invalid or incomplete endpoint policy.");
        }

        // The PHP resolver hashes sorted normalized lists, separated by a NUL.
        // A complete empty blocklist is legitimate only with a matching hash.
        var canonical = string.Join("\n", response.BlockedDomains.Order(StringComparer.Ordinal))
            + "\0" + string.Join("\n", response.AllowedDomains.Order(StringComparer.Ordinal));
        var calculated = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(canonical)));
        if (!string.Equals(calculated, response.ContentHash, StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("The endpoint policy content hash did not match its delivery.");

        return new(
            response.Revision,
            response.BlockedDomains.ToImmutableHashSet(StringComparer.OrdinalIgnoreCase),
            response.AllowedDomains.ToImmutableHashSet(StringComparer.OrdinalIgnoreCase),
            response.SyncedAt);
    }

    /// <summary>
    /// Reports contact and enforcement separately: <c>policy_synced_at</c> is
    /// when a policy was last actually installed, not when this heartbeat was
    /// sent, and the status comes from the resolver rather than being asserted.
    /// </summary>
    public async Task SendHeartbeatAsync(FilterPolicy policy, AgentHealth health, CancellationToken cancellationToken, long droppedReports = 0, int queuedReports = 0)
    {
        using var response = await client.PostAsJsonAsync("protection-components", new
        {
            device_id = _options.ManagedDeviceId,
            type = "endpoint_agent",
            identifier = _options.WorkstationId,
            version = "1.0.0",
            health_status = health.Status,
            policy_synced_at = health.PolicyInstalledAt,
            metadata = new
            {
                blocked_domains = policy.BlockedDomains.Count,
                allowed_domains = policy.AllowedDomains.Count,
                applied_revision = health.AppliedRevision,
                resolver_listening = health.ResolverListening,
                dns_endpoints = health.Endpoints,
                last_error = health.LastError,
                machine = Environment.MachineName,
                dropped_block_reports = droppedReports,
                queued_block_reports = queuedReports,
            },
        }, cancellationToken);
        response.EnsureSuccessStatusCode();
    }

    public async Task ReportBlockedDomainAsync(string domain, CancellationToken cancellationToken, Guid? eventId = null, DateTimeOffset? occurredAt = null)
    {
        using var response = await client.PostAsJsonAsync("security-events", new
        {
            event_uuid = eventId ?? Guid.NewGuid(),
            device_id = _options.ManagedDeviceId,
            type = "dns_domain_blocked",
            severity = "medium",
            description = $"Endpoint DNS filter blocked {domain}",
            response = "NXDOMAIN",
            occurred_at = occurredAt ?? DateTimeOffset.UtcNow,
            metadata = new { domain, workstation_id = _options.WorkstationId },
        }, cancellationToken);
        response.EnsureSuccessStatusCode();
    }

    private static bool ValidDomains(string[] domains)
    {
        if (domains.Distinct(StringComparer.OrdinalIgnoreCase).Count() != domains.Length) return false;
        foreach (var domain in domains)
        {
            if (string.IsNullOrEmpty(domain) || domain.Length > 253 || domain != domain.ToLowerInvariant()) return false;
            var labels = domain.Split('.');
            if (labels.Length < 2) return false;
            foreach (var label in labels)
            {
                if (label.Length is < 1 or > 63 || label[0] == '-' || label[^1] == '-'
                    || label.Any(c => !(c is >= 'a' and <= 'z' or >= '0' and <= '9' or '-'))) return false;
            }
        }
        return true;
    }

    private sealed record PolicyResponse(
        [property: JsonPropertyName("revision")] long Revision,
        [property: JsonPropertyName("institution_id")] long InstitutionId,
        [property: JsonPropertyName("content_hash")] string? ContentHash,
        [property: JsonPropertyName("delivery")] PolicyDelivery? Delivery,
        [property: JsonPropertyName("blocked_domains")] string[]? BlockedDomains,
        [property: JsonPropertyName("allowed_domains")] string[]? AllowedDomains,
        [property: JsonPropertyName("synced_at")] DateTimeOffset SyncedAt);

    private sealed record PolicyDelivery(
        [property: JsonPropertyName("client")] string? Client,
        [property: JsonPropertyName("complete")] bool Complete,
        [property: JsonPropertyName("total_domains")] int? TotalDomains,
        [property: JsonPropertyName("installed_domains")] int? InstalledDomains);
}
