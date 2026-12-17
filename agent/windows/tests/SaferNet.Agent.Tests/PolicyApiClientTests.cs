using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.Options;
using SaferNet.Agent;
using Xunit;

namespace SaferNet.Agent.Tests;

public sealed class PolicyApiClientTests
{
    [Fact]
    public async Task CompletePolicyWithMatchingHashIsAccepted()
    {
        var blocked = new[] { "one.example", "two.example" };
        var allowed = new[] { "lesson.example" };
        using var client = Client(Policy(blocked, allowed));
        var policy = await Api(client).FetchPolicyAsync(CancellationToken.None);

        Assert.Equal(42L, policy.Revision);
        Assert.True(policy.BlockedDomains.SetEquals(blocked));
        Assert.True(policy.AllowedDomains.SetEquals(allowed));
    }

    [Fact]
    public async Task IntentionallyEmptyPolicyWithMatchingHashIsAccepted()
    {
        using var client = Client(Policy([], []));
        var policy = await Api(client).FetchPolicyAsync(CancellationToken.None);
        Assert.Empty(policy.BlockedDomains);
    }

    [Theory]
    [InlineData("{}")]
    [InlineData("{\"revision\":42,\"blocked_domains\":[]}")]
    [InlineData("null")]
    public async Task MalformedResponsesCannotBecomeAnEmptyPolicy(string json)
    {
        using var client = Client(json);
        await Assert.ThrowsAsync<InvalidOperationException>(() => Api(client).FetchPolicyAsync(CancellationToken.None));
    }

    [Fact]
    public async Task IncompleteMismatchedAndInvalidPoliciesAreRejected()
    {
        foreach (var json in new[] {
            Policy(["one.example"], [], complete: false),
            Policy(["one.example"], [], hash: new string('0', 64)),
            Policy(["*.example"], []),
            Policy(["one.example", "one.example"], [])
        })
        {
            using var client = Client(json);
            await Assert.ThrowsAsync<InvalidOperationException>(() => Api(client).FetchPolicyAsync(CancellationToken.None));
        }
    }

    private static string Policy(string[] blocked, string[] allowed, bool complete = true, string? hash = null)
    {
        var canonical = string.Join("\n", blocked.Order(StringComparer.Ordinal)) + "\0" + string.Join("\n", allowed.Order(StringComparer.Ordinal));
        return JsonSerializer.Serialize(new {
            revision = 42,
            institution_id = 7,
            blocked_domains = blocked,
            allowed_domains = allowed,
            synced_at = DateTimeOffset.UtcNow,
            content_hash = hash ?? Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(canonical))),
            delivery = new { client = "endpoint_agent", complete, total_domains = blocked.Length, installed_domains = blocked.Length }
        });
    }

    private static SaferNetApiClient Api(HttpClient client) =>
        new(client, Options.Create(new AgentOptions { ServiceToken = "test", ManagedDeviceId = 1 }));

    private static HttpClient Client(string body) => new(new PolicyHandler(body)) { BaseAddress = new Uri("https://test.example/") };

    private sealed class PolicyHandler(string body) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(body, Encoding.UTF8, "application/json") });
    }
}
