<#
.SYNOPSIS
    Removes the SAFERNET endpoint agent and restores the original DNS configuration.

.DESCRIPTION
    DNS is restored before the resolver is stopped, so the machine never sits
    pointed at a resolver that is no longer running. Adapters are matched by
    their interface GUID, which survives a rename, and an adapter that no longer
    exists is reported rather than failing the uninstall — a removed dock or
    disabled Wi-Fi card must not leave the agent installed.

    The backup is kept when any adapter could not be restored, so a second
    attempt still has something to work from.
#>
param([switch]$KeepConfiguration)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$ServiceName = 'SaferNetAgent'

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Run this uninstaller as Administrator.' }

$dataDirectory = Join-Path $env:ProgramData 'SaferNET'
$backupPath = Join-Path $dataDirectory 'dns-backup.json'

function Resolve-InterfaceIndex {
    <#
        Finds the adapter a backup entry describes. The GUID is authoritative
        because it survives a rename; the recorded alias and index are only
        fallbacks, and either may now belong to a different adapter.
    #>
    param([Parameter(Mandatory)]$Adapter)

    if ($Adapter.PSObject.Properties.Name -contains 'InterfaceGuid' -and $Adapter.InterfaceGuid) {
        $matched = Get-NetAdapter -ErrorAction SilentlyContinue |
            Where-Object { $_.InterfaceGuid -eq $Adapter.InterfaceGuid } |
            Select-Object -First 1

        if ($matched) { return $matched.InterfaceIndex }
    }

    if ($Adapter.PSObject.Properties.Name -contains 'InterfaceAlias' -and $Adapter.InterfaceAlias) {
        $matched = Get-NetAdapter -Name $Adapter.InterfaceAlias -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($matched) { return $matched.InterfaceIndex }
    }

    if (Get-NetAdapter -InterfaceIndex $Adapter.InterfaceIndex -ErrorAction SilentlyContinue) {
        return $Adapter.InterfaceIndex
    }

    return $null
}

$unrestored = 0

if (Test-Path $backupPath) {
    $backup = Get-Content $backupPath -Raw | ConvertFrom-Json

    # Accepts both the current shape and a flat array written by an older installer.
    $adapters = if ($backup.PSObject.Properties.Name -contains 'Adapters') { @($backup.Adapters) } else { @($backup) }

    foreach ($adapter in $adapters) {
        $index = Resolve-InterfaceIndex -Adapter $adapter

        if ($null -eq $index) {
            Write-Warning "Adapter '$($adapter.InterfaceAlias)' is no longer present; skipping its DNS restore."
            continue
        }

        try {
            $fromDhcp = $adapter.PSObject.Properties.Name -contains 'DnsFromDhcp' -and $adapter.DnsFromDhcp

            if ($fromDhcp) {
                # Putting the addresses back would leave it statically configured
                # forever; it has to be handed back to DHCP.
                Set-DnsClientServerAddress -InterfaceIndex $index -ResetServerAddresses
                Write-Host "Restored '$($adapter.InterfaceAlias)' to DHCP-supplied DNS."
            } else {
                Set-DnsClientServerAddress -InterfaceIndex $index -ServerAddresses @($adapter.ServerAddresses)
                Write-Host "Restored '$($adapter.InterfaceAlias)' to $($adapter.ServerAddresses -join ', ')."
            }
        } catch {
            $unrestored++
            Write-Warning "Could not restore '$($adapter.InterfaceAlias)': $($_.Exception.Message)"
        }
    }
} else {
    Write-Warning "No DNS backup at $backupPath. Any adapter left pointing at 127.0.0.1 must be reset by hand."
}

if (Get-Service $ServiceName -ErrorAction SilentlyContinue) {
    Stop-Service $ServiceName -Force
    sc.exe delete $ServiceName | Out-Null
    Start-Sleep -Seconds 2
}

$browserEnrollment = Join-Path $dataDirectory 'browser-enrollment.json'
if (Test-Path -LiteralPath $browserEnrollment) {
    $enrollment = Get-Content -LiteralPath $browserEnrollment -Raw | ConvertFrom-Json
    $extensionId = $enrollment.extension_id
    if ($extensionId -cmatch '^[a-p]{32}$') {
        $policy = "HKLM:\SOFTWARE\Policies\Google\Chrome\3rdparty\extensions\$extensionId\policy"
        foreach ($name in @('apiBaseUrl', 'token', 'device_id', 'workstation_id')) {
            Remove-ItemProperty -LiteralPath $policy -Name $name -ErrorAction SilentlyContinue
        }
        $forceList = 'HKLM:\SOFTWARE\Policies\Google\Chrome\ExtensionInstallForcelist'
        if (Test-Path -LiteralPath $forceList) {
            $key = Get-Item -LiteralPath $forceList
            foreach ($name in $key.GetValueNames()) {
                if ([string]$key.GetValue($name) -like "$extensionId;*") {
                    Remove-ItemProperty -LiteralPath $forceList -Name $name
                }
            }
        }
        $chromePolicy = 'HKLM:\SOFTWARE\Policies\Google\Chrome'
        $chromeKey = Get-Item -LiteralPath $chromePolicy -ErrorAction SilentlyContinue
        $currentDoh = if ($chromeKey) { $chromeKey.GetValue('DnsOverHttpsMode', $null) } else { $null }
        if ($currentDoh -ceq 'off' -and $enrollment.PSObject.Properties.Name -contains 'managed_doh' -and $enrollment.managed_doh) {
            if ($enrollment.had_doh_mode) {
                New-ItemProperty -Path $chromePolicy -Name DnsOverHttpsMode -Value $enrollment.doh_mode -PropertyType String -Force | Out-Null
            } else {
                Remove-ItemProperty -LiteralPath $chromePolicy -Name DnsOverHttpsMode -ErrorAction SilentlyContinue
            }
        }
        $current = if ($chromeKey) { $chromeKey.GetValue('DeveloperToolsAvailability', $null) } else { $null }
        if ($current -eq 0 -and $enrollment.PSObject.Properties.Name -contains 'had_developer_tools') {
            if ($enrollment.had_developer_tools) {
                New-ItemProperty -Path $chromePolicy -Name DeveloperToolsAvailability -Value $enrollment.developer_tools -PropertyType DWord -Force | Out-Null
            } else {
                Remove-ItemProperty -LiteralPath $chromePolicy -Name DeveloperToolsAvailability -ErrorAction SilentlyContinue
            }
        }
    }
}

Remove-Item -LiteralPath (Join-Path $env:ProgramFiles 'SaferNET Agent') -Recurse -Force -ErrorAction SilentlyContinue

if ($unrestored -gt 0) {
    Write-Warning "$unrestored adapter(s) were not restored, so $backupPath has been kept. Re-run this uninstaller once they are available."
} elseif (-not $KeepConfiguration) {
    Remove-Item -LiteralPath $dataDirectory -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host 'SAFERNET Endpoint Agent uninstalled.'
