# What "Collect support files" puts in its zip, and the copy of the installer's own log into the
# logs folder. Dot-sourced by collect-support.ps1 and install-steps.ps1; tested with Pester.
#
# The zip holds the logs folder (log and text files only), the newest installer log
# ("Setup Log *.txt") of each temporary folder given, tls\install.json, the support report from
# Gateway Setup when it answers, and summary.txt: the installed release, the startup task, the
# gateway processes, the free space on the data drive, and anything that could not be read.
# With -From and -To it also holds telemetry/telemetry-<from>-to-<to>.ndjson: every phone and
# gateway telemetry event of that window, in full (ADR-0006), exported from the database by the
# gateway's own support-telemetry command.
# It never holds config.json, a key or certificate file, the database file itself or an image:
# only files chosen by name are copied, and from the logs folder only *.log and *.txt.

$SupportUrl = 'http://127.0.0.1:8081/api/support'

function Test-SupportFileAllowed([string]$Name) {
    $leaf = [IO.Path]::GetFileName($Name)
    if ($leaf -ieq 'config.json') { return $false }
    $extension = [IO.Path]::GetExtension($leaf).ToLowerInvariant()
    return $extension -in @('.log', '.txt')
}

# Desktop\Visilant-support-<yyyyMMdd-HHmm>.zip, or -2, -3... when that name is taken.
function Get-SupportZipPath([string]$Desktop, [datetime]$Now) {
    $base = 'Visilant-support-' + $Now.ToString('yyyyMMdd-HHmm', [Globalization.CultureInfo]::InvariantCulture)
    $path = Join-Path $Desktop ($base + '.zip')
    for ($i = 2; Test-Path -LiteralPath $path; $i++) { $path = Join-Path $Desktop ($base + '-' + $i + '.zip') }
    return $path
}

# The name of the installer log's copy in the logs folder.
# True when an Inno Setup log was written by the gateway's installer: its header names the
# installer that ran ("Original Setup EXE: ...InSight-Gateway-Setup-....exe").
function Test-GatewaySetupLog([string]$Path) {
    try {
        $head = Get-Content -LiteralPath $Path -TotalCount 30 -ErrorAction Stop
        return [bool]($head | Where-Object { $_ -match 'Original Setup EXE:.*InSight-Gateway' } | Select-Object -First 1)
    } catch { return $false }
}

function Get-SetupLogCopyName([datetime]$Now) {
    return 'install-setup-' + $Now.ToString('yyyyMMdd-HHmmss', [Globalization.CultureInfo]::InvariantCulture) + '.txt'
}

# Copies a file that another process may still be writing (the gateway's logs, the installer's
# own log): Copy-Item would refuse it.
function Copy-SharedFile([string]$Source, [string]$Destination) {
    New-Item -ItemType Directory -Path (Split-Path -Parent $Destination) -Force | Out-Null
    $in = [IO.File]::Open($Source, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete)
    try {
        $out = [IO.File]::Open($Destination, [IO.FileMode]::Create, [IO.FileAccess]::Write, [IO.FileShare]::None)
        try { $in.CopyTo($out) } finally { $out.Dispose() }
    } finally { $in.Dispose() }
}

# The window the person picked, as the export command takes it: UTC with milliseconds.
function ConvertTo-UtcStamp([datetime]$Local) {
    return $Local.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ', [Globalization.CultureInfo]::InvariantCulture)
}

# Why a picked window cannot be used as it is: 'order' (From is not before To), 'long' (over
# 7 days, so the file may be large: ask first), or $null.
function Get-SupportWindowProblem([datetime]$From, [datetime]$To) {
    if ($From -ge $To) { return 'order' }
    if (($To - $From).TotalDays -gt 7) { return 'long' }
    return $null
}

# Runs a program with a time limit. Returns @{ Code; Out; Err }; Code is $null on a timeout.
function Invoke-WithTimeout([string]$FilePath, [string[]]$Arguments, [int]$TimeoutSec) {
    $info = New-Object Diagnostics.ProcessStartInfo
    $info.FileName = $FilePath
    # Windows PowerShell 5.1 has no ArgumentList: quote each argument.
    $info.Arguments = ($Arguments | ForEach-Object { '"' + $_.TrimEnd('\') + '"' }) -join ' '
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $process = [Diagnostics.Process]::Start($info)
    $out = $process.StandardOutput.ReadToEndAsync()
    $err = $process.StandardError.ReadToEndAsync()
    if (-not $process.WaitForExit($TimeoutSec * 1000)) {
        try { $process.Kill() } catch { }
        return @{ Code = $null; Out = ''; Err = '' }
    }
    $process.WaitForExit()
    return @{ Code = $process.ExitCode; Out = $out.Result; Err = $err.Result }
}

# Runs one part of the collection. A part that fails is noted in the summary; the rest goes on.
function Invoke-SupportPart([Collections.Generic.List[string]]$Summary, [string]$Label, [scriptblock]$Part) {
    try { foreach ($line in @(& $Part)) { $Summary.Add($Label + ': ' + $line) } }
    catch { $Summary.Add($Label + ': could not be read (' + (Get-OneLine $_.Exception.Message) + ')') }
}

function Get-OneLine([string]$Text) {
    return ($Text -replace '\s*[\r\n]+\s*', ' ').Trim()
}

function Format-Bytes([double]$Bytes) {
    return ($Bytes / 1GB).ToString('0.0', [Globalization.CultureInfo]::InvariantCulture) + ' GB'
}

# Zips a folder with / in the entry names. ZipFile.CreateFromDirectory in Windows PowerShell 5.1
# writes \, which macOS and Linux unpack as files named "logs\gateway.log".
function New-ZipFromFolder([string]$Folder, [string]$Zip) {
    Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
    $root = (Get-Item -LiteralPath $Folder).FullName.TrimEnd('\', '/')
    $archive = [IO.Compression.ZipFile]::Open($Zip, [IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach ($file in @(Get-ChildItem -LiteralPath $root -Recurse -File -Force)) {
            $name = $file.FullName.Substring($root.Length + 1).Replace('\', '/')
            [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $file.FullName, $name, [IO.Compression.CompressionLevel]::Optimal)
        }
    } finally { $archive.Dispose() }
}

# Builds the zip and returns its path. Works with the gateway stopped and with Gateway Setup not
# answering. -TempFolders are searched for the newest "Setup Log *.txt" each.
function New-SupportBundle {
    param(
        [Parameter(Mandatory = $true)][string]$Data,
        [Parameter(Mandatory = $true)][string]$ProgramFolder,
        [Parameter(Mandatory = $true)][string]$Desktop,
        [string[]]$TempFolders = @(),
        [string]$SupportUrl = $script:SupportUrl,
        [string]$TaskName = 'Visilant InSight-Gateway',
        [datetime]$Now = (Get-Date),
        # The telemetry window, local time. Without both there is no telemetry part.
        [Nullable[datetime]]$From = $null,
        [Nullable[datetime]]$To = $null,
        [string]$Node = '',
        [string]$ExportScript = '',
        [int]$TelemetryTimeoutSec = 60
    )
    if (-not $Node) { $Node = Join-Path $ProgramFolder 'runtime\node.exe' }
    if (-not $ExportScript) { $ExportScript = Join-Path $ProgramFolder 'application\build\src\cli\support-telemetry.js' }
    $zip = Get-SupportZipPath -Desktop $Desktop -Now $Now
    $work = Join-Path ([IO.Path]::GetTempPath()) ([IO.Path]::GetFileNameWithoutExtension($zip) + '-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $work | Out-Null
    $summary = New-Object 'Collections.Generic.List[string]'
    $summary.Add('Visilant InSight-Gateway support files')
    $summary.Add('Collected: ' + $Now.ToString('yyyy-MM-dd HH:mm:ss', [Globalization.CultureInfo]::InvariantCulture) + ' local time (UTC' + $Now.ToString('zzz') + ') on ' + [Environment]::MachineName)
    try {
        Invoke-SupportPart $summary 'Logs folder' {
            $logs = Join-Path $Data 'logs'
            if (-not (Test-Path -LiteralPath $logs)) { return 'missing (' + $logs + ')' }
            $root = (Get-Item -LiteralPath $logs).FullName.TrimEnd('\', '/')
            $copied = 0; $skipped = @()
            foreach ($file in @(Get-ChildItem -LiteralPath $logs -Recurse -File -Force)) {
                $relative = $file.FullName.Substring($root.Length + 1)
                if (-not (Test-SupportFileAllowed $file.Name)) { $skipped += $relative; continue }
                try { Copy-SharedFile -Source $file.FullName -Destination (Join-Path (Join-Path $work 'logs') $relative); $copied++ }
                catch { $skipped += ($relative + ' (' + $_.Exception.Message + ')') }
            }
            $line = [string]$copied + ' files copied'
            if ($skipped.Count -gt 0) { $line += '; not copied: ' + ($skipped -join ', ') }
            return $line
        }
        Invoke-SupportPart $summary 'Installer logs' {
            $found = @()
            $index = 0
            # %TEMP% and GetTempPath() name one folder, with and without a trailing \.
            $folders = @($TempFolders | Where-Object { $_ } | ForEach-Object { $_.TrimEnd('\', '/') } | Sort-Object -Unique)
            foreach ($folder in $folders) {
                $index++
                if (-not (Test-Path -LiteralPath $folder)) { continue }
                # Every Inno Setup installer writes "Setup Log *.txt": take the newest of ours.
                $newest = Get-ChildItem -LiteralPath $folder -Filter 'Setup Log*.txt' -File -Force -ErrorAction SilentlyContinue |
                    Sort-Object LastWriteTime -Descending | Where-Object { Test-GatewaySetupLog $_.FullName } | Select-Object -First 1
                if (-not $newest) { continue }
                Copy-SharedFile -Source $newest.FullName -Destination (Join-Path (Join-Path $work 'setup-logs') ([string]$index + '-' + $newest.Name))
                $found += ($newest.FullName)
            }
            if ($found.Count -eq 0) { return 'none found in ' + ($TempFolders -join ', ') }
            return $found
        }
        Invoke-SupportPart $summary 'Certificate record' {
            $record = Join-Path $Data 'tls\install.json'
            if (-not (Test-Path -LiteralPath $record)) { return 'none (tls\install.json does not exist)' }
            Copy-SharedFile -Source $record -Destination (Join-Path $work 'tls-install.json')
            return 'tls-install.json'
        }
        Invoke-SupportPart $summary 'Installed release' {
            $lines = @()
            $key = 'HKLM:\SOFTWARE\Visilant\InSight-Gateway'
            if (Test-Path -LiteralPath $key) {
                $values = Get-ItemProperty -LiteralPath $key
                $lines += (@('Release', 'ReleaseNumber', 'Commit') | ForEach-Object { if ($values.PSObject.Properties[$_]) { $_ + ' ' + $values.$_ } }) -join ', '
            } else { $lines += 'no release recorded in the registry' }
            $manifest = Join-Path $ProgramFolder 'manifest.json'
            if (Test-Path -LiteralPath $manifest) {
                $build = Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json
                if ($build.PSObject.Properties['build_id']) { $lines += 'build ' + $build.build_id }
                if ($build.PSObject.Properties['built_at']) { $lines += 'built at ' + $build.built_at }
            } else { $lines += 'no program files (' + $manifest + ' is missing)' }
            return $lines
        }
        Invoke-SupportPart $summary 'Startup task' {
            $tasks = @(Get-ScheduledTask | Where-Object { $_.TaskName -eq $TaskName -and $_.TaskPath -eq '\' })
            if ($tasks.Count -eq 0) { return 'missing (' + $TaskName + ')' }
            $info = $tasks[0] | Get-ScheduledTaskInfo
            return ('exists, state ' + $tasks[0].State + ', enabled ' + ([string]$tasks[0].State -ne 'Disabled') +
                ', last run ' + $info.LastRunTime + ', last result 0x' + ([uint32]$info.LastTaskResult).ToString('X'))
        }
        Invoke-SupportPart $summary 'Gateway processes' {
            $prefix = (Join-Path $ProgramFolder 'runtime') + [IO.Path]::DirectorySeparatorChar
            $running = @(Get-Process -Name node -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) })
            return ([string]$running.Count + ' running (launcher and gateway: 2 when all is well)')
        }
        Invoke-SupportPart $summary 'Disk' {
            $existing = $Data
            while ($existing -and -not (Test-Path -LiteralPath $existing)) { $existing = Split-Path -Parent $existing }
            if (-not $existing) { $existing = $Data }
            $drive = New-Object IO.DriveInfo ([IO.Path]::GetPathRoot([IO.Path]::GetFullPath($existing)))
            return ('Free space on ' + $drive.Name + ': ' + (Format-Bytes $drive.AvailableFreeSpace) + ' of ' + (Format-Bytes $drive.TotalSize))
        }
        if ($From -and $To) {
            Invoke-SupportPart $summary 'Telemetry' {
                $culture = [Globalization.CultureInfo]::InvariantCulture
                $window = $From.ToString('yyyy-MM-dd HH:mm', $culture) + ' to ' + $To.ToString('yyyy-MM-dd HH:mm', $culture) +
                    ' local time (' + (ConvertTo-UtcStamp $From) + ' to ' + (ConvertTo-UtcStamp $To) + ')'
                if (-not (Test-Path -LiteralPath $Node)) { return 'not collected for ' + $window + ': ' + $Node + ' is missing' }
                $folder = Join-Path $work 'telemetry'
                New-Item -ItemType Directory -Path $folder -Force | Out-Null
                $file = Join-Path $folder ('telemetry-' + $From.ToString('yyyyMMdd-HHmm', $culture) + '-to-' + $To.ToString('yyyyMMdd-HHmm', $culture) + '.ndjson')
                $run = Invoke-WithTimeout $Node @($ExportScript, '--database', (Join-Path $Data 'gateway.db'), '--from', (ConvertTo-UtcStamp $From),
                    '--to', (ConvertTo-UtcStamp $To), '--out', $file) $TelemetryTimeoutSec
                if ($null -eq $run.Code) {
                    Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
                    return 'not collected for ' + $window + ': the export took longer than ' + $TelemetryTimeoutSec + ' s and was stopped'
                }
                if ($run.Code -ne 0) {
                    Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
                    return 'not collected for ' + $window + ' (exit code ' + $run.Code + '): ' + (Get-OneLine $run.Err)
                }
                # Read as text: PowerShell 7's ConvertFrom-Json turns the time into a local date.
                $events = if ($run.Out -match '"events":(\d+)') { $Matches[1] } else { '?' }
                $line = $events + ' events for ' + $window + ' in telemetry/' + [IO.Path]::GetFileName($file)
                if ($run.Out -match '"cut_before":"([^"]+)"') { $line += '; over 100 MB, so only the newest, from ' + $Matches[1] + ' UTC' }
                return $line
            }
        }
        $reportFile = Join-Path $work 'support-report.json'
        try {
            $response = Invoke-WebRequest -Uri $SupportUrl -UseBasicParsing -TimeoutSec 15
            [IO.File]::WriteAllText($reportFile, [string]$response.Content, (New-Object Text.UTF8Encoding $false))
            $summary.Add('Support report: support-report.json, from Gateway Setup')
        } catch {
            $summary.Add('Support report: not collected. Gateway Setup (127.0.0.1:8081) did not answer (' + (Get-OneLine $_.Exception.Message) +
                '). The gateway launcher is not running or not responding; the logs folder says why.')
        }
        [IO.File]::WriteAllLines((Join-Path $work 'summary.txt'), [string[]]$summary, (New-Object Text.UTF8Encoding $false))
        # A full disk stops the zip part-way: leave no broken zip on the Desktop to be emailed.
        try { New-ZipFromFolder -Folder $work -Zip $zip }
        catch { Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue; throw }
    } finally {
        Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
    }
    return $zip
}

# Copies the installer's own log (in %TEMP%, removed by cleanup tools) into the logs folder,
# keeping the newest $Keep copies: one can be several MB. Returns the copy's path.
function Save-SetupLog([string]$SetupLog, [string]$LogFolder, [datetime]$Now = (Get-Date), [int]$Keep = 5) {
    $copy = Join-Path $LogFolder (Get-SetupLogCopyName $Now)
    Copy-SharedFile -Source $SetupLog -Destination $copy
    Get-ChildItem -LiteralPath $LogFolder -Filter 'install-setup-*.txt' -File | Sort-Object Name -Descending |
        Select-Object -Skip $Keep | Remove-Item -Force -ErrorAction SilentlyContinue
    return $copy
}
