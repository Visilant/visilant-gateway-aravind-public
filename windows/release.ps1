# Release identity of a gateway build, and whether it may replace what a computer has.
# Dot-sourced by package.ps1 and by the installer's steps. Runs on Windows PowerShell 5.1.
#
# A release is a git tag gateway-r<N> on the built commit, N a counter that only goes up.
# People see "r<N> (<commit>)"; Windows compares N.0.0, so N is at most 65535.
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
    foreach ($tag in @($Tags)) {
        if (-not $tag.StartsWith('gateway-r')) { continue }
        $valid = $tag -match '^gateway-r([1-9][0-9]{0,4})$'
        if (-not $valid -or [int]$Matches[1] -gt 65535) {
            throw ('Tag "' + $tag + '" is not a valid release tag. Use gateway-r<N>, N from 1 to 65535 without leading zeros. Delete or fix the tag.')
        }
        $releaseTags += $tag
    }
    if ($releaseTags.Count -gt 1) {
        throw ('This commit has several release tags: ' + ($releaseTags -join ', ') + '. Keep one and delete the others.')
    }
    if ($releaseTags.Count -eq 1 -and -not $Dirty) {
        $number = [int]$releaseTags[0].Substring('gateway-r'.Length)
        return [pscustomobject]@{
            Name = 'r' + $number; Number = $number; IsRelease = $true
            Commit = $short; BuildId = 'r' + $number + ' (' + $short + ')'
        }
    }
    $name = 'dev-' + $short
    $buildId = $name
    if ($Dirty) { $name += '-modified'; $buildId += ' (modified)' }
    return [pscustomobject]@{ Name = $name; Number = 0; IsRelease = $false; Commit = $short; BuildId = $buildId }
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
