BeforeAll {
    . (Join-Path $PSScriptRoot '..\release.ps1')
    $sha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
}

Describe 'Get-GatewayRelease' {
    It 'names a clean commit with one release tag after that tag' {
        $release = Get-GatewayRelease -Tags @('gateway-v0-2026.12.05') -Commit $sha -Dirty $false
        $release.Name | Should -Be 'v0-2026.12.05'
        $release.Number | Should -Be 202612051
        $release.Version | Should -Be '2026.12.5.1'
        $release.IsRelease | Should -BeTrue
        $release.Commit | Should -Be 'a1b2c3d'
        $release.BuildId | Should -Be 'v0-2026.12.05 (a1b2c3d)'
    }

    It 'numbers a later release on the same day after the first' {
        $release = Get-GatewayRelease -Tags @('gateway-v0-2026.12.05-2') -Commit $sha -Dirty $false
        $release.Name | Should -Be 'v0-2026.12.05-2'
        $release.Number | Should -Be 202612052
        $release.Version | Should -Be '2026.12.5.2'
    }

    It 'orders releases by date, then by the same-day suffix' {
        $numbers = @('gateway-v0-2026.12.05', 'gateway-v0-2026.12.05-2', 'gateway-v0-2026.12.05-9', 'gateway-v0-2026.12.06', 'gateway-v0-2027.01.01') |
            ForEach-Object { (Get-GatewayRelease -Tags @($_) -Commit $sha -Dirty $false).Number }
        $numbers | Should -Be ($numbers | Sort-Object)
        @($numbers | Sort-Object -Unique).Count | Should -Be 5
    }

    It 'ignores tags that are not gateway release tags' {
        $release = Get-GatewayRelease -Tags @('app-v1.2.0', 'gateway-v0-2026.12.05', 'something') -Commit $sha -Dirty $false
        $release.Name | Should -Be 'v0-2026.12.05'
    }

    It 'makes an untagged commit a development build with number 0' {
        $release = Get-GatewayRelease -Tags @() -Commit $sha -Dirty $false
        $release.Name | Should -Be 'dev-a1b2c3d'
        $release.Number | Should -Be 0
        $release.Version | Should -Be '0.0.0.0'
        $release.IsRelease | Should -BeFalse
        $release.BuildId | Should -Be 'dev-a1b2c3d'
    }

    It 'makes a tagged commit with uncommitted changes a development build' {
        $release = Get-GatewayRelease -Tags @('gateway-v0-2026.12.05') -Commit $sha -Dirty $true
        $release.Name | Should -Be 'dev-a1b2c3d-modified'
        $release.Number | Should -Be 0
        $release.IsRelease | Should -BeFalse
        $release.BuildId | Should -Be 'dev-a1b2c3d (modified)'
    }

    It 'refuses a commit with two release tags' {
        { Get-GatewayRelease -Tags @('gateway-v0-2026.12.05', 'gateway-v0-2026.12.05-2') -Commit $sha -Dirty $false } |
            Should -Throw '*gateway-v0-2026.12.05, gateway-v0-2026.12.05-2*Keep one*'
    }

    It 'refuses a malformed release tag instead of ignoring it' -TestCases @(
        @{ Tag = 'gateway-v0-2026.12.5' }, @{ Tag = 'gateway-v0-2026-12-05' }, @{ Tag = 'gateway-v0-2026.13.01' },
        @{ Tag = 'gateway-v0-2026.02.30' }, @{ Tag = 'gateway-v0-2026.12.05-1' }, @{ Tag = 'gateway-v0-2026.12.05-10' },
        @{ Tag = 'gateway-v0-2026.12.05.2' }, @{ Tag = 'gateway-v0' }, @{ Tag = 'gateway-v1-2026.12.05' }, @{ Tag = 'gateway-r3' }
    ) {
        { Get-GatewayRelease -Tags @($Tag) -Commit $sha -Dirty $false } | Should -Throw "*$Tag*"
    }

    It 'refuses a commit id that is not a full hash' {
        { Get-GatewayRelease -Tags @() -Commit 'HEAD' -Dirty $false } | Should -Throw '*commit*'
    }
}

Describe 'Test-ReleaseAllowed' {
    BeforeAll {
        $release1 = Get-GatewayRelease -Tags @('gateway-v0-2026.12.05') -Commit $sha -Dirty $false
        $dev = Get-GatewayRelease -Tags @() -Commit $sha -Dirty $false
    }

    It 'allows any build when nothing is recorded (fresh computer or ZIP install)' {
        Test-ReleaseAllowed -InstalledName $null -InstalledNumber $null -Build $release1 | Should -BeNullOrEmpty
        Test-ReleaseAllowed -InstalledName $null -InstalledNumber $null -Build $dev | Should -BeNullOrEmpty
    }

    It 'allows any build over a development build' {
        Test-ReleaseAllowed -InstalledName 'dev-0000000' -InstalledNumber 0 -Build $release1 | Should -BeNullOrEmpty
        Test-ReleaseAllowed -InstalledName 'dev-0000000' -InstalledNumber 0 -Build $dev | Should -BeNullOrEmpty
    }

    It 'allows the same release again (repair) and a newer one (update)' {
        Test-ReleaseAllowed -InstalledName 'v0-2026.12.05' -InstalledNumber 202612051 -Build $release1 | Should -BeNullOrEmpty
        Test-ReleaseAllowed -InstalledName 'v0-2026.11.30' -InstalledNumber 202611301 -Build $release1 | Should -BeNullOrEmpty
    }

    It 'refuses an older release over a newer one' {
        Test-ReleaseAllowed -InstalledName 'v0-2026.12.05-2' -InstalledNumber 202612052 -Build $release1 |
            Should -Be 'This computer has InSight-Gateway v0-2026.12.05-2. This installer is v0-2026.12.05, which is older. Use v0-2026.12.05-2 or newer. Nothing was changed.'
    }

    It 'refuses a development build over a release' {
        Test-ReleaseAllowed -InstalledName 'v0-2026.12.05' -InstalledNumber 202612051 -Build $dev |
            Should -Be 'This computer has release v0-2026.12.05. A development build cannot replace a release. Nothing was changed.'
    }
}
