# Keeps the HTTPS firewall rule on the port saved in config.json, as run.ps1 does at every start.
# Gateway Setup's launcher runs it (hidden, as SYSTEM) right after Activate turns HTTPS on, so
# phones can connect without waiting for the next restart. Exit code 0 when the rule is right,
# 1 when it could not be set; either way the reason is in logs\firewall.log.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$data = Join-Path $env:ProgramData 'Visilant'
$log = Join-Path $data 'logs\firewall.log'
try {
    . (Join-Path $PSScriptRoot 'firewall.ps1')
    $port = Get-GatewayHttpsPort -DataFolder $data
    $result = Sync-GatewayHttpsFirewallRule -RuleName 'Visilant InSight-Gateway HTTPS' -Program (Join-Path $PSScriptRoot 'runtime\node.exe') -Port $port
    if ($result -ne 'correct' -and $result -ne 'absent') {
        Add-Content -LiteralPath $log -Value ((Get-Date).ToString('o') + ' HTTPS firewall rule ' + $result + ' for TCP port ' + $port + ' from the local subnet, after Gateway Setup.') -ErrorAction SilentlyContinue
    }
    exit 0
} catch {
    Add-Content -LiteralPath $log -Value ((Get-Date).ToString('o') + ' HTTPS firewall rule could not be set after Gateway Setup: ' + $_.Exception.Message + ' Phones may be blocked. Restart the computer or run the installer again.') -ErrorAction SilentlyContinue
    [Console]::Error.WriteLine('The HTTPS firewall rule could not be set.')
    exit 1
}
