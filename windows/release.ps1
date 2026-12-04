# Release identity of a gateway build, and whether it may replace what a computer has.
# Dot-sourced by package.ps1 and by the installer's steps. Runs on Windows PowerShell 5.1.
#
# A release is a git tag gateway-v0-YYYY.MM.DD on the built commit, the release date; a later
# release the same day adds -2 to -9 (gateway-v0-2026.12.05-2). v0 is this repository's project.
# People see "v0-2026.12.05 (<commit>)". Number is YYYYMMDD and the same-day count (1 to 9), so
# a later release always has a larger number; Windows compares Version, YYYY.MM.DD.count.
# Any other build (no release tag, or uncommitted changes) is a development build, number 0.

function Get-GatewayRelease {
    param(
        [AllowEmptyCollection()][string[]]$Tags,
        [Parameter(Mandatory = $true)][string]$Commit,
        [Parameter(Mandatory = $true)][bool]$Dirty
    )
    if ($Commit -notmatch '^[0-9a-f]{40}$') { throw ('Expected a full 40-character commit id, got "' + $Commit + '".') }
    $short = $Commit.Substring(0, 7)
    $releaseTags = @()
    $parsed = $null
    foreach ($tag in @($Tags)) {
        # gateway-r<N> was the earlier scheme: refused, so an old habit is not silently a dev build.
        if (-not ($tag.StartsWith('gateway-v') -or $tag -match '^gateway-r[0-9]')) { continue }
        $date = [datetime]::MinValue
        $valid = $tag -match '^gateway-v0-([0-9]{4}\.[0-9]{2}\.[0-9]{2})(?:-([2-9]))?$' -and
            [datetime]::TryParseExact($Matches[1], 'yyyy.MM.dd', [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::None, [ref]$date)
        if (-not $valid) {
            throw ('Tag "' + $tag + '" is not a valid release tag. Use gateway-v0-YYYY.MM.DD, the release date, and add -2 to -9 for a later release the same day. Delete or fix the tag.')
        }
        $count = 1
        if ($Matches[2]) { $count = [int]$Matches[2] }
        $parsed = [pscustomobject]@{ Tag = $tag; Date = $date; Count = $count }
        $releaseTags += $tag
    }
    if ($releaseTags.Count -gt 1) {
        throw ('This commit has several release tags: ' + ($releaseTags -join ', ') + '. Keep one and delete the others.')
    }
    if ($releaseTags.Count -eq 1 -and -not $Dirty) {
        $name = $parsed.Tag.Substring('gateway-'.Length)
        $d = $parsed.Date
        return [pscustomobject]@{
            Name = $name; Number = ([int]$d.ToString('yyyyMMdd')) * 10 + $parsed.Count; IsRelease = $true
            Version = '' + $d.Year + '.' + $d.Month + '.' + $d.Day + '.' + $parsed.Count
            Commit = $short; BuildId = $name + ' (' + $short + ')'
        }
    }
    $name = 'dev-' + $short
    $buildId = $name
    if ($Dirty) { $name += '-modified'; $buildId += ' (modified)' }
    return [pscustomobject]@{ Name = $name; Number = 0; Version = '0.0.0.0'; IsRelease = $false; Commit = $short; BuildId = $buildId }
}

# Reads the release identity of the repository's HEAD.
function Get-GatewayReleaseFromGit {
    param([Parameter(Mandatory = $true)][string]$RepositoryPath)
    $commit = (& git -C $RepositoryPath rev-parse HEAD)
    if ($LASTEXITCODE -ne 0) { throw 'Could not read the commit. Build from a git clone of the repository.' }
    $tags = @(& git -C $RepositoryPath tag --points-at HEAD)
    if ($LASTEXITCODE -ne 0) { throw 'Could not read the tags of the commit.' }
    # Only changes under the gateway folder make a build "modified"; the repository also holds the app.
    $dirty = [bool](& git -C $RepositoryPath status --porcelain -- .)
    return Get-GatewayRelease -Tags $tags -Commit $commit.Trim() -Dirty $dirty
}

# Returns $null when $Build may be installed over what the computer records, otherwise the
# refusal shown to the person installing. Nothing recorded (a fresh computer or a ZIP
# install) or a development build recorded (number 0) allows any build.
function Test-ReleaseAllowed {
    param(
        [AllowNull()][string]$InstalledName,
        [AllowNull()][Nullable[int]]$InstalledNumber,
        [Parameter(Mandatory = $true)]$Build
    )
    if ($null -eq $InstalledNumber -or $InstalledNumber -le 0) { return $null }
    if (-not $Build.IsRelease) {
        return 'This computer has release ' + $InstalledName + '. A development build cannot replace a release. Nothing was changed.'
    }
    if ($InstalledNumber -gt $Build.Number) {
        return 'This computer has InSight-Gateway ' + $InstalledName + '. This installer is ' + $Build.Name + ', which is older. Use ' + $InstalledName + ' or newer. Nothing was changed.'
    }
    return $null
}
