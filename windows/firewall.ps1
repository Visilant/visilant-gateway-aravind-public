# Shared firewall rule logic. Dot-sourced by install.ps1 (install and re-run), install-steps.ps1,
# firewall-sync.ps1 and run.ps1 (every start), so the rules always follow config.json.
# Must run elevated. Defines functions only; it has no side effects when loaded.

function Get-GatewayListenPort {
    param([Parameter(Mandatory=$true)][string]$DataFolder)
    # The setup wizard writes listen_port to config.json in the data folder. Before the
    # wizard has saved settings there is no file, and the wizard default of 8080 applies.
    $configFile = Join-Path $DataFolder 'config.json'
    if (-not (Test-Path -LiteralPath $configFile)) { return 8080 }
    $port = 0
    try { $port = [int](Get-Content -LiteralPath $configFile -Raw | ConvertFrom-Json).listen_port } catch { $port = 0 }
    if ($port -lt 1 -or $port -gt 65535 -or $port -eq 8081) {
        throw 'The saved gateway port is invalid. Preserve the data folder and ask the administrator to check config.json.'
    }
    return $port
}

# The HTTPS port from config.json, or 0 when config.json has no "https" block.
function Get-GatewayHttpsPort {
    param([Parameter(Mandatory=$true)][string]$DataFolder)
    $configFile = Join-Path $DataFolder 'config.json'
    if (-not (Test-Path -LiteralPath $configFile)) { return 0 }
    # Strict mode (run.ps1, install.ps1) makes reading a missing JSON property an error, so
    # check that each property exists before reading it.
    $https = $null
    try {
        $config = Get-Content -LiteralPath $configFile -Raw | ConvertFrom-Json
        if ($config.PSObject.Properties['https']) { $https = $config.https }
    } catch { $https = $null }
    if ($null -eq $https) { return 0 }
    # The gateway's default when the block has no port.
    $port = 8443
    if ($https.PSObject.Properties['port'] -and $null -ne $https.port) { try { $port = [int]$https.port } catch { $port = 0 } }
    if ($port -lt 1 -or $port -gt 65535 -or $port -eq 8081) {
        throw 'The saved HTTPS port is invalid. Preserve the data folder and ask the administrator to check config.json.'
    }
    return $port
}

# Both rules, from config.json. With HTTPS on, phones use only HTTPS and the gateway answers
# plain HTTP on this computer only, so the HTTP rule is removed; with HTTPS off, the HTTP rule
# is kept and the HTTPS rule removed.
# Returns { HttpPort, Http, HttpsPort, Https }, each result as Sync-GatewayHttpsFirewallRule's.
function Sync-GatewayFirewallRules {
    param(
        [Parameter(Mandatory=$true)][string]$DataFolder,
        [Parameter(Mandatory=$true)][string]$Program,
        [Parameter(Mandatory=$true)][string]$HttpRuleName,
        [Parameter(Mandatory=$true)][string]$HttpsRuleName
    )
    $httpsPort = Get-GatewayHttpsPort -DataFolder $DataFolder
    $httpPort = 0
    if ($httpsPort -eq 0) { $httpPort = Get-GatewayListenPort -DataFolder $DataFolder }
    # The rule that opens comes first, so a failure never leaves phones with neither rule.
    if ($httpsPort -ne 0) {
        $https = Sync-GatewayHttpsFirewallRule -RuleName $HttpsRuleName -Program $Program -Port $httpsPort
        $http = Sync-GatewayHttpsFirewallRule -RuleName $HttpRuleName -Program $Program -Port $httpPort
    } else {
        $http = Sync-GatewayHttpsFirewallRule -RuleName $HttpRuleName -Program $Program -Port $httpPort
        $https = Sync-GatewayHttpsFirewallRule -RuleName $HttpsRuleName -Program $Program -Port $httpsPort
    }
    return [pscustomobject]@{ HttpPort = $httpPort; Http = $http; HttpsPort = $httpsPort; Https = $https }
}

# Keeps one rule on a port, or removes it when Port is 0. Used for the HTTP and HTTPS rules.
# Returns 'correct', 'created', 'replaced', 'removed' or 'absent'.
function Sync-GatewayHttpsFirewallRule {
    param(
        [Parameter(Mandatory=$true)][string]$RuleName,
        [Parameter(Mandatory=$true)][string]$Program,
        [Parameter(Mandatory=$true)][int]$Port
    )
    if ($Port -ne 0) { return Set-GatewayFirewallRule -RuleName $RuleName -Program $Program -Port $Port }
    if (@(Get-NetFirewallRule -DisplayName $RuleName -ErrorAction SilentlyContinue).Count -eq 0) { return 'absent' }
    Remove-NetFirewallRule -DisplayName $RuleName
    return 'removed'
}

# Returns 'correct', 'created' or 'replaced'.
function Set-GatewayFirewallRule {
    param(
        [Parameter(Mandatory=$true)][string]$RuleName,
        [Parameter(Mandatory=$true)][string]$Program,
        [Parameter(Mandatory=$true)][int]$Port
    )
    $rules = @(Get-NetFirewallRule -DisplayName $RuleName -ErrorAction SilentlyContinue)
    $correct = $false
    if ($rules.Count -eq 1) {
        $rule = $rules[0]
        $portFilter = Get-NetFirewallPortFilter -AssociatedNetFirewallRule $rule
        $localPorts = @($portFilter.LocalPort)
        $addresses = @((Get-NetFirewallAddressFilter -AssociatedNetFirewallRule $rule).RemoteAddress)
        $ruleProgram = [string](Get-NetFirewallApplicationFilter -AssociatedNetFirewallRule $rule).Program
        $ruleProfile = [string]$rule.Profile
        $profileOk = ($ruleProfile -eq 'Any') -or (($ruleProfile -match 'Domain') -and ($ruleProfile -match 'Private') -and ($ruleProfile -match 'Public'))
        $correct = ([string]$rule.Enabled -eq 'True') -and ([string]$rule.Direction -eq 'Inbound') -and ([string]$rule.Action -eq 'Allow') -and
            ([string]$portFilter.Protocol -eq 'TCP') -and ($localPorts.Count -eq 1) -and ([string]$localPorts[0] -eq [string]$Port) -and
            ($addresses.Count -eq 1) -and ([string]$addresses[0] -eq 'LocalSubnet') -and
            ($ruleProgram -eq $Program) -and $profileOk
    }
    if ($correct) { return 'correct' }
    if ($rules.Count -gt 0) { Remove-NetFirewallRule -DisplayName $RuleName }
    # Scope: this node.exe only, TCP on the gateway port only, from the local subnet only.
    # The Public profile is included on purpose. Hospital LANs on non-domain PCs are often
    # classed as Public by Windows, and without it phones on the ward are silently blocked.
    # The LocalSubnet and port limits are what keep that inclusion narrow.
    New-NetFirewallRule -DisplayName $RuleName -Direction Inbound -Program $Program -Protocol TCP -LocalPort $Port -RemoteAddress LocalSubnet -Profile Domain,Private,Public -Action Allow | Out-Null
    if ($rules.Count -eq 0) { return 'created' }
    return 'replaced'
}
