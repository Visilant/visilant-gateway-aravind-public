# The Windows work of the InSight-Gateway installer. gateway.iss runs one step at a time,
# hidden, with 64-bit Windows PowerShell 5.1 as Administrator:
#
#   Inspect          read-only, before any page that depends on it: what Prepare would decide,
#                    which HTTPS certificate is installed (the certificate tool's inspect),
#                    which certificate page to show, and what the command-line switches ask.
#                    Writes nothing except the install log.
#   Prepare          before any file is copied: decide what to do with this computer
#                    (install-decisions.ps1), then stop the installed gateway and check
#                    that its ports are free. Refuses, changing nothing, when it must.
#   Stage            after Prepare, when a certificate file was chosen: the certificate tool
#                    checks it again and writes it to the data folder's tls folder under new
#                    names (config.json is not touched). On a refusal the gateway is started
#                    again and nothing was changed.
#   Configure        after the files are copied: remove stale files, protect the data
#                    folder, copy the installer's own log (-SetupLog) into logs\, commit a
#                    staged certificate (the tool switches config.json), register the startup
#                    task, firewall rules and shortcut, start the gateway and wait for it, then
#                    wait for the gateway to report whether the new certificate is served.
#   Resume           the installation was cancelled after Prepare stopped the gateway: start
#                    it again with whatever files are in place, and say so.
#   Uninstall        stop the gateway, remove the task, firewall rules and shortcut. Data is
#                    kept. Inno removes the program folder afterwards; a file still locked by
#                    a process that would not stop is removed at the next restart.
#
# Never waits for input. Each step appends to C:\ProgramData\Visilant\logs\install-<date>.log,
# with how long each part took, and writes its result to -ResultFile for the installer to show:
# the first line is the outcome (Fresh, Update, Reinstall, Done, Refused, Failed), the other
# lines are messages. Exit code 0 is success, 1 a refusal that changed nothing, 2 a failure.
# While it works it prints "STATUS: <text>" lines, which the installer shows as progress.
#
# The certificate password never passes through this script's command line: the certificate
# tool reads it from INSIGHT_GATEWAY_CERT_PASSWORD, which the installer sets for the Stage step.
param(
    [Parameter(Mandatory = $true)][ValidateSet('Inspect', 'Prepare', 'Stage', 'Configure', 'Resume', 'Uninstall')][string]$Step,
    [Parameter(Mandatory = $true)][string]$ResultFile,
    [string]$BuildName = '',
    [int]$BuildNumber = 0,
    [switch]$BuildIsRelease,
    # Inspect and Stage run the certificate tool unpacked to the installer's temporary folder.
    [string]$Node = '',
    [string]$CertificateTool = '',
    # Inspect: the certificate switches the installer was started with.
    [switch]$CertFileGiven,
    [switch]$KeepCertificate,
    [switch]$NoCertificate,
    [switch]$Silent,
    # Stage: the file the person chose and the SHA-256 the check printed for it.
    [string]$CertificateFile = '',
    [string]$CertificateSha256 = '',
    # Configure: a certificate was staged and is committed now.
    [switch]$CommitCertificate,
    # Configure: the installer's own log (Setup Log <date>.txt in %TEMP%), copied into logs\
    # so it outlasts temporary-file cleanup.
    [string]$SetupLog = ''
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
# Started from a PowerShell 7 window (through the installer), this Windows PowerShell inherits
# PowerShell 7's module path and finds its own core modules there, which it cannot load:
# Get-FileHash and others then "are not recognized". Use Windows PowerShell's own module path.
$env:PSModulePath = [Environment]::GetEnvironmentVariable('PSModulePath', 'Machine')
. (Join-Path $PSScriptRoot 'release.ps1')
. (Join-Path $PSScriptRoot 'install-decisions.ps1')
. (Join-Path $PSScriptRoot 'firewall.ps1')
. (Join-Path $PSScriptRoot 'support-files.ps1')

$Target = Join-Path $env:ProgramFiles 'Visilant\InSight-Gateway'
$Data = Join-Path $env:ProgramData 'Visilant'
$LogRoot = Join-Path $Data 'logs'
$LogFile = Join-Path $LogRoot ('install-' + (Get-Date -Format 'yyyyMMdd') + '.log')
$InstalledNode = Join-Path $Target 'runtime\node.exe'
$InstalledTool = Join-Path $Target 'certificate-tool.cjs'
$TlsRecord = Join-Path $Data 'tls\install.json'
# How long Configure waits for the gateway to report whether the new certificate is served:
# the launcher's check takes up to 2 minutes for the gateway to answer, 10 s for the
# handshake, and a restart if it rolls back.
$CertificateWaitSeconds = 180
$Shortcut = Join-Path ([Environment]::GetFolderPath('CommonDesktopDirectory')) 'Gateway Setup.url'
$HttpsRuleName = $GatewayTaskName + ' HTTPS'
$RecordKey = 'HKLM:\SOFTWARE\Visilant\InSight-Gateway'
$SetupUrl = 'http://127.0.0.1:8081'

# --- Logging and results ---------------------------------------------------------------

function Protect-Folder([string]$Path) {
    New-Item -ItemType Directory -Path $Path -Force | Out-Null
    & icacls.exe $Path /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw ('Could not protect ' + $Path + ' for SYSTEM and Administrators only.') }
    # Explicit entries for anyone else stay after /inheritance:r: a folder created where nothing
    # is inherited gets its creator's, and an older data folder may carry one added by hand.
    $rules = (Get-Acl -LiteralPath $Path).GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier])
    foreach ($sid in @($rules | ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique)) {
        if ($sid -in @('S-1-5-18', 'S-1-5-32-544')) { continue }
        & icacls.exe $Path /remove ('*' + $sid) | Out-Null
        if ($LASTEXITCODE -ne 0) { throw ('Could not protect ' + $Path + ' for SYSTEM and Administrators only.') }
    }
}

function Write-Log([string]$Text) {
    # Never write through a linked data folder: Prepare refuses it, promising nothing changed.
    if ($script:DataLinked) { return }
    try {
        # Creating logs\ would also create the data folder, inheriting ProgramData's access
        # (Users may read). Protect it first, so nothing written in it later is readable by all.
        if (-not (Test-Path -LiteralPath $LogRoot)) {
            if (-not (Test-Path -LiteralPath $Data)) { Protect-Folder $Data }
            Protect-Folder $LogRoot
        }
        Add-Content -LiteralPath $LogFile -Value ((Get-Date).ToString('o') + ' [' + $Step + '] ' + $Text)
    } catch { }
}

# Says what the step is doing now: the installer shows it, so the window never looks frozen.
function Write-Status([string]$Text) {
    Write-Log $Text
    try { [Console]::Out.WriteLine('STATUS: ' + $Text) } catch { }
}

# Seconds since the last call, for the log: "(1.2 s)".
$script:Clock = [Diagnostics.Stopwatch]::StartNew()
function Get-Lap {
    $seconds = $script:Clock.Elapsed.TotalSeconds
    $script:Clock.Restart()
    return '(' + $seconds.ToString('0.0', [Globalization.CultureInfo]::InvariantCulture) + ' s)'
}

function Complete-Step([string]$Outcome, [string[]]$Messages, [int]$ExitCode) {
    Write-Log ($Outcome + ': ' + (@($Messages) -join ' | '))
    # UTF-8 without a byte-order mark: the installer compares the first line to the outcome
    # names, and Windows PowerShell's -Encoding UTF8 would put a mark before it.
    [IO.File]::WriteAllLines($ResultFile, [string[]](@($Outcome) + @($Messages)), (New-Object Text.UTF8Encoding $false))
    exit $ExitCode
}

# --- Facts about this computer ----------------------------------------------------------

# The first link (junction or symbolic link) on the path or any of its parents.
function Find-Link([string]$Path) {
    $current = [IO.Path]::GetFullPath($Path)
    while ($current) {
        if (Test-Path -LiteralPath $current) {
            $item = Get-Item -LiteralPath $current -Force
            if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
                return [pscustomobject]@{ Path = $current; Target = (@($item.Target) -join ', ') }
            }
        }
        $current = Split-Path -Parent $current
    }
    return $null
}

function Get-GatewayTask {
    # Enumerate rather than ask by name: an access error must stop the step, not look like "no task".
    $tasks = @(Get-ScheduledTask | Where-Object { $_.TaskName -eq $GatewayTaskName -and $_.TaskPath -eq '\' })
    if ($tasks.Count -eq 0) { return $null }
    return $tasks[0]
}

# A task action's command line. Actions that run no program (COM handlers, e-mail) have no
# Execute or Arguments, and reading a missing property is an error in strict mode.
function Get-ActionText($Action, [string]$Name) {
    if ($Action.PSObject.Properties[$Name]) { return [string]$Action.$Name }
    return ''
}

function Test-OurTask($Task) {
    $actions = @($Task.Actions)
    return ($actions.Count -eq 1) -and (Test-OurTaskAction -Execute (Get-ActionText $actions[0] 'Execute') -Arguments (Get-ActionText $actions[0] 'Arguments') -ProgramFolder $Target)
}

# Our task, or $null when there is none or the task with our name is someone else's.
function Get-OurTask {
    $task = Get-GatewayTask
    if ($task -and (Test-OurTask $task)) { return $task }
    return $null
}

function Get-GatewayFirewallRules {
    return @(@($GatewayTaskName, $HttpsRuleName) | ForEach-Object { Get-NetFirewallRule -DisplayName $_ -ErrorAction SilentlyContinue })
}

# Every file under application\ and runtime\: path relative to the program folder -> size.
# One directory listing; reading each file separately takes seconds per thousand files.
function Get-InstalledSizes {
    $sizes = @{}
    foreach ($folder in @('application', 'runtime')) {
        $root = New-Object IO.DirectoryInfo (Join-Path $Target $folder)
        if (-not $root.Exists) { continue }
        foreach ($file in $root.EnumerateFiles('*', [IO.SearchOption]::AllDirectories)) {
            $sizes[$file.FullName.Substring($Target.Length + 1)] = $file.Length
        }
    }
    return $sizes
}

function Get-InstalledFacts {
    $links = @()
    foreach ($path in @($Target, $Data)) { $link = Find-Link $path; if ($link) { $links += $link } }

    $task = $null
    $scheduled = Get-GatewayTask
    if ($scheduled) {
        $ours = Test-OurTask $scheduled
        $description = (@(@($scheduled.Actions) | ForEach-Object { ((Get-ActionText $_ 'Execute') + ' ' + (Get-ActionText $_ 'Arguments')).Trim() }) -join '; ')
        if (-not $description) { $description = 'an action that is not a program' }
        $task = [pscustomobject]@{ IsOurs = $ours; Enabled = ([string]$scheduled.State -ne 'Disabled'); Action = $description }
    }

    $rules = @()
    foreach ($rule in (Get-GatewayFirewallRules)) {
        $program = [string]($rule | Get-NetFirewallApplicationFilter).Program
        $rules += [pscustomobject]@{ Name = $rule.DisplayName; Program = $program; IsOurs = ($program -ieq $InstalledNode) }
    }

    $damaged = 0
    $installedManifest = Join-Path $Target 'manifest.json'
    if (Test-Path -LiteralPath $installedManifest) {
        $entries = @((Get-Content -LiteralPath $installedManifest -Raw | ConvertFrom-Json).files)
        $damaged = Get-DamagedFileCount -ManifestEntries $entries -InstalledSizes (Get-InstalledSizes)
        Write-Log ('Checked ' + $entries.Count + ' program files: ' + $damaged + ' missing or changed. ' + (Get-Lap))
    }

    $dataHasContent = $false
    if (Test-Path -LiteralPath $Data) {
        $dataHasContent = @(Get-ChildItem -LiteralPath $Data -Force | Where-Object { $_.Name -ne 'logs' }).Count -gt 0
    }

    $record = $null
    if (Test-Path -LiteralPath $RecordKey) {
        $values = Get-ItemProperty -LiteralPath $RecordKey
        if ($values.PSObject.Properties['Release'] -and $values.PSObject.Properties['ReleaseNumber']) {
            $record = [pscustomobject]@{ Name = [string]$values.Release; Number = [int]$values.ReleaseNumber }
        }
    }

    $httpsOn = $false
    try { $httpsOn = (Get-GatewayHttpsPort -DataFolder $Data) -ne 0 } catch { $httpsOn = $false }

    return [pscustomobject]@{
        Links = $links; Task = $task; FirewallRules = $rules; HttpsOn = $httpsOn
        ProgramFolderExists = (Test-Path -LiteralPath $Target); ProgramFilesDamaged = $damaged
        ShortcutExists = (Test-Path -LiteralPath $Shortcut); DataHasContent = $dataHasContent; Record = $record
    }
}

# --- Stopping and starting ---------------------------------------------------------------

# Set once this run has stopped our gateway, so a failure starts it again.
$script:StoppedGateway = $false

# Stops our gateway. Returns ids of our runtime processes that would not stop.
function Stop-Gateway {
    $script:StoppedGateway = $true
    $task = Get-OurTask
    if ($task) {
        $task | Disable-ScheduledTask | Out-Null
        $task | Stop-ScheduledTask
    }
    $prefix = (Join-Path $Target 'runtime') + '\'
    $stuck = @()
    foreach ($process in @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) })) {
        $live = Get-Process -Id $process.ProcessId -ErrorAction SilentlyContinue
        if (-not $live) { continue }
        try { $live | Stop-Process -Force } catch { }
        if (-not $live.WaitForExit(15000)) { $stuck += [int]$process.ProcessId }
    }
    Write-Log ('Stopped the gateway. Processes that did not stop: ' + $stuck.Count + '. ' + (Get-Lap))
    return $stuck
}

# Processes listening on the setup port, the gateway port and, when configured, the HTTPS port.
function Get-PortListeners {
    $ports = @(8081)
    try { $ports += Get-GatewayListenPort -DataFolder $Data } catch { $ports += 8080 }
    try { $https = Get-GatewayHttpsPort -DataFolder $Data; if ($https -gt 0) { $ports += $https } } catch { }
    $listeners = @()
    foreach ($port in $ports) {
        foreach ($connection in @(Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue)) {
            $path = $null
            $owner = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + [int]$connection.OwningProcess) -ErrorAction SilentlyContinue
            if ($owner) { $path = $owner.ExecutablePath }
            $listeners += [pscustomobject]@{ Port = $port; ProcessId = [int]$connection.OwningProcess; Path = $path }
        }
    }
    return $listeners
}

# Enables and starts our task if it is registered. Returns whether setup answered within $Seconds.
function Start-Gateway([int]$Seconds) {
    $task = Get-OurTask
    if (-not $task) { return $false }
    $task | Enable-ScheduledTask | Out-Null
    Start-ScheduledTask -TaskName $GatewayTaskName
    for ($i = 0; $i -lt $Seconds; $i++) {
        try { $null = Invoke-WebRequest ($SetupUrl + '/api/session') -UseBasicParsing -TimeoutSec 2; return $true } catch { Start-Sleep -Seconds 1 }
    }
    return $false
}

# --- The HTTPS certificate ----------------------------------------------------------------

# Runs the certificate tool and returns its output lines. The password, when one is needed,
# is already in INSIGHT_GATEWAY_CERT_PASSWORD; nothing here reads or logs it.
function Invoke-CertificateTool([string]$NodeExe, [string]$Tool, [string[]]$Arguments) {
    if (-not (Test-Path -LiteralPath $NodeExe) -or -not (Test-Path -LiteralPath $Tool)) {
        throw 'The certificate tool is missing from the installer. Download the installer again.'
    }
    $output = @(& $NodeExe $Tool @Arguments)
    return [pscustomobject]@{ ExitCode = $LASTEXITCODE; Lines = @($output | ForEach-Object { [string]$_ }) }
}

# tls\install.json: { State, ErrorCode, Reason }, or $null when there is none or it cannot be read.
function Get-CertificateRecord {
    if (-not (Test-Path -LiteralPath $TlsRecord)) { return $null }
    try {
        $record = Get-Content -LiteralPath $TlsRecord -Raw | ConvertFrom-Json
        $errorCode = ''; $reason = ''
        if ($record.PSObject.Properties['error_code']) { $errorCode = [string]$record.error_code }
        if ($record.PSObject.Properties['reason']) { $reason = [string]$record.reason }
        return [pscustomobject]@{ State = [string]$record.state; ErrorCode = $errorCode; Reason = $reason }
    } catch { return $null }
}

# IPv4 addresses of connected adapters with a default gateway: where phones reach this computer.
function Get-LanAddresses {
    try {
        return @(Get-NetIPConfiguration -ErrorAction Stop | Where-Object { $_.IPv4DefaultGateway -and $_.NetAdapter -and [string]$_.NetAdapter.Status -eq 'Up' } |
            ForEach-Object { @($_.IPv4Address) | ForEach-Object { [string]$_.IPAddress } } | Where-Object { $_ } | Select-Object -Unique)
    } catch { return @() }
}

# --- Steps -------------------------------------------------------------------------------

function Invoke-Inspect {
    $build = [pscustomobject]@{ Name = $BuildName; Number = $BuildNumber; IsRelease = [bool]$BuildIsRelease }
    Write-Status 'Checking this computer...'
    $facts = Get-InstalledFacts
    $decision = Get-InstallDecision -Facts $facts -Build $build
    Write-Log ('Installer ' + $BuildName + '. Inspect decision: ' + $decision.Action + '. ' + (Get-Lap))
    if ($decision.Action -eq 'Refuse') { Complete-Step 'Refused' @($decision.Message) 1 }

    $inspect = Invoke-CertificateTool $Node $CertificateTool @('inspect', '--data', $Data)
    Write-Log ('Certificate tool started and inspected the installed certificate: ' + (@($inspect.Lines) -join ' | ') + ' ' + (Get-Lap))
    if ($inspect.ExitCode -ne 0 -or @($inspect.Lines).Count -lt 2) {
        Complete-Step 'Failed' @('The installer could not check the certificate. See the install log in C:\ProgramData\Visilant\logs.') 2
    }
    $certificate = $inspect.Lines[0]
    $state = ($certificate -split "`t")[0]
    $page = Get-CertificatePage -State $state -Build $build
    $choice = Get-CertificateChoice -State $state -Build $build -CertFile ([bool]$CertFileGiven) -Keep ([bool]$KeepCertificate) -NoCertificate ([bool]$NoCertificate) -Interactive (-not $Silent)
    Write-Log ('Certificate page: ' + $page.Mode + '. Choice: ' + $choice.Action + '.')
    if ($choice.Action -eq 'Refuse') { Complete-Step 'Refused' @($choice.Message) 1 }
    $skip = ''
    if ($page.AllowSkip) { $skip = ' skip' }
    Complete-Step $decision.Action @(('certificate ' + $certificate), $inspect.Lines[1], ('page ' + $page.Mode + $skip), ('choice ' + $choice.Action)) 0
}

function Invoke-Stage {
    Write-Status 'Installing the certificate...'
    # The data folder is protected before the key is written in it, even when it already exists:
    # anything may have created it unprotected. Configure protects it again after the copy.
    Protect-Folder $Data
    $result = Invoke-CertificateTool $Node $CertificateTool @('stage', $CertificateFile, '--sha256', $CertificateSha256, '--data', $Data)
    $line = ''
    if (@($result.Lines).Count -gt 0) { $line = $result.Lines[0] }
    # The file name only, never its folder or contents.
    Write-Log ('Stage of ' + [IO.Path]::GetFileName($CertificateFile) + ': ' + ($line -replace ' [0-9a-f]{64}', '') + ' ' + (Get-Lap))
    if ($result.ExitCode -eq 0) { Complete-Step 'Done' @($line) 0 }
    # Prepare stopped the gateway in its own run: start it again, as Prepare does on a refusal.
    Write-Status 'Starting the gateway again...'
    try { $null = Start-Gateway 0 } catch { }
    if ($result.ExitCode -eq 1) { Complete-Step 'Refused' @($line) 1 }
    Complete-Step 'Failed' @('ERROR tool') 2
}

function Invoke-Prepare {
    $build = [pscustomobject]@{ Name = $BuildName; Number = $BuildNumber; IsRelease = [bool]$BuildIsRelease }
    Write-Status 'Checking the installed gateway...'
    $facts = Get-InstalledFacts
    $decision = Get-InstallDecision -Facts $facts -Build $build
    Write-Log ('Installer ' + $BuildName + '. Decision: ' + $decision.Action + '. ' + (@($decision.Repairs) -join ' ') + ' ' + (Get-Lap))
    if ($decision.Action -eq 'Refuse') { Complete-Step 'Refused' @($decision.Message) 1 }

    $taskExisted = [bool](Get-OurTask)
    if ($taskExisted) { Write-Status 'Stopping the gateway...' }
    $stuck = @(Stop-Gateway)
    Write-Status 'Checking that the gateway ports are free...'
    $refusal = Get-StopRefusal -StillRunning $stuck -Listeners @(Get-PortListeners) -OurNode $InstalledNode
    Write-Log ('Port check done. ' + (Get-Lap))
    if ($refusal) {
        if ($taskExisted) { Write-Status 'Starting the gateway again...'; $null = Start-Gateway 0 }
        Complete-Step 'Refused' @($refusal) 1
    }
    Complete-Step $decision.Action @($decision.Repairs) 0
}

function Remove-StaleFiles {
    $manifest = Get-Content -LiteralPath (Join-Path $Target 'manifest.json') -Raw | ConvertFrom-Json
    $installed = [string[]]@((Get-InstalledSizes).Keys)
    $stale = @(Get-StaleFiles -ManifestPaths @($manifest.files | ForEach-Object { $_.path }) -InstalledPaths $installed)
    foreach ($path in $stale) { Remove-Item -LiteralPath (Join-Path $Target $path) -Force }
    Write-Log ('Removed ' + $stale.Count + ' stale files from the previous release. ' + (Get-Lap))
}

function Register-GatewayTask {
    $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -ExecutionPolicy Bypass -File "' + (Join-Path $Target 'run.ps1') + '"') -WorkingDirectory $Target
    $trigger = New-ScheduledTaskTrigger -AtStartup
    $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    # -Force replaces an existing task of ours; Prepare refused a task that is not ours.
    Register-ScheduledTask -TaskName $GatewayTaskName -Action $action -Trigger $trigger -Settings $settings -User 'SYSTEM' -RunLevel Highest -Force -Description 'Run the local InSight-Gateway and resume queued image delivery.' | Out-Null
}

function Invoke-Configure {
    $failed = $null
    try {
        Write-Status 'Removing files of the previous release...'
        Remove-StaleFiles
        Write-Status 'Protecting the data folder...'
        Protect-Folder $Data
        Protect-Folder $LogRoot
        if ($SetupLog) {
            # Only a log: a copy that fails must not fail the installation.
            try { Write-Log ('Copied the installer log to ' + (Save-SetupLog -SetupLog $SetupLog -LogFolder $LogRoot) + '.') }
            catch { Write-Log ('The installer log could not be copied to the logs folder: ' + $_.Exception.Message) }
        }
        if ($CommitCertificate) {
            Write-Status 'Installing the certificate...'
            $commit = Invoke-CertificateTool $InstalledNode $InstalledTool @('commit', '--data', $Data)
            $script:Commit = (@($commit.Lines) -join ' ')
            Write-Log ('Certificate commit: ' + $script:Commit + ' ' + (Get-Lap))
            if ($commit.ExitCode -ne 0) { throw 'The certificate could not be saved in the data folder. Check free space and permissions, then run the installer again.' }
        }
        Write-Status 'Registering the startup task, firewall rules and shortcut...'
        Register-GatewayTask
        # A staged certificate (no config.json yet) gets its HTTPS rule from Activate
        # (firewall-sync.ps1); until then the HTTP rule follows config.json like any start.
        $rules = Sync-GatewayFirewallRules -DataFolder $Data -Program $InstalledNode -HttpRuleName $GatewayTaskName -HttpsRuleName $HttpsRuleName
        Write-Log ('HTTP firewall rule: ' + $rules.Http + '. HTTPS firewall rule: ' + $rules.Https + '.')
        # ANSI, as Windows reads .url files. Replaces an older shortcut that had no icon.
        [IO.File]::WriteAllLines($Shortcut, [string[]](Get-SetupShortcutText -Url $SetupUrl -IconFile (Join-Path $Target 'visilant.ico')), [Text.Encoding]::Default)
        Write-Log ('Data folder, task, firewall rules and shortcut done. ' + (Get-Lap))
    } catch {
        $failed = $_.Exception.Message
    }
    # Start even after a failure, so the site is not left without a gateway.
    $running = $false
    Write-Status 'Starting the gateway. This can take up to a minute...'
    try { $running = Start-Gateway 60 } catch { if (-not $failed) { $failed = $_.Exception.Message } }
    $state = 'The gateway is not running.'
    if ($running) { $state = 'The gateway is running.' }
    Write-Log ('Waited for the gateway to start. ' + (Get-Lap))
    if ($failed) {
        Complete-Step 'Failed' @(('Setup did not complete: ' + $failed), $state, ('Install log: ' + $LogFile), 'Run the installer again to retry. Saved settings, accounts and images were not changed.') 2
    }
    if (-not $running) {
        Complete-Step 'Failed' @('The gateway was installed but did not answer within 60 seconds.', ('Check ' + (Join-Path $LogRoot 'launcher.log') + ' and the install log: ' + $LogFile), 'Saved settings, accounts and images were not changed.') 2
    }
    # The launcher checks a committed certificate is served, or puts the previous one back, and
    # records which in tls\install.json.
    $certificate = 'none'
    if ($script:Commit -eq 'staged') { $certificate = 'staged' }
    if ($script:Commit -eq 'committed') {
        Write-Status 'Checking the secure connection. This can take up to 3 minutes...'
        $certificate = 'unknown'
        for ($i = 0; $i -lt $CertificateWaitSeconds; $i++) {
            $record = Get-CertificateRecord
            if ($record -and $record.State -eq 'done') { $certificate = 'done'; break }
            if ($record -and $record.State -eq 'rolled_back') { $certificate = ('rolled_back ' + $record.ErrorCode + ' ' + $record.Reason).Trim(); break }
            Start-Sleep -Seconds 1
        }
        Write-Log ('Certificate after the gateway started: ' + $certificate + ' ' + (Get-Lap))
    }
    # What the finish page shows: the HTTPS port phones use (from config.json as it is now, after
    # any rollback), and this computer's LAN addresses.
    $httpsNow = 0
    try { $httpsNow = Get-GatewayHttpsPort -DataFolder $Data } catch { }
    if ($httpsNow -eq 0 -and $certificate -eq 'staged') { $httpsNow = 8443 }
    $lines = @($state, ('certificate ' + $certificate), ('https ' + $httpsNow))
    foreach ($address in (Get-LanAddresses)) { $lines += ('address ' + $address) }
    Complete-Step 'Done' $lines 0
}

function Invoke-Resume {
    Write-Status 'Starting the gateway again...'
    $running = Start-Gateway 30
    if ($running) {
        Complete-Step 'Done' @('The installation was cancelled. The gateway was started again, but its files may be a mix of two releases: run the installer again to finish.') 0
    }
    Complete-Step 'Failed' @('The installation was cancelled and the gateway is not running. Run the installer again to finish; saved settings, accounts and images are kept.', ('Install log: ' + $LogFile)) 2
}

# The uninstall cannot be refused at this point (Windows already confirmed it), so it
# never restarts the gateway: the task is removed, and nothing runs it again.
function Invoke-Uninstall {
    $kept = @()
    Write-Status 'Stopping the gateway...'
    $stuck = @(Stop-Gateway)
    if ($stuck.Count -gt 0) {
        $kept += ('A gateway process (' + ($stuck -join ', ') + ') did not stop. Restart the computer to finish removing the program files.')
    }
    $task = Get-GatewayTask
    if ($task) {
        if (Test-OurTask $task) {
            $task | Unregister-ScheduledTask -Confirm:$false
        } else { $kept += ("The task '" + $GatewayTaskName + "' is not the gateway's and was left in place.") }
    }
    foreach ($rule in (Get-GatewayFirewallRules)) {
        if ([string]($rule | Get-NetFirewallApplicationFilter).Program -ieq $InstalledNode) { $rule | Remove-NetFirewallRule }
        else { $kept += ("The firewall rule '" + $rule.DisplayName + "' is not the gateway's and was left in place.") }
    }
    if (Test-Path -LiteralPath $Shortcut) {
        if (Test-OurSetupShortcut -Text (Get-Content -LiteralPath $Shortcut -Raw)) { Remove-Item -LiteralPath $Shortcut -Force }
        else { $kept += 'The Gateway Setup shortcut points elsewhere and was left in place.' }
    }
    $code = 0
    if ($kept.Count -gt 0) { $code = 1 }
    Complete-Step 'Done' (@('Gateway data was kept in ' + $Data + '.') + $kept) $code
}

$script:DataLinked = [bool](Find-Link $Data)
$script:Commit = ''

try {
    switch ($Step) {
        'Inspect' { Invoke-Inspect }
        'Prepare' { Invoke-Prepare }
        'Stage' { Invoke-Stage }
        'Configure' { Invoke-Configure }
        'Resume' { Invoke-Resume }
        'Uninstall' { Invoke-Uninstall }
    }
} catch {
    # A step that fails before deciding: say what failed. Prepare may have stopped the gateway.
    $message = $_.Exception.Message
    # Stage runs after Prepare stopped the gateway in its own run.
    if (($script:StoppedGateway -or $Step -eq 'Stage') -and $Step -ne 'Uninstall') { try { $null = Start-Gateway 0 } catch { } }
    Complete-Step 'Failed' @(('The ' + $Step + ' step failed: ' + $message), ('Install log: ' + $LogFile), 'Saved settings, accounts and images were not changed.') 2
}
