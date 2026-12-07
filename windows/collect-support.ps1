# "Collect support files", the desktop shortcut the installer adds. It runs hidden: asks Windows
# for administrator rights (the logs folder is readable by SYSTEM and Administrators only), shows
# a small window to pick the time around the problem, then writes
# Visilant-support-<yyyyMMdd-HHmm>.zip to the Desktop of the person who opened it.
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
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
[Windows.Forms.Application]::EnableVisualStyles()

$Title = 'Visilant - Collect support files'
function Show-Message([string]$Text, [string]$Icon = 'Information') {
    [void][Windows.Forms.MessageBox]::Show($Text, $Title, 'OK', $Icon)
}

if (-not $Desktop) { $Desktop = [Environment]::GetFolderPath('Desktop') }
if (-not $UserTemp) { $UserTemp = [IO.Path]::GetTempPath() }

$identity = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $identity.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    # A folder path ending in \ would escape the closing quote.
    $arguments = '-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $PSCommandPath + '" -Desktop "' + $Desktop.TrimEnd('\') + '" -UserTemp "' + $UserTemp.TrimEnd('\') + '"'
    try {
        Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -Verb RunAs -WindowStyle Hidden -ArgumentList $arguments
    } catch {
        Show-Message 'The support files were not collected, because Windows permission was not given. Open "Collect support files" on the desktop again and select Yes.' 'Warning'
    }
    exit 0
}

# The window: From and To, default the last 3 days.
$form = New-Object Windows.Forms.Form
$form.Text = $Title
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.MinimizeBox = $false
$form.StartPosition = 'CenterScreen'
$form.TopMost = $true
$form.ClientSize = New-Object Drawing.Size(380, 190)
$form.Font = New-Object Drawing.Font('Segoe UI', 10)

function New-Picker([int]$Top, [datetime]$Value) {
    $picker = New-Object Windows.Forms.DateTimePicker
    $picker.Format = 'Custom'
    $picker.CustomFormat = 'dd-MM-yyyy  HH:mm'
    $picker.Location = New-Object Drawing.Point(80, $Top)
    $picker.Width = 280
    $picker.Value = $Value
    $form.Controls.Add($picker)
    return $picker
}
function New-Label([string]$Text, [int]$Left, [int]$Top, [int]$Width) {
    $label = New-Object Windows.Forms.Label
    $label.Text = $Text
    $label.Location = New-Object Drawing.Point($Left, $Top)
    $label.Size = New-Object Drawing.Size($Width, 24)
    $form.Controls.Add($label)
    return $label
}
$now = Get-Date
[void](New-Label 'From:' 20 22 60)
$fromPicker = New-Picker 20 $now.AddDays(-3)
[void](New-Label 'To:' 20 62 60)
$toPicker = New-Picker 60 $now
$note = New-Label 'Pick the time around when the problem happened.' 20 100 340
$collect = New-Object Windows.Forms.Button
$collect.Text = 'Collect'
$collect.Location = New-Object Drawing.Point(270, 140)
$collect.Size = New-Object Drawing.Size(90, 32)
$cancel = New-Object Windows.Forms.Button
$cancel.Text = 'Cancel'
$cancel.Location = New-Object Drawing.Point(170, 140)
$cancel.Size = New-Object Drawing.Size(90, 32)
$cancel.DialogResult = 'Cancel'
$form.Controls.AddRange(@($collect, $cancel))
$form.AcceptButton = $collect
$form.CancelButton = $cancel

$script:Zip = $null
$collect.Add_Click({
    $from = $fromPicker.Value
    $to = $toPicker.Value
    $problem = Get-SupportWindowProblem $from $to
    if ($problem -eq 'order') { Show-Message 'The From time must be before the To time.' 'Warning'; return }
    if ($problem -eq 'long') {
        $answer = [Windows.Forms.MessageBox]::Show('More than 7 days may make a large file. Continue?', $Title, 'YesNo', 'Question')
        if ($answer -ne 'Yes') { return }
    }
    $collect.Enabled = $false
    $cancel.Enabled = $false
    $note.Text = 'Collecting... this takes up to a minute.'
    $form.Refresh()
    try {
        $script:Zip = New-SupportBundle -Data (Join-Path $env:ProgramData 'Visilant') -ProgramFolder (Join-Path $env:ProgramFiles 'Visilant\InSight-Gateway') `
            -Desktop $Desktop -TempFolders @($UserTemp, [IO.Path]::GetTempPath(), (Join-Path $env:windir 'Temp')) -From $from -To $to
        $form.DialogResult = 'OK'
        $form.Close()
    } catch {
        Show-Message ('The support files could not be collected: ' + $_.Exception.Message + [Environment]::NewLine +
            'Take a photograph of this message and send it to Visilant support.') 'Error'
        $collect.Enabled = $true
        $cancel.Enabled = $true
        $note.Text = 'Pick the time around when the problem happened.'
    }
})

[void]$form.ShowDialog()
if (-not $script:Zip) { exit 0 }
# Show the file, so it is easy to attach to an email.
try { Start-Process -FilePath 'explorer.exe' -ArgumentList ('/select,"' + $script:Zip + '"') } catch { }
Show-Message ('Done. The support file is on the Desktop:' + [Environment]::NewLine + '    ' + $script:Zip + [Environment]::NewLine + [Environment]::NewLine +
    'Email this file to Visilant support, with what happened and the time it happened.')
exit 0
