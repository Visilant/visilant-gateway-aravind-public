BeforeAll {
    . (Join-Path $PSScriptRoot '..\release.ps1')
    $sha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
}

Describe 'Get-GatewayRelease' {
    It 'names a clean commit with one release tag after that tag' {
        $release = Get-GatewayRelease -Tags @('gateway-r3') -Commit $sha -Dirty $false
        $release.Name | Should -Be 'r3'
        $release.Number | Should -Be 3
        $release.IsRelease | Should -BeTrue
        $release.Commit | Should -Be 'a1b2c3d'
        $release.BuildId | Should -Be 'r3 (a1b2c3d)'
    }

    It 'ignores tags that are not gateway release tags' {
        $release = Get-GatewayRelease -Tags @('app-v1.2.0', 'gateway-r12', 'something') -Commit $sha -Dirty $false
        $release.Name | Should -Be 'r12'
        $release.Number | Should -Be 12
    }

    It 'makes an untagged commit a development build with number 0' {
        $release = Get-GatewayRelease -Tags @() -Commit $sha -Dirty $false
        $release.Name | Should -Be 'dev-a1b2c3d'
        $release.Number | Should -Be 0
        $release.IsRelease | Should -BeFalse
        $release.BuildId | Should -Be 'dev-a1b2c3d'
    }

    It 'makes a tagged commit with uncommitted changes a development build' {
        $release = Get-GatewayRelease -Tags @('gateway-r3') -Commit $sha -Dirty $true
        $release.Name | Should -Be 'dev-a1b2c3d-modified'
        $release.Number | Should -Be 0
        $release.IsRelease | Should -BeFalse
        $release.BuildId | Should -Be 'dev-a1b2c3d (modified)'
    }

    It 'refuses a commit with two release tags' {
        { Get-GatewayRelease -Tags @('gateway-r3', 'gateway-r4') -Commit $sha -Dirty $false } |
            Should -Throw '*gateway-r3, gateway-r4*Keep one*'
    }

    It 'refuses a malformed release tag instead of ignoring it' -TestCases @(
        @{ Tag = 'gateway-r0' }, @{ Tag = 'gateway-r03' }, @{ Tag = 'gateway-r3a' }, @{ Tag = 'gateway-r' }, @{ Tag = 'gateway-r65536' }
    ) {
        { Get-GatewayRelease -Tags @($Tag) -Commit $sha -Dirty $false } | Should -Throw "*$Tag*"
    }

    It 'accepts the largest number Windows can compare' {
        (Get-GatewayRelease -Tags @('gateway-r65535') -Commit $sha -Dirty $false).Number | Should -Be 65535
    }

    It 'refuses a commit id that is not a full hash' {
        { Get-GatewayRelease -Tags @() -Commit 'HEAD' -Dirty $false } | Should -Throw '*commit*'
    }
}

Describe 'Test-ReleaseAllowed' {
    BeforeAll {
        $r3 = Get-GatewayRelease -Tags @('gateway-r3') -Commit $sha -Dirty $false
        $dev = Get-GatewayRelease -Tags @() -Commit $sha -Dirty $false
    }

    It 'allows any build when nothing is recorded (fresh computer or ZIP install)' {
        Test-ReleaseAllowed -InstalledName $null -InstalledNumber $null -Build $r3 | Should -BeNullOrEmpty
        Test-ReleaseAllowed -InstalledName $null -InstalledNumber $null -Build $dev | Should -BeNullOrEmpty
    }

    It 'allows any build over a development build' {
        Test-ReleaseAllowed -InstalledName 'dev-0000000' -InstalledNumber 0 -Build $r3 | Should -BeNullOrEmpty
        Test-ReleaseAllowed -InstalledName 'dev-0000000' -InstalledNumber 0 -Build $dev | Should -BeNullOrEmpty
    }

    It 'allows the same release again (repair) and a newer one (update)' {
        Test-ReleaseAllowed -InstalledName 'r3' -InstalledNumber 3 -Build $r3 | Should -BeNullOrEmpty
        Test-ReleaseAllowed -InstalledName 'r2' -InstalledNumber 2 -Build $r3 | Should -BeNullOrEmpty
    }

    It 'refuses an older release over a newer one' {
        Test-ReleaseAllowed -InstalledName 'r5' -InstalledNumber 5 -Build $r3 |
            Should -Be 'This computer has InSight-Gateway r5. This installer is r3, which is older. Use r5 or newer. Nothing was changed.'
    }

    It 'refuses a development build over a release' {
        Test-ReleaseAllowed -InstalledName 'r3' -InstalledNumber 3 -Build $dev |
            Should -Be 'This computer has release r3. A development build cannot replace a release. Nothing was changed.'
    }
}
