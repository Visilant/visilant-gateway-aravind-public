# "Collect support files", the desktop shortcut the installer adds. Asks Windows for
# administrator rights (the logs folder is readable by SYSTEM and Administrators only), then
# writes Visilant-support-<yyyyMMdd-HHmm>.zip to the Desktop of the person who opened it.
# What the zip holds, and never holds, is in support-files.ps1. Works with the gateway stopped.
#
# -Desktop and -UserTemp are the opening person's own folders, passed to the elevated copy:
# when an administrator's password is typed at the prompt, the elevated copy runs as that
# administrator, whose Desktop and %TEMP% are elsewhere.
param(
    [string]$Desktop = '',
    [string]$UserTemp = ''
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
# Started from a PowerShell 7 window, Windows PowerShell would load PowerShell 7's modules.
$env:PSModulePath = [Environment]::GetEnvironmentVariable('PSModulePath', 'Machine')
. (Join-Path $PSScriptRoot 'support-files.ps1')

function Close-Window([string]$Text) {
    Write-Host ''
    Write-Host $Text
    Write-Host ''
    $null = Read-Host 'Press Enter to close this window'
}

if (-not $Desktop) { $Desktop = [Environment]::GetFolderPath('Desktop') }
if (-not $UserTemp) { $UserTemp = [IO.Path]::GetTempPath() }

$identity = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $identity.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host 'Collecting the Visilant support files. Select Yes when Windows asks for permission.'
    # A folder path ending in \ would escape the closing quote.
    $arguments = '-NoProfile -ExecutionPolicy Bypass -File "' + $PSCommandPath + '" -Desktop "' + $Desktop.TrimEnd('\') + '" -UserTemp "' + $UserTemp.TrimEnd('\') + '"'
    try {
        Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -Verb RunAs -ArgumentList $arguments
    } catch {
        Close-Window 'The support files were not collected, because Windows permission was not given. Open "Collect support files" on the desktop again and select Yes.'
    }
    exit 0
}

Write-Host 'Collecting the Visilant support files. This takes up to a minute...'
try {
    $zip = New-SupportBundle -Data (Join-Path $env:ProgramData 'Visilant') -ProgramFolder (Join-Path $env:ProgramFiles 'Visilant\InSight-Gateway') `
        -Desktop $Desktop -TempFolders @($UserTemp, [IO.Path]::GetTempPath(), (Join-Path $env:windir 'Temp'))
} catch {
    Close-Window ('The support files could not be collected: ' + $_.Exception.Message + [Environment]::NewLine +
        'Take a photograph of this window and send it to Visilant support.')
    exit 1
}
# Show the file, so it is easy to attach to an email.
try { Start-Process -FilePath 'explorer.exe' -ArgumentList ('/select,"' + $zip + '"') } catch { }
Close-Window ('Done. The support file is on the Desktop:' + [Environment]::NewLine + '    ' + $zip + [Environment]::NewLine + [Environment]::NewLine +
    'Email this file to Visilant support, with what happened and the time it happened.')
exit 0
