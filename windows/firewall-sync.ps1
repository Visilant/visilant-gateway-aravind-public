# Keeps the firewall rules on config.json, as run.ps1 does at every start: the HTTPS rule while
# HTTPS is on (and then no HTTP rule), the HTTP rule while it is off. Gateway Setup's launcher
# runs it (hidden, as SYSTEM) right after Activate turns HTTPS on, so phones can connect without
# waiting for the next restart. Exit code 0 when the rule is right,
# 1 when it could not be set; either way the reason is in logs\firewall.log.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$data = Join-Path $env:ProgramData 'Visilant'
$log = Join-Path $data 'logs\firewall.log'
try {
    . (Join-Path $PSScriptRoot 'firewall.ps1')
    $rules = Sync-GatewayFirewallRules -DataFolder $data -Program (Join-Path $PSScriptRoot 'runtime\node.exe') -HttpRuleName 'Visilant InSight-Gateway' -HttpsRuleName 'Visilant InSight-Gateway HTTPS'
    # Logged in the order they were applied: the rule that opens first.
    $order = @('Http', 'Https')
    if ($rules.HttpsPort -ne 0) { $order = @('Https', 'Http') }
    foreach ($kind in $order) {
        $result = $rules.$kind
        if ($result -ne 'correct' -and $result -ne 'absent') {
            Add-Content -LiteralPath $log -Value ((Get-Date).ToString('o') + ' ' + $kind.ToUpper() + ' firewall rule ' + $result + ' for TCP port ' + $rules.($kind + 'Port') + ' from the local subnet, after Gateway Setup.') -ErrorAction SilentlyContinue
        }
    }
    exit 0
} catch {
    Add-Content -LiteralPath $log -Value ((Get-Date).ToString('o') + ' Firewall rules could not be set after Gateway Setup: ' + $_.Exception.Message + ' Phones may be blocked. Restart the computer or run the installer again.') -ErrorAction SilentlyContinue
    [Console]::Error.WriteLine('The firewall rules could not be set.')
    exit 1
}
