# What the installer does with the computer it finds. Pure functions over facts that
# install-steps.ps1 gathers on Windows, so every decision is tested without Windows.
# Dot-sourced after release.ps1. Runs on Windows PowerShell 5.1.

$GatewayTaskName = 'Visilant InSight-Gateway'

# The startup task is ours when its only action runs our run.ps1 with Windows PowerShell,
# exactly as install-steps.ps1 registers it.
function Test-OurTaskAction {
    param([string]$Execute, [string]$Arguments, [Parameter(Mandatory = $true)][string]$ProgramFolder)
    # Windows separators spelled out, so the tests give the same answer on Linux PowerShell.
    $expected = '-NoProfile -ExecutionPolicy Bypass -File "' + $ProgramFolder.TrimEnd('\') + '\run.ps1"'
    $program = ([string]$Execute -split '[\\/]')[-1]
    return ($program -ieq 'powershell.exe') -and ($Arguments -ceq $expected)
}

# The Gateway Setup desktop shortcut: an Internet shortcut (.url) to the setup page, with the
# Visilant icon from the program folder. Written as text because the shell's own .url object
# cannot set an icon.
function Get-SetupShortcutText {
    param([Parameter(Mandatory = $true)][string]$Url, [Parameter(Mandatory = $true)][string]$IconFile)
    return @('[InternetShortcut]', ('URL=' + $Url.TrimEnd('/') + '/'), ('IconFile=' + $IconFile), 'IconIndex=0')
}

# A Gateway Setup shortcut is ours when it opens the setup page and nothing else, with or
# without an icon (shortcuts from before the icon have none).
function Test-OurSetupShortcut {
    param([string]$Text)
    return [string]$Text -match '(?m)^URL=http://127\.0\.0\.1:8081/?\s*$'
}

# Facts (see tests/install-decisions.Tests.ps1, New-Facts, for the shape):
#   Links               links found on the program folder, the data folder or their parents
#   Task                $null, or { IsOurs, Enabled, Action }
#   FirewallRules       rules with our names: { Name, Program, IsOurs }
#   HttpsOn             config.json has an "https" block (phones then use the HTTPS rule only)
#   ProgramFolderExists, ShortcutExists, DataHasContent (anything besides logs\)
#   ProgramFilesDamaged count of files in the installed manifest that are missing or changed
#                       (Get-DamagedFileCount)
#   Record              $null, or the release record { Name, Number }
#
# Returns { Action = Refuse | Update | Reinstall | Fresh; Message; Repairs }.
# The checks run in order and the first match decides. A refusal changes nothing.
function Get-InstallDecision {
    param([Parameter(Mandatory = $true)]$Facts, [Parameter(Mandatory = $true)]$Build)
    $nothingChanged = ' Nothing was changed.'

    foreach ($link in @($Facts.Links)) {
        return New-InstallDecision 'Refuse' ($link.Path + ' is a link to ' + $link.Target + '. The installer will not write through it. Replace it with a normal folder, then run the installer again.' + $nothingChanged)
    }
    if ($Facts.Task -and -not $Facts.Task.IsOurs) {
        return New-InstallDecision 'Refuse' ("The task '" + $GatewayTaskName + "' runs " + $Facts.Task.Action + ', not the gateway. Delete it in Task Scheduler if it is not needed, then run the installer again.' + $nothingChanged)
    }
    foreach ($rule in @($Facts.FirewallRules)) {
        if (-not $rule.IsOurs) {
            return New-InstallDecision 'Refuse' ("The firewall rule '" + $rule.Name + "' allows " + $rule.Program + ', not the gateway. Delete it in Windows Defender Firewall if it is not needed, then run the installer again.' + $nothingChanged)
        }
    }
    $recordName = $null; $recordNumber = $null
    if ($Facts.Record) { $recordName = $Facts.Record.Name; $recordNumber = [int]$Facts.Record.Number }
    $refusal = Test-ReleaseAllowed -InstalledName $recordName -InstalledNumber $recordNumber -Build $Build
    if ($refusal) { return New-InstallDecision 'Refuse' $refusal }

    if ($Facts.ProgramFolderExists -or $Facts.Task -or $Facts.Record) {
        $repairs = @()
        if (-not $Facts.ProgramFolderExists) { $repairs += 'The program folder was missing.' }
        if ($Facts.ProgramFilesDamaged -eq 1) { $repairs += '1 program file was missing or changed.' }
        elseif ($Facts.ProgramFilesDamaged -gt 1) { $repairs += ([string]$Facts.ProgramFilesDamaged + ' program files were missing or changed.') }
        if (-not $Facts.Task) { $repairs += 'The startup task was missing.' }
        elseif (-not $Facts.Task.Enabled) { $repairs += 'The startup task was disabled. An earlier update may have been interrupted.' }
        # Phones use the HTTPS rule while HTTPS is on, the HTTP rule otherwise (firewall.ps1).
        $phoneRule = $GatewayTaskName
        if ($Facts.HttpsOn) { $phoneRule = $GatewayTaskName + ' HTTPS' }
        if (-not (@($Facts.FirewallRules) | Where-Object { $_.Name -eq $phoneRule })) { $repairs += 'The firewall rule for phones was missing.' }
        if (-not $Facts.ShortcutExists) { $repairs += 'The Gateway Setup desktop shortcut was missing.' }
        return New-InstallDecision 'Update' $null $repairs
    }
    if ($Facts.DataHasContent) { return New-InstallDecision 'Reinstall' }
    return New-InstallDecision 'Fresh'
}

function New-InstallDecision([string]$Action, [string]$Message = $null, [string[]]$Repairs = @()) {
    return [pscustomobject]@{ Action = $Action; Message = $Message; Repairs = @($Repairs) }
}

# How many program files the installed manifest lists under application\ and runtime\ are
# missing or have another size. Sizes, not hashes: hashing thousands of files takes minutes
# on Windows, and the update copies every file again anyway, so this count only tells the
# person what was repaired. A file changed without changing its size is repaired, not counted.
#   ManifestEntries  the installed manifest's files: { path, size, sha256 }. A manifest from
#                    before sizes were recorded has no size: only the file's presence is checked.
#   InstalledSizes   path relative to the program folder -> size in bytes, for every file found
function Get-DamagedFileCount {
    param(
        [AllowEmptyCollection()][object[]]$ManifestEntries,
        [Parameter(Mandatory = $true)][hashtable]$InstalledSizes
    )
    $found = @{}
    foreach ($key in $InstalledSizes.Keys) { $found[([string]$key).ToLowerInvariant()] = [long]$InstalledSizes[$key] }
    $damaged = 0
    foreach ($entry in @($ManifestEntries)) {
        if ($entry.path -notmatch '^(application|runtime)\\') { continue }
        $path = ([string]$entry.path).ToLowerInvariant()
        if (-not $found.ContainsKey($path)) { $damaged++; continue }
        if ($entry.PSObject.Properties['size'] -and ([long]$entry.size -ne $found[$path])) { $damaged++ }
    }
    return $damaged
}

# After our gateway was stopped: $null when the copy may start, otherwise the refusal.
#   StillRunning  ids of our runtime processes that did not stop
#   Listeners     { Port, ProcessId, Path } on the setup port 8081, the gateway port and the
#                 HTTPS port. Any listener refuses: ours did not stop, anyone else's is in the way.
function Get-StopRefusal {
    param(
        [AllowEmptyCollection()][int[]]$StillRunning,
        [AllowEmptyCollection()][object[]]$Listeners,
        [Parameter(Mandatory = $true)][string]$OurNode
    )
    $nothingChanged = ' Nothing was changed.'
    # Our node.exe still holding a port survived the stop or was restarted: copying now would
    # meet files in use, so it counts as a process that did not stop.
    $running = @($StillRunning) + @(@($Listeners) | Where-Object { $_.Path -and ($_.Path -ieq $OurNode) } | ForEach-Object { [int]$_.ProcessId })
    $running = @($running | Select-Object -Unique)
    if ($running.Count -gt 0) {
        return 'A gateway process (' + ($running -join ', ') + ') did not stop.' + $nothingChanged + ' Restart the computer, then run the installer again.'
    }
    foreach ($listener in @($Listeners)) {
        $program = 'an unidentified program'
        if ($listener.Path) { $program = $listener.Path }
        return 'Port ' + $listener.Port + ' is used by ' + $program + ' (process ' + $listener.ProcessId + '). Close that program, then run the installer again.' + $nothingChanged
    }
    return $null
}

# After an update copied the new files over the old ones: the installed files under
# application\ and runtime\ that the new manifest does not list. Nothing else in the
# program folder is ever listed (Inno's uninstaller and the scripts live beside them).
# Paths are relative to the program folder, with backslashes.
function Get-StaleFiles {
    param(
        [AllowEmptyCollection()][string[]]$ManifestPaths,
        [AllowEmptyCollection()][string[]]$InstalledPaths
    )
    $owned = '^(application|runtime)\\'
    $listed = @{}
    foreach ($path in @($ManifestPaths)) { $listed[$path.ToLowerInvariant()] = $true }
    if (-not (@($ManifestPaths) | Where-Object { $_ -match '^application\\' })) {
        throw 'The new manifest lists no application files. Stale files were not removed, so nothing is deleted by mistake.'
    }
    $stale = @()
    foreach ($path in @($InstalledPaths)) {
        if ($path -match $owned -and -not $listed.ContainsKey($path.ToLowerInvariant())) { $stale += $path }
    }
    return $stale
}

# --- The HTTPS certificate -------------------------------------------------------------

# The certificate the tool's inspect mode found: 'valid', 'none' or 'invalid'.
# Returns what the "Secure connection for phones" page shows:
#   Mode       KeepOrReplace (valid: keep is selected), Required (none), RequiredWithReason (invalid)
#   AllowSkip  a development build may continue without a certificate when none is valid
function Get-CertificatePage {
    param([Parameter(Mandatory = $true)][ValidateSet('valid', 'none', 'invalid')][string]$State, [Parameter(Mandatory = $true)]$Build)
    $mode = 'Required'
    if ($State -eq 'valid') { $mode = 'KeepOrReplace' }
    elseif ($State -eq 'invalid') { $mode = 'RequiredWithReason' }
    return [pscustomobject]@{ Mode = $mode; AllowSkip = (($State -ne 'valid') -and -not $Build.IsRelease) }
}

# What the installer does about the certificate, from the command-line switches.
#   State           the installed certificate: valid, none or invalid
#   CertFile        /CERTFILE was given; Keep: /KEEPCERTIFICATE; NoCertificate: /NOCERTIFICATE
#   Interactive     the pages decide (only switch mistakes are refused here)
# Returns { Action = Install | Keep | None | Page | Refuse; Message }.
function Get-CertificateChoice {
    param(
        [Parameter(Mandatory = $true)][ValidateSet('valid', 'none', 'invalid')][string]$State,
        [Parameter(Mandatory = $true)]$Build,
        [bool]$CertFile, [bool]$Keep, [bool]$NoCertificate, [bool]$Interactive
    )
    $nothingChanged = ' Nothing was changed.'
    $given = @($CertFile, $Keep, $NoCertificate | Where-Object { $_ }).Count
    if ($given -gt 1) { return New-CertificateChoice 'Refuse' ('Use only one of /CERTFILE, /KEEPCERTIFICATE and /NOCERTIFICATE.' + $nothingChanged) }
    if ($NoCertificate -and $Build.IsRelease) { return New-CertificateChoice 'Refuse' ('/NOCERTIFICATE works only with a development build.' + $nothingChanged) }
    if ($Interactive) { return New-CertificateChoice 'Page' }
    if ($CertFile) { return New-CertificateChoice 'Install' }
    if ($State -eq 'valid') { return New-CertificateChoice 'Keep' }
    if ($Keep) { return New-CertificateChoice 'Refuse' ('/KEEPCERTIFICATE needs a valid installed certificate, and this computer has none. Pass /CERTFILE with the certificate file Visilant sent.' + $nothingChanged) }
    if ($NoCertificate) { return New-CertificateChoice 'None' }
    $message = 'This computer has no valid gateway certificate. Pass /CERTFILE with the certificate file Visilant sent, and its password in the INSIGHT_GATEWAY_CERT_PASSWORD environment variable.'
    if (-not $Build.IsRelease) { $message += ' A development build may pass /NOCERTIFICATE instead.' }
    return New-CertificateChoice 'Refuse' ($message + $nothingChanged)
}

function New-CertificateChoice([string]$Action, [string]$Message = $null) {
    return [pscustomobject]@{ Action = $Action; Message = $Message }
}
