# The "Collect support files" bundle, built from a made-up data folder in the test drive. The
# Windows-only facts (registry, startup task) cannot be read off Windows and are recorded as
# such in the summary, which is what the bundle does on a broken computer too.
BeforeAll {
    . (Join-Path $PSScriptRoot '..\support-files.ps1')
    Add-Type -AssemblyName System.IO.Compression.FileSystem

    function New-File([string]$Path, [string]$Text = 'x') {
        New-Item -ItemType Directory -Path (Split-Path -Parent $Path) -Force | Out-Null
        Set-Content -LiteralPath $Path -Value $Text
    }
    # The start of an Inno Setup log written by our installer.
    function Get-OurSetupLog([string]$Text) {
        return "Setup Log`r`nOriginal Setup EXE: C:\Users\it\Downloads\InSight-Gateway-Setup-v0-2026.12.05.exe`r`n" + $Text
    }
    function Get-ZipEntries([string]$Zip) {
        $archive = [IO.Compression.ZipFile]::OpenRead($Zip)
        try { return @($archive.Entries | ForEach-Object { $_.FullName.Replace('\', '/') }) } finally { $archive.Dispose() }
    }
    function Get-ZipText([string]$Zip, [string]$Name) {
        $archive = [IO.Compression.ZipFile]::OpenRead($Zip)
        try {
            $entry = $archive.Entries | Where-Object { $_.FullName.Replace('\', '/') -eq $Name }
            $reader = New-Object IO.StreamReader ($entry.Open())
            try { return $reader.ReadToEnd() } finally { $reader.Dispose() }
        } finally { $archive.Dispose() }
    }
}

Describe 'Test-SupportFileAllowed' {
    It 'takes log and text files' {
        foreach ($name in @('gateway.log', 'gateway1.log', 'launcher.log', 'install-20261207.log', 'firewall.log', 'install-setup-20261207-101500.txt')) {
            Test-SupportFileAllowed $name | Should -BeTrue -Because $name
        }
    }
    It 'never takes settings, keys, certificates, databases or images, wherever they are' {
        foreach ($name in @('config.json', 'gateway.key', 'gateway.p12', 'site.pfx', 'gateway.pem', 'gateway.db', 'gateway.db-wal', 'a.sqlite', 'eye.jpg', 'eye.jpeg', 'eye.png', '0b6f.dcm', 'old.zip', 'notes')) {
            Test-SupportFileAllowed $name | Should -BeFalse -Because $name
        }
    }
}

Describe 'Get-SupportZipPath' {
    It 'names the file by the local date and minute, and never replaces an earlier one' {
        $now = [datetime]'2026-12-07T14:05:59'
        $first = Get-SupportZipPath -Desktop $TestDrive -Now $now
        Split-Path -Leaf $first | Should -Be 'Visilant-support-20261207-1405.zip'
        New-Item -ItemType File -Path $first | Out-Null
        Split-Path -Leaf (Get-SupportZipPath -Desktop $TestDrive -Now $now) | Should -Be 'Visilant-support-20261207-1405-2.zip'
    }
}

Describe 'Copy-SharedFile' {
    It 'copies a log file another process is still writing' {
        $source = Join-Path $TestDrive 'busy.log'
        $writer = [IO.File]::Open($source, 'Create', 'Write', 'ReadWrite')
        try {
            $bytes = [Text.Encoding]::UTF8.GetBytes("line one`n")
            $writer.Write($bytes, 0, $bytes.Length); $writer.Flush()
            Copy-SharedFile -Source $source -Destination (Join-Path $TestDrive 'copy\busy.log')
        } finally { $writer.Dispose() }
        Get-Content -LiteralPath (Join-Path $TestDrive 'copy\busy.log') | Should -Be 'line one'
    }
}

Describe 'Get-SetupLogCopyName' {
    It 'names the installer log copy in the logs folder by date and time' {
        Get-SetupLogCopyName ([datetime]'2026-12-07T09:03:04') | Should -Be 'install-setup-20261207-090304.txt'
    }
}

Describe 'New-SupportBundle' {
    BeforeEach {
        $script:Data = Join-Path $TestDrive ('data-' + [guid]::NewGuid().ToString('N'))
        $script:Desktop = Join-Path $TestDrive ('desktop-' + [guid]::NewGuid().ToString('N'))
        $script:UserTemp = Join-Path $TestDrive ('temp-' + [guid]::NewGuid().ToString('N'))
        $script:WindowsTemp = Join-Path $TestDrive ('wintemp-' + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $script:Desktop | Out-Null
        New-File (Join-Path $script:Data 'logs\gateway.log') 'gateway line'
        New-File (Join-Path $script:Data 'logs\gateway1.log') 'older gateway line'
        New-File (Join-Path $script:Data 'logs\launcher.log') 'launcher line'
        New-File (Join-Path $script:Data 'logs\install-20261207.log') 'install line'
        New-File (Join-Path $script:Data 'logs\stray.p12') 'key material'
        New-File (Join-Path $script:Data 'logs\eye.jpg') 'photograph'
        New-File (Join-Path $script:Data 'config.json') '{"jwt_secret":"s3cret"}'
        New-File (Join-Path $script:Data 'gateway.db') 'database'
        New-File (Join-Path $script:Data 'tls\gateway.key') 'private key'
        New-File (Join-Path $script:Data 'tls\gateway.p12') 'p12'
        New-File (Join-Path $script:Data 'tls\install.json') '{"state":"done"}'
        New-File (Join-Path $script:Data 'storage\ACC1\0b6f.dcm') 'dicom'
        New-File (Join-Path $script:UserTemp 'Setup Log 2026-12-01 #001.txt') (Get-OurSetupLog 'old setup')
        New-File (Join-Path $script:UserTemp 'Setup Log 2026-12-07 #001.txt') (Get-OurSetupLog 'new setup')
        # Another program's Inno Setup installer, run later: not ours, so not picked.
        New-File (Join-Path $script:UserTemp 'Setup Log 2026-12-07 #002.txt') "Setup Log`r`nOriginal Setup EXE: C:\Users\it\Downloads\SomeOtherApp-Setup.exe`r`n"
        (Get-Item -LiteralPath (Join-Path $script:UserTemp 'Setup Log 2026-12-07 #002.txt')).LastWriteTime = [datetime]'2026-12-07T12:00:00'
        (Get-Item -LiteralPath (Join-Path $script:UserTemp 'Setup Log 2026-12-01 #001.txt')).LastWriteTime = [datetime]'2026-12-01'
        (Get-Item -LiteralPath (Join-Path $script:UserTemp 'Setup Log 2026-12-07 #001.txt')).LastWriteTime = [datetime]'2026-12-07'
        New-File (Join-Path $script:WindowsTemp 'Setup Log 2026-12-05 #002.txt') (Get-OurSetupLog 'system setup')
        # A port nothing listens on: the launcher is not running.
        $script:Zip = New-SupportBundle -Data $script:Data -ProgramFolder (Join-Path $TestDrive 'nowhere') -Desktop $script:Desktop `
            -TempFolders @($script:UserTemp, $script:WindowsTemp) -SupportUrl 'http://127.0.0.1:9/api/support' -Now ([datetime]'2026-12-07T14:05:00')
    }

    It 'writes one zip to the desktop' {
        $script:Zip | Should -Be (Join-Path $script:Desktop 'Visilant-support-20261207-1405.zip')
        Test-Path -LiteralPath $script:Zip | Should -BeTrue
        @(Get-ChildItem -LiteralPath $script:Desktop).Count | Should -Be 1
    }

    It 'holds the logs, the newest installer log of each temporary folder, the certificate record and a summary' {
        $entries = Get-ZipEntries $script:Zip
        foreach ($name in @('logs/gateway.log', 'logs/gateway1.log', 'logs/launcher.log', 'logs/install-20261207.log', 'tls-install.json', 'summary.txt')) {
            $entries | Should -Contain $name
        }
        @($entries | Where-Object { $_ -like 'setup-logs/*' }).Count | Should -Be 2
        ($entries | Where-Object { $_ -like 'setup-logs/*Setup Log 2026-12-07*' }) | Should -Not -BeNullOrEmpty
        ($entries | Where-Object { $_ -like 'setup-logs/*Setup Log 2026-12-05*' }) | Should -Not -BeNullOrEmpty
        ($entries | Where-Object { $_ -like '*2026-12-01*' }) | Should -BeNullOrEmpty
        ($entries | Where-Object { $_ -like '*#002.txt' -and $_ -like '*2026-12-07*' }) | Should -BeNullOrEmpty
    }

    It 'names folders in the zip with /, so the zip unpacks on any computer' {
        $archive = [IO.Compression.ZipFile]::OpenRead($script:Zip)
        try { $names = @($archive.Entries | ForEach-Object { $_.FullName }) } finally { $archive.Dispose() }
        ($names | Where-Object { $_.Contains('\') }) | Should -BeNullOrEmpty
        $names | Should -Contain 'logs/gateway.log'
    }

    It 'never holds settings, keys, the certificate file, the database or images' {
        $entries = Get-ZipEntries $script:Zip
        foreach ($pattern in @('*config.json', '*.key', '*.p12', '*.db', '*.jpg', '*.dcm')) {
            ($entries | Where-Object { $_ -like $pattern }) | Should -BeNullOrEmpty -Because $pattern
        }
        foreach ($name in $entries) {
            if ($name.EndsWith('/')) { continue }
            Get-ZipText $script:Zip $name | Should -Not -Match 's3cret|private key|key material|photograph'
        }
    }

    It 'says in the summary that the launcher was not running, and carries on' {
        $summary = Get-ZipText $script:Zip 'summary.txt'
        $summary | Should -Match 'Support report: not collected'
        $summary | Should -Match 'Gateway Setup \(127\.0\.0\.1:8081\) did not answer'
        $summary | Should -Match 'Free space on'
        $summary | Should -Match 'Startup task:'
        $summary | Should -Match 'Installed release:'
        (Get-ZipEntries $script:Zip) | Should -Not -Contain 'support-report.json'
    }

    It 'leaves no working folder behind' {
        @(Get-ChildItem -LiteralPath ([IO.Path]::GetTempPath()) -Filter 'Visilant-support-20261207-1405*' -Directory -ErrorAction SilentlyContinue).Count | Should -Be 0
    }
}

# install-steps.ps1 runs from the installer's temporary folder before the copy (Inspect, Prepare)
# and dot-sources its neighbours: a neighbour the installer does not unpack, install or package
# stops every installation at its first step.
Describe 'The installer ships the scripts' {
    BeforeAll {
        $script:Iss = Get-Content -LiteralPath (Join-Path $PSScriptRoot '..\gateway.iss') -Raw
        $script:Package = Get-Content -LiteralPath (Join-Path $PSScriptRoot '..\package.ps1') -Raw
        $steps = Get-Content -LiteralPath (Join-Path $PSScriptRoot '..\install-steps.ps1') -Raw
        $script:Sourced = @([regex]::Matches($steps, "(?m)^\. \(Join-Path \`$PSScriptRoot '([^']+)'\)") | ForEach-Object { $_.Groups[1].Value })
    }
    It 'unpacks, installs and packages every script install-steps.ps1 dot-sources' {
        $script:Sourced | Should -Contain 'support-files.ps1'
        foreach ($name in $script:Sourced) {
            $script:Iss | Should -Match ([regex]::Escape("ExtractTemporaryFile('" + $name + "')")) -Because $name
            $script:Iss | Should -Match ([regex]::Escape('Source: "{#Stage}\' + $name + '"')) -Because $name
            $script:Package | Should -Match ([regex]::Escape("'" + $name + "'")) -Because $name
        }
    }
    It 'installs the Collect support files shortcut and its script' {
        $script:Iss | Should -Match ([regex]::Escape('Source: "{#Stage}\collect-support.ps1"'))
        $script:Iss | Should -Match ([regex]::Escape('Name: "{commondesktop}\Collect support files"'))
        $script:Iss | Should -Match ([regex]::Escape('-File ""{app}\collect-support.ps1"""'))
        $script:Package | Should -Match ([regex]::Escape("'collect-support.ps1'"))
    }
    It 'hands the Configure step the installer log to copy' {
        $script:Iss | Should -Match ([regex]::Escape("'-SetupLog `"' + ExpandConstant('{log}')"))
    }
}

Describe 'Save-SetupLog' {
    It 'copies the installer log into the logs folder and keeps the newest five copies' {
        $logs = Join-Path $TestDrive 'setup-copies'
        $source = Join-Path $TestDrive 'Setup Log 2026-12-07 #001.txt'
        Set-Content -LiteralPath $source -Value 'setup'
        foreach ($day in 1..7) {
            $copy = Save-SetupLog -SetupLog $source -LogFolder $logs -Now ([datetime]('2026-12-0' + $day + 'T10:00:00'))
        }
        Split-Path -Leaf $copy | Should -Be 'install-setup-20261207-100000.txt'
        Get-Content -LiteralPath $copy | Should -Be 'setup'
        @(Get-ChildItem -LiteralPath $logs | ForEach-Object Name | Sort-Object) | Should -Be @(
            'install-setup-20261203-100000.txt', 'install-setup-20261204-100000.txt', 'install-setup-20261205-100000.txt',
            'install-setup-20261206-100000.txt', 'install-setup-20261207-100000.txt')
    }
}

Describe 'New-SupportBundle with one temporary folder named twice' {
    It 'copies its installer log once' {
        $data = Join-Path $TestDrive 'data-twice'
        $desk = Join-Path $TestDrive 'desk-twice'
        $temp = Join-Path $TestDrive 'temp-twice'
        New-File (Join-Path $data 'logs\gateway.log')
        New-File (Join-Path $temp 'Setup Log 2026-12-07 #001.txt') (Get-OurSetupLog 'setup')
        New-Item -ItemType Directory -Path $desk | Out-Null
        $zip = New-SupportBundle -Data $data -ProgramFolder $TestDrive -Desktop $desk -TempFolders @($temp, ($temp + [IO.Path]::DirectorySeparatorChar)) -SupportUrl 'http://127.0.0.1:9/'
        @(Get-ZipEntries $zip | Where-Object { $_ -like 'setup-logs/*' }).Count | Should -Be 1
    }
}
