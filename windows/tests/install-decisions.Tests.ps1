BeforeAll {
    . (Join-Path $PSScriptRoot '..\release.ps1')
    . (Join-Path $PSScriptRoot '..\install-decisions.ps1')
    $sha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
    $release1 = Get-GatewayRelease -Tags @('gateway-v0-2026.12.05') -Commit $sha -Dirty $false
    $dev = Get-GatewayRelease -Tags @() -Commit $sha -Dirty $false
    $program = 'C:\Program Files\Visilant\InSight-Gateway'
    $node = 'C:\Program Files\Visilant\InSight-Gateway\runtime\node.exe'

    # A computer with nothing on it. Each test changes only what it is about.
    function New-Facts {
        param([hashtable]$Change = @{})
        $facts = [ordered]@{
            Links = @()
            Task = $null
            FirewallRules = @()
            ProgramFolderExists = $false
            ProgramFilesDamaged = 0
            ShortcutExists = $false
            DataHasContent = $false
            HttpsOn = $false
            Record = $null
        }
        foreach ($key in $Change.Keys) { $facts[$key] = $Change[$key] }
        return [pscustomobject]$facts
    }
    function New-OurTask([bool]$Enabled = $true) {
        [pscustomobject]@{ IsOurs = $true; Enabled = $Enabled; Action = 'powershell.exe -File run.ps1' }
    }
    function New-OurRule([string]$Name = 'Visilant InSight-Gateway') {
        [pscustomobject]@{ Name = $Name; Program = $node; IsOurs = $true }
    }
    # A healthy installation: program folder, task, firewall rule, shortcut, data, record.
    function New-Installed {
        param([hashtable]$Change = @{})
        $base = @{
            Task = (New-OurTask); FirewallRules = @(New-OurRule); ProgramFolderExists = $true
            ShortcutExists = $true; DataHasContent = $true
            Record = [pscustomobject]@{ Name = 'v0-2026.11.30'; Number = 202611301 }
        }
        foreach ($key in $Change.Keys) { $base[$key] = $Change[$key] }
        return New-Facts $base
    }
}

Describe 'Test-OurTaskAction' {
    It 'accepts the action the installer registers' {
        Test-OurTaskAction -Execute 'powershell.exe' -Arguments ('-NoProfile -ExecutionPolicy Bypass -File "' + $program + '\run.ps1"') -ProgramFolder $program |
            Should -BeTrue
    }
    It 'accepts a full path to Windows PowerShell' {
        Test-OurTaskAction -Execute 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' -Arguments ('-NoProfile -ExecutionPolicy Bypass -File "' + $program + '\run.ps1"') -ProgramFolder $program |
            Should -BeTrue
    }
    It 'rejects any other action' -TestCases @(
        @{ Execute = 'cmd.exe'; Arguments = '/c run.cmd' },
        @{ Execute = 'powershell.exe'; Arguments = '-File "C:\Other\run.ps1"' },
        @{ Execute = 'powershell.exe'; Arguments = '' }
    ) {
        Test-OurTaskAction -Execute $Execute -Arguments $Arguments -ProgramFolder $program | Should -BeFalse
    }
}

Describe 'Get-InstallDecision' {
    Context 'what the computer holds' {
        It 'installs fresh on an empty computer' {
            $decision = Get-InstallDecision -Facts (New-Facts) -Build $release1
            $decision.Action | Should -Be 'Fresh'
            $decision.Repairs | Should -BeNullOrEmpty
        }

        It 'treats a logs-only data folder as an empty computer' {
            # DataHasContent is false when the data folder holds only logs\.
            (Get-InstallDecision -Facts (New-Facts) -Build $release1).Action | Should -Be 'Fresh'
        }

        It 'reinstalls over kept data when only the data folder is left' {
            (Get-InstallDecision -Facts (New-Facts @{ DataHasContent = $true }) -Build $release1).Action | Should -Be 'Reinstall'
        }

        It 'updates a healthy installation and reports no repairs' {
            $decision = Get-InstallDecision -Facts (New-Installed) -Build $release1
            $decision.Action | Should -Be 'Update'
            $decision.Repairs | Should -BeNullOrEmpty
        }

        It 'takes over a ZIP install, which has no release record' {
            (Get-InstallDecision -Facts (New-Installed @{ Record = $null }) -Build $release1).Action | Should -Be 'Update'
        }

        It 'counts as an existing installation when only <What> is left' -TestCases @(
            @{ What = 'the program folder' }, @{ What = 'the task' }, @{ What = 'the release record' }
        ) {
            $facts = switch ($What) {
                'the program folder' { New-Facts @{ ProgramFolderExists = $true } }
                'the task' { New-Facts @{ Task = (New-OurTask) } }
                'the release record' { New-Facts @{ Record = [pscustomobject]@{ Name = 'v0-2026.11.30'; Number = 202611301 } } }
            }
            (Get-InstallDecision -Facts $facts -Build $release1).Action | Should -Be 'Update'
        }
    }

    Context 'repairs listed on an update' {
        It 'reports <Expected>' -TestCases @(
            @{ Damage = 'no task'; Expected = 'The startup task was missing.' },
            @{ Damage = 'disabled task'; Expected = 'The startup task was disabled. An earlier update may have been interrupted.' },
            @{ Damage = 'no firewall rule'; Expected = 'The firewall rule for phones was missing.' },
            @{ Damage = 'no program folder'; Expected = 'The program folder was missing.' },
            @{ Damage = '4 files'; Expected = '4 program files were missing or changed.' },
            @{ Damage = '1 file'; Expected = '1 program file was missing or changed.' },
            @{ Damage = 'no shortcut'; Expected = 'The Gateway Setup desktop shortcut was missing.' }
        ) {
            $change = switch ($Damage) {
                'no task' { @{ Task = $null } }
                'disabled task' { @{ Task = (New-OurTask -Enabled $false) } }
                'no firewall rule' { @{ FirewallRules = @() } }
                'no program folder' { @{ ProgramFolderExists = $false } }
                '4 files' { @{ ProgramFilesDamaged = 4 } }
                '1 file' { @{ ProgramFilesDamaged = 1 } }
                'no shortcut' { @{ ShortcutExists = $false } }
            }
            $decision = Get-InstallDecision -Facts (New-Installed $change) -Build $release1
            $decision.Action | Should -Be 'Update'
            $decision.Repairs | Should -Contain $Expected
        }

        It 'does not count a missing HTTPS rule as damage while HTTPS is off' {
            # The HTTPS rule exists only when config.json has an https block; run.ps1 keeps it in step.
            $decision = Get-InstallDecision -Facts (New-Installed @{ FirewallRules = @(New-OurRule) }) -Build $release1
            $decision.Repairs | Should -BeNullOrEmpty
        }

        It 'does not count a missing HTTP rule as damage while HTTPS is on' {
            # With HTTPS on, phones use only the HTTPS rule and the HTTP rule is removed (firewall.ps1).
            $facts = New-Installed @{ HttpsOn = $true; FirewallRules = @(New-OurRule 'Visilant InSight-Gateway HTTPS') }
            (Get-InstallDecision -Facts $facts -Build $release1).Repairs | Should -BeNullOrEmpty
        }

        It 'reports the phone rule missing while HTTPS is on and only the HTTP rule is left' {
            $facts = New-Installed @{ HttpsOn = $true; FirewallRules = @(New-OurRule) }
            (Get-InstallDecision -Facts $facts -Build $release1).Repairs | Should -Contain 'The firewall rule for phones was missing.'
        }
    }

    Context 'refusals, in order' {
        It 'refuses a linked folder before anything else' {
            $facts = New-Installed @{
                Links = @([pscustomobject]@{ Path = 'C:\ProgramData\Visilant'; Target = 'D:\Elsewhere' })
                Task = [pscustomobject]@{ IsOurs = $false; Enabled = $true; Action = 'cmd.exe /c evil' }
            }
            $decision = Get-InstallDecision -Facts $facts -Build $release1
            $decision.Action | Should -Be 'Refuse'
            $decision.Message | Should -Be 'C:\ProgramData\Visilant is a link to D:\Elsewhere. The installer will not write through it. Replace it with a normal folder, then run the installer again. Nothing was changed.'
        }

        It 'refuses a task with our name that runs something else' {
            $facts = New-Installed @{ Task = [pscustomobject]@{ IsOurs = $false; Enabled = $true; Action = 'cmd.exe /c other.cmd' } }
            $decision = Get-InstallDecision -Facts $facts -Build $release1
            $decision.Action | Should -Be 'Refuse'
            $decision.Message | Should -Be "The task 'Visilant InSight-Gateway' runs cmd.exe /c other.cmd, not the gateway. Delete it in Task Scheduler if it is not needed, then run the installer again. Nothing was changed."
        }

        It 'refuses a firewall rule with our name for another program' {
            $foreign = [pscustomobject]@{ Name = 'Visilant InSight-Gateway HTTPS'; Program = 'C:\Other\app.exe'; IsOurs = $false }
            $decision = Get-InstallDecision -Facts (New-Installed @{ FirewallRules = @((New-OurRule), $foreign) }) -Build $release1
            $decision.Action | Should -Be 'Refuse'
            $decision.Message | Should -Be "The firewall rule 'Visilant InSight-Gateway HTTPS' allows C:\Other\app.exe, not the gateway. Delete it in Windows Defender Firewall if it is not needed, then run the installer again. Nothing was changed."
        }

        It 'refuses a development build over a release' {
            $decision = Get-InstallDecision -Facts (New-Installed) -Build $dev
            $decision.Action | Should -Be 'Refuse'
            $decision.Message | Should -BeLike '*development build cannot replace a release*'
        }

        It 'refuses an older release over a newer one, even when only data and the record are left' {
            $facts = New-Facts @{ DataHasContent = $true; Record = [pscustomobject]@{ Name = 'v0-2026.12.06'; Number = 202612061 } }
            $decision = Get-InstallDecision -Facts $facts -Build $release1
            $decision.Action | Should -Be 'Refuse'
            $decision.Message | Should -BeLike '*has InSight-Gateway v0-2026.12.06*older*'
        }

        It 'checks the foreign task before the release' {
            $facts = New-Installed @{
                Task = [pscustomobject]@{ IsOurs = $false; Enabled = $true; Action = 'x.exe' }
                Record = [pscustomobject]@{ Name = 'v0-2026.12.06'; Number = 202612061 }
            }
            (Get-InstallDecision -Facts $facts -Build $release1).Message | Should -BeLike "The task*"
        }
    }
}

Describe 'Get-StopRefusal' {
    It 'is empty when every gateway process stopped and the ports are free' {
        Get-StopRefusal -StillRunning @() -Listeners @() -OurNode $node | Should -BeNullOrEmpty
    }

    It 'treats our own node.exe still holding a port as a gateway that did not stop' {
        # It survived the stop or was restarted; copying now would hit files in use.
        $listeners = @([pscustomobject]@{ Port = 8081; ProcessId = 10; Path = $node })
        Get-StopRefusal -StillRunning @() -Listeners $listeners -OurNode $node |
            Should -Be 'A gateway process (10) did not stop. Nothing was changed. Restart the computer, then run the installer again.'
    }

    It 'names a gateway process that did not stop' {
        Get-StopRefusal -StillRunning @(4321) -Listeners @() -OurNode $node |
            Should -Be 'A gateway process (4321) did not stop. Nothing was changed. Restart the computer, then run the installer again.'
    }

    It 'names the program holding a port' {
        $listeners = @([pscustomobject]@{ Port = 8081; ProcessId = 99; Path = 'C:\dev\node.exe' })
        Get-StopRefusal -StillRunning @() -Listeners $listeners -OurNode $node |
            Should -Be 'Port 8081 is used by C:\dev\node.exe (process 99). Close that program, then run the installer again. Nothing was changed.'
    }

    It 'says so when the program holding a port cannot be identified' {
        $listeners = @([pscustomobject]@{ Port = 8080; ProcessId = 4; Path = $null })
        Get-StopRefusal -StillRunning @() -Listeners $listeners -OurNode $node |
            Should -Be 'Port 8080 is used by an unidentified program (process 4). Close that program, then run the installer again. Nothing was changed.'
    }

    It 'recognises our node.exe without regard to case' {
        $listeners = @([pscustomobject]@{ Port = 8081; ProcessId = 10; Path = $node.ToUpperInvariant() })
        Get-StopRefusal -StillRunning @() -Listeners $listeners -OurNode $node | Should -BeLike 'A gateway process (10) did not stop*'
    }
}

Describe 'Get-StaleFiles' {
    BeforeAll {
        $manifest = @('application\build\src\index.js', 'application\node_modules\a\index.js', 'runtime\node.exe', 'run.ps1', 'README.md')
    }

    It 'lists files under application\ and runtime\ that the new manifest does not list' {
        $installed = @('application\build\src\index.js', 'application\build\src\old.js', 'runtime\node.exe', 'runtime\dcmtk\bin\gone.dll')
        Get-StaleFiles -ManifestPaths $manifest -InstalledPaths $installed |
            Should -Be @('application\build\src\old.js', 'runtime\dcmtk\bin\gone.dll')
    }

    It 'never lists a file outside application\ and runtime\' {
        $installed = @('run.ps1', 'old-script.ps1', 'unins000.exe', 'unins000.dat', 'LICENSE', 'applicationx\file.txt')
        Get-StaleFiles -ManifestPaths $manifest -InstalledPaths $installed | Should -BeNullOrEmpty
    }

    It 'compares paths without regard to case' {
        Get-StaleFiles -ManifestPaths $manifest -InstalledPaths @('Application\Build\SRC\Index.js', 'RUNTIME\node.exe') |
            Should -BeNullOrEmpty
    }

    It 'refuses to work from an empty manifest, which would delete the whole program' {
        { Get-StaleFiles -ManifestPaths @() -InstalledPaths @('application\x.js') } | Should -Throw '*manifest*'
    }

    It 'refuses a manifest that lists nothing under application\' {
        { Get-StaleFiles -ManifestPaths @('README.md') -InstalledPaths @('application\x.js') } | Should -Throw '*manifest*'
    }
}

Describe 'Get-DamagedFileCount' {
    BeforeAll {
        function New-Entry([string]$Path, $Size = $null) {
            $entry = [ordered]@{ path = $Path; sha256 = 'AB' }
            if ($null -ne $Size) { $entry.size = $Size }
            return [pscustomobject]$entry
        }
        $manifest = @(
            (New-Entry 'application\build\src\index.js' 100),
            (New-Entry 'runtime\node.exe' 5000),
            (New-Entry 'run.ps1' 10)
        )
    }

    It 'counts nothing when every file is there with its size' {
        Get-DamagedFileCount -ManifestEntries $manifest -InstalledSizes @{ 'application\build\src\index.js' = 100; 'runtime\node.exe' = 5000 } |
            Should -Be 0
    }

    It 'counts a missing file and a file of another size' {
        Get-DamagedFileCount -ManifestEntries $manifest -InstalledSizes @{ 'runtime\node.exe' = 4999 } | Should -Be 2
    }

    It 'checks only files under application\ and runtime\' {
        Get-DamagedFileCount -ManifestEntries @(New-Entry 'run.ps1' 10) -InstalledSizes @{} | Should -Be 0
    }

    It 'compares paths without regard to case' {
        Get-DamagedFileCount -ManifestEntries $manifest -InstalledSizes @{ 'Application\Build\SRC\Index.js' = 100; 'RUNTIME\node.exe' = 5000 } |
            Should -Be 0
    }

    It 'checks only that a file exists when an older manifest has no sizes' {
        $old = @((New-Entry 'application\a.js'), (New-Entry 'application\b.js'))
        Get-DamagedFileCount -ManifestEntries $old -InstalledSizes @{ 'application\a.js' = 1 } | Should -Be 1
    }

    It 'counts nothing for an empty manifest' {
        Get-DamagedFileCount -ManifestEntries @() -InstalledSizes @{} | Should -Be 0
    }
}

Describe 'Get-SetupShortcutText' {
    BeforeAll {
        $icon = 'C:\Program Files\Visilant\InSight-Gateway\visilant.ico'
        $text = Get-SetupShortcutText -Url 'http://127.0.0.1:8081' -IconFile $icon
    }
    It 'opens Gateway Setup with the Visilant icon' {
        $text | Should -Be @('[InternetShortcut]', 'URL=http://127.0.0.1:8081/', ('IconFile=' + $icon), 'IconIndex=0')
    }
    It 'is a shortcut the uninstaller recognises as ours' {
        Test-OurSetupShortcut -Text ($text -join "`r`n") | Should -BeTrue
    }
}

Describe 'Test-OurSetupShortcut' {
    It 'recognises a shortcut written before it had an icon' {
        Test-OurSetupShortcut -Text "[InternetShortcut]`r`nURL=http://127.0.0.1:8081/`r`n" | Should -BeTrue
    }
    It 'rejects a shortcut to anything else' -TestCases @(
        @{ Text = "[InternetShortcut]`r`nURL=http://127.0.0.1:8080/`r`n" }
        @{ Text = "[InternetShortcut]`r`nURL=http://127.0.0.1:8081/login`r`n" }
        @{ Text = "[InternetShortcut]`r`nURL=https://example.org/`r`n" }
    ) {
        Test-OurSetupShortcut -Text $Text | Should -BeFalse
    }
}

Describe 'Get-CertificatePage' {
    It 'shows a valid certificate with keep or replace, on any build' -TestCases @(@{ Name = 'release' }, @{ Name = 'development' }) {
        $build = if ($Name -eq 'release') { $release1 } else { $dev }
        $page = Get-CertificatePage -State valid -Build $build
        $page.Mode | Should -Be 'KeepOrReplace'
        $page.AllowSkip | Should -BeFalse
    }
    It 'requires a file when none is installed, with no way past it on a release' {
        $page = Get-CertificatePage -State none -Build $release1
        $page.Mode | Should -Be 'Required'
        $page.AllowSkip | Should -BeFalse
    }
    It 'requires a file and says why when the installed one is damaged' {
        (Get-CertificatePage -State invalid -Build $release1).Mode | Should -Be 'RequiredWithReason'
    }
    It 'lets a development build continue without a certificate' -TestCases @(@{ State = 'none' }, @{ State = 'invalid' }) {
        (Get-CertificatePage -State $State -Build $dev).AllowSkip | Should -BeTrue
    }
}

Describe 'Get-CertificateChoice' {
    It 'refuses /NOCERTIFICATE on a release build, silent or not' -TestCases @(@{ Interactive = $true }, @{ Interactive = $false }) {
        $choice = Get-CertificateChoice -State none -Build $release1 -NoCertificate $true -Interactive $Interactive
        $choice.Action | Should -Be 'Refuse'
        $choice.Message | Should -Match '/NOCERTIFICATE works only with a development build'
    }
    It 'refuses two switches together' -TestCases @(
        @{ CertFile = $true; Keep = $true; No = $false },
        @{ CertFile = $true; Keep = $false; No = $true },
        @{ CertFile = $false; Keep = $true; No = $true }
    ) {
        (Get-CertificateChoice -State valid -Build $dev -CertFile $CertFile -Keep $Keep -NoCertificate $No).Action | Should -Be 'Refuse'
    }
    It 'refuses /KEEPCERTIFICATE without a valid certificate' -TestCases @(@{ State = 'none' }, @{ State = 'invalid' }) {
        $choice = Get-CertificateChoice -State $State -Build $release1 -Keep $true
        $choice.Action | Should -Be 'Refuse'
        $choice.Message | Should -Match 'Nothing was changed'
    }
    It 'keeps a valid certificate with /KEEPCERTIFICATE or no switch' -TestCases @(@{ Keep = $true }, @{ Keep = $false }) {
        (Get-CertificateChoice -State valid -Build $release1 -Keep $Keep).Action | Should -Be 'Keep'
    }
    It 'installs /CERTFILE, replacing a valid certificate' -TestCases @(@{ State = 'valid' }, @{ State = 'none' }, @{ State = 'invalid' }) {
        (Get-CertificateChoice -State $State -Build $release1 -CertFile $true).Action | Should -Be 'Install'
    }
    It 'installs nothing on a development build with /NOCERTIFICATE, keeping a valid one' {
        (Get-CertificateChoice -State none -Build $dev -NoCertificate $true).Action | Should -Be 'None'
        (Get-CertificateChoice -State valid -Build $dev -NoCertificate $true).Action | Should -Be 'Keep'
    }
    It 'refuses a silent install with no certificate and no switch' {
        $release = Get-CertificateChoice -State none -Build $release1
        $release.Action | Should -Be 'Refuse'
        $release.Message | Should -Not -Match 'NOCERTIFICATE'
        (Get-CertificateChoice -State invalid -Build $dev).Message | Should -Match '/NOCERTIFICATE'
    }
    It 'leaves the choice to the page when not silent' {
        (Get-CertificateChoice -State none -Build $release1 -Interactive $true).Action | Should -Be 'Page'
        (Get-CertificateChoice -State valid -Build $dev -CertFile $true -Interactive $true).Action | Should -Be 'Page'
    }
}
