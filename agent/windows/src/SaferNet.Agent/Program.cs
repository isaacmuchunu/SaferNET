using Microsoft.Extensions.Options;
using SaferNet.Agent;

var builder = Host.CreateApplicationBuilder(args);
builder.Services.AddWindowsService(options => options.ServiceName = "SAFERNET Endpoint Agent");
builder.Services.AddOptions<AgentOptions>()
    .Bind(builder.Configuration.GetSection("Agent"))
    .ValidateDataAnnotations()
    .Validate(options => Uri.TryCreate(options.ApiBaseUrl, UriKind.Absolute, out var uri)
        && (uri.Scheme == Uri.UriSchemeHttps || (uri.Scheme == Uri.UriSchemeHttp && uri.IsLoopback))
        && string.IsNullOrEmpty(uri.UserInfo) && string.IsNullOrEmpty(uri.Query)
        && string.IsNullOrEmpty(uri.Fragment), "Use an HTTPS API URL (HTTP only for local development).")
    .ValidateOnStart();
builder.Services.AddSingleton<PolicyStore>();
builder.Services.AddSingleton<DnsFilter>();
builder.Services.AddSingleton<BlockedDomainReporter>();
builder.Services.AddHostedService(services => services.GetRequiredService<BlockedDomainReporter>());
builder.Services.AddHttpClient<SaferNetApiClient>((services, client) =>
{
    var options = services.GetRequiredService<IOptions<AgentOptions>>().Value;
    client.BaseAddress = new Uri(options.ApiBaseUrl.TrimEnd('/') + "/");
    client.Timeout = TimeSpan.FromSeconds(15);
    client.DefaultRequestHeaders.Authorization = new("Bearer", options.ServiceToken);
    client.DefaultRequestHeaders.UserAgent.ParseAdd("SaferNET-Windows-Agent/1.0.0");
}).ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler { AllowAutoRedirect = false });
builder.Services.AddHostedService<AgentWorker>();

await builder.Build().RunAsync();
