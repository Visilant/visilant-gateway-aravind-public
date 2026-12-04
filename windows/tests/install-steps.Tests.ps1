# Runs install-steps.ps1 itself, with ProgramData pointed at a test folder, so nothing on this
# computer's data folder changes. Needs an elevated PowerShell, as the installer has.
BeforeAll {
    $script:Steps = Join-Path $PSScriptRoot '..\install-steps.ps1'
    $script:Allowed = @('S-1-5-18', 'S-1-5-32-544')

    function Get-FolderAccess([string]$Path) {
        $acl = Get-Acl -LiteralPath $Path
        [pscustomobject]@{
            Inherits = -not $acl.AreAccessRulesProtected
            Sids = @($acl.Access | ForEach-Object {
                    $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value
                } | Sort-Object -Unique)
        }
    }
}

# Windows only: Linux CI skips it, the Windows installer workflow runs it.
Describe 'Inspect on a computer with no data folder' -Skip:($env:OS -ne 'Windows_NT') {
    BeforeEach {
        $script:ProgramData = Join-Path $TestDrive ([guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $script:ProgramData | Out-Null
        $script:Saved = $env:ProgramData
        $env:ProgramData = $script:ProgramData
    }
    AfterEach {
        $env:ProgramData = $script:Saved
    }

    It 'creates the data folder for SYSTEM and Administrators only, before Stage writes the key in it' {
        # Inspect writes its log in the data folder's logs folder, which creates the data folder.
        # The certificate tool unpacked by the installer is not given: the step fails after the log.
        $result = Join-Path $TestDrive 'inspect-result.txt'
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $script:Steps -Step Inspect -ResultFile $result | Out-Null

        $data = Join-Path $script:ProgramData 'Visilant'
        Test-Path -LiteralPath (Join-Path $data 'logs') | Should -BeTrue
        $access = Get-FolderAccess $data
        $access.Inherits | Should -BeFalse
        # Named in the failure, so a runner that adds an entry shows which one.
        (@($access.Sids | Where-Object { $_ -notin $script:Allowed }) -join ', ') | Should -Be ''
    }
}
