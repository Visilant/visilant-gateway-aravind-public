# Run on a Windows x64 build computer with Node 22 and repository dependencies installed.
# Supply complete portable distributions, including DLLs, modules and license notices.
param(
    [Parameter(Mandatory=$true)][string]$DcmtkDirectory,
    [Parameter(Mandatory=$true)][string]$ImageMagickDirectory,
    [string]$OutputDirectory = (Join-Path $PSScriptRoot '..\dist\windows'),
    [string]$InnoSetupCompiler
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$root = Split-Path $PSScriptRoot -Parent
Set-Location $root
. (Join-Path $PSScriptRoot 'release.ps1')
$release = Get-GatewayReleaseFromGit -RepositoryPath $root
if ($release.IsRelease) { Write-Host ('Building release ' + $release.BuildId) }
else { Write-Host ('Building development build ' + $release.BuildId + '. Tag the commit gateway-v0-YYYY.MM.DD to build a release.') }
# Inno Setup 6 compiles the installer. Found before the long build, so a missing compiler
# fails fast.
if (-not $InnoSetupCompiler) {
    foreach ($candidate in @('C:\Tools\InnoSetup\ISCC.exe', (Join-Path ${env:ProgramFiles(x86)} 'Inno Setup 6\ISCC.exe'))) {
        if ($candidate -and (Test-Path -LiteralPath $candidate)) { $InnoSetupCompiler = $candidate; break }
    }
}
if (-not $InnoSetupCompiler -or -not (Test-Path -LiteralPath $InnoSetupCompiler)) {
    throw 'Inno Setup 6 is required. Run windows\setup.ps1, or install it and pass -InnoSetupCompiler.'
}
$node = (Get-Command node.exe -ErrorAction Stop).Source
if (-not (& $node -p 'process.versions.node').StartsWith('22.')) { throw 'Build with Node 22.' }
if ((& $node -p 'process.arch') -ne 'x64') { throw 'Build with Windows x64 Node.' }
$dcmtk = (Resolve-Path $DcmtkDirectory).Path
$magick = (Resolve-Path $ImageMagickDirectory).Path
foreach ($tool in @('echoscu','findscu','storescu','img2dcm','dcm2json','dcmdump','dcmodify')) {
    if (-not (Test-Path (Join-Path $dcmtk "bin\$tool.exe"))) { throw "Missing DCMTK bin\$tool.exe" }
}
# The screening report PDF is wrapped by dcmencap or, on an older DCMTK, by pdf2dcm. The gateway tries them in that order, so one of the two is enough.
if (-not ((Test-Path (Join-Path $dcmtk 'bin\dcmencap.exe')) -or (Test-Path (Join-Path $dcmtk 'bin\pdf2dcm.exe')))) {
    throw 'Missing DCMTK bin\dcmencap.exe (or bin\pdf2dcm.exe on an older DCMTK). The screening report needs one of them.'
}
if (-not (Test-Path (Join-Path $magick 'magick.exe'))) { throw 'Use a portable ImageMagick distribution with magick.exe at its root.' }
# An installed (not portable) ImageMagick finds its coder modules through registry keys.
# run.ps1 points it at the bundled modules instead, so test the copy the same way: a
# build machine with ImageMagick installed would otherwise pass on its own registry.
$env:MAGICK_CODER_MODULE_PATH = Join-Path $magick 'modules\coders'
$env:MAGICK_FILTER_MODULE_PATH = Join-Path $magick 'modules\filters'
$env:MAGICK_CONFIGURE_PATH = $magick
$magickCheck = Join-Path ([IO.Path]::GetTempPath()) ('visilant-magick-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $magickCheck | Out-Null
try {
    & (Join-Path $magick 'magick.exe') 'logo:' '-resize' '64x64' (Join-Path $magickCheck 'sample.jpg')
    if ($LASTEXITCODE -ne 0) { throw 'ImageMagick could not write a JPEG image.' }
    & (Join-Path $magick 'magick.exe') (Join-Path $magickCheck 'sample.jpg') '-auto-orient' '-interlace' 'none' (Join-Path $magickCheck 'upright.jpg')
    if ($LASTEXITCODE -ne 0) { throw 'ImageMagick could not read and convert a JPEG image.' }
} finally { Remove-Item -LiteralPath $magickCheck -Recurse -Force }
$tsc = Join-Path $root 'node_modules\typescript\bin\tsc'
if (-not (Test-Path -LiteralPath $tsc)) { throw 'Repository dependencies are missing. Run npm ci in the repository root first.' }
# Build into a clean staging folder, never the developer's build/ tree. That tree keeps
# stale files and source maps from earlier edits, and only the staging output ships.
$stageRoot = Join-Path $root 'build\windows-staging'
if (Test-Path -LiteralPath $stageRoot) { Remove-Item -LiteralPath $stageRoot -Recurse -Force }
$stage = Join-Path $stageRoot 'build'
New-Item -ItemType Directory -Path $stage | Out-Null
# Same compiler and project as npm run build, with source maps off and output redirected.
& $node $tsc --project (Join-Path $root 'tsconfig.json') --outDir $stage --sourceMap false
if ($LASTEXITCODE -ne 0) { throw 'Gateway build failed.' }
# Same UI copy as the copy-ui npm script, into the staging output.
Copy-Item -LiteralPath (Join-Path $root 'src\presentation\ui') -Destination (Join-Path $stage 'src\presentation\ui') -Recurse
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
# A release build is named after its tag; a development build also gets the time, so two
# builds of one commit do not collide.
$bundleName = 'InSight-Gateway-' + $release.Name
if (-not $release.IsRelease) { $bundleName += '-' + $stamp }
$bundle = Join-Path ([IO.Path]::GetFullPath($OutputDirectory)) $bundleName
if (Test-Path -LiteralPath $bundle) { throw ('Output already exists: ' + $bundle + '. Move or delete it, then build again.') }
New-Item -ItemType Directory -Path $bundle | Out-Null
$application = New-Item -ItemType Directory -Path (Join-Path $bundle 'application')
Copy-Item $stage $application.FullName -Recurse
Remove-Item -LiteralPath $stageRoot -Recurse -Force
if (Get-ChildItem -LiteralPath (Join-Path $application.FullName 'build') -Recurse -Filter '*.map' -File) { throw 'Source maps reached the bundle. Check the staging build.' }
Copy-Item (Join-Path $root 'package.json'),(Join-Path $root 'package-lock.json') $application.FullName
# The Visilant root certificate (public, no key) that gateway certificates are checked against.
Copy-Item (Join-Path $root 'tls') (Join-Path $application.FullName 'tls') -Recurse
Push-Location $application.FullName
try {
    & npm.cmd ci --omit=dev
    if ($LASTEXITCODE -ne 0) { throw 'Windows production dependency installation failed.' }
    & $node (Join-Path $PSScriptRoot 'verify-runtime.cjs') (Join-Path $application.FullName 'node_modules\better-sqlite3')
    if ($LASTEXITCODE -ne 0) { throw 'Windows SQLite native runtime check failed.' }
} finally { Pop-Location }
$runtime = New-Item -ItemType Directory -Path (Join-Path $bundle 'runtime')
Copy-Item $node (Join-Path $runtime.FullName 'node.exe')
Copy-Item $dcmtk (Join-Path $runtime.FullName 'dcmtk') -Recurse
Copy-Item $magick (Join-Path $runtime.FullName 'imagemagick') -Recurse
# The Node Windows archive includes LICENSE alongside node.exe. Do not silently omit it.
$nodeLicense = Join-Path (Split-Path $node -Parent) 'LICENSE'
if (-not (Test-Path $nodeLicense)) { throw 'Use the official Node Windows archive and retain its LICENSE alongside node.exe.' }
Copy-Item $nodeLicense (Join-Path $runtime.FullName 'NODE-LICENSE')
Copy-Item (Join-Path $PSScriptRoot 'install.ps1'),(Join-Path $PSScriptRoot 'run.ps1'),(Join-Path $PSScriptRoot 'firewall.ps1'),(Join-Path $PSScriptRoot 'Gateway.cmd'),(Join-Path $PSScriptRoot 'verify-runtime.cjs'),(Join-Path $PSScriptRoot 'uninstall.ps1'),(Join-Path $PSScriptRoot 'uninstall.sh') $bundle
# The installer's steps; gateway.iss installs them beside run.ps1. firewall-sync.ps1 is run by
# Gateway Setup after it turns HTTPS on.
Copy-Item (Join-Path $PSScriptRoot 'install-steps.ps1'),(Join-Path $PSScriptRoot 'install-decisions.ps1'),(Join-Path $PSScriptRoot 'release.ps1'),(Join-Path $PSScriptRoot 'firewall-sync.ps1'),(Join-Path $root 'LICENSE') $bundle
# The "Collect support files" desktop shortcut's script, and the functions it shares with
# install-steps.ps1.
Copy-Item (Join-Path $PSScriptRoot 'collect-support.ps1'),(Join-Path $PSScriptRoot 'support-files.ps1') $bundle
# The certificate tool: the gateway's certificate code in one file, with the root inside, run
# by the installer with node.exe before any program file is installed.
& $node (Join-Path $PSScriptRoot 'build-certificate-tool.cjs') (Join-Path $bundle 'certificate-tool.cjs')
if ($LASTEXITCODE -ne 0) { throw 'The certificate tool could not be built.' }
# Its error sentences, as an include for gateway.iss, so the installer shows the same words.
$sentences = Join-Path ([IO.Path]::GetTempPath()) ('certificate-sentences-' + [guid]::NewGuid() + '.iss')
$sentenceText = (& $node (Join-Path $bundle 'certificate-tool.cjs') sentences) -join "`r`n"
if ($LASTEXITCODE -ne 0 -or -not $sentenceText) { throw 'The certificate tool did not print its sentences.' }
[IO.File]::WriteAllText($sentences, $sentenceText + "`r`n", (New-Object Text.UTF8Encoding $true))
Copy-Item (Join-Path $root 'docs/windows-gateway.md') (Join-Path $bundle 'README.md')
# The Visilant icon for the Apps & Features entry and the Gateway Setup desktop shortcut.
Copy-Item (Join-Path $PSScriptRoot 'branding\visilant.ico') $bundle
$manifest = [ordered]@{ version=1; release=$release.Name; release_number=$release.Number; build_id=$release.BuildId; source_commit=(& git rev-parse HEAD); working_tree_dirty=([bool](& git status --porcelain -- .)); built_at=(Get-Date).ToUniversalTime().ToString('o'); files=@() }
$manifest.files = @(Get-ChildItem $bundle -File -Recurse | ForEach-Object {
    # size lets the installer find missing or changed program files without hashing them all.
    @{ path=$_.FullName.Substring($bundle.Length + 1); size=$_.Length; sha256=(Get-FileHash $_.FullName -Algorithm SHA256).Hash }
})
$manifest | ConvertTo-Json -Depth 5 | Set-Content (Join-Path $bundle 'manifest.json') -Encoding UTF8
Compress-Archive -LiteralPath $bundle -DestinationPath "$bundle.zip"
(Get-FileHash "$bundle.zip" -Algorithm SHA256).Hash | Set-Content "$bundle.zip.sha256"
# The installer, from the same staged bundle.
$isRelease = '0'
if ($release.IsRelease) { $isRelease = '1' }
$outputParent = Split-Path $bundle -Parent
$installerName = 'InSight-Gateway-Setup-' + $release.Name
if (-not $release.IsRelease) { $installerName += '-' + $stamp }
& $InnoSetupCompiler /Q ('/DAppRelease=' + $release.Name) ('/DAppNumber=' + $release.Number) ('/DAppVersion=' + $release.Version) ('/DAppIsRelease=' + $isRelease) ('/DAppCommit=' + $release.Commit) ('/DStage=' + $bundle) ('/DOutputDir=' + $outputParent) ('/DOutputName=' + $installerName) ('/DCertificateSentences=' + $sentences) (Join-Path $PSScriptRoot 'gateway.iss')
$compiled = $LASTEXITCODE
Remove-Item -LiteralPath $sentences -Force -ErrorAction SilentlyContinue
if ($compiled -ne 0) { throw 'Inno Setup could not compile the installer. Run ISCC.exe without /Q to see the error.' }
$installer = Join-Path $outputParent ($installerName + '.exe')
if (-not (Test-Path -LiteralPath $installer)) { throw ('Inno Setup did not write ' + $installer + '.') }
(Get-FileHash $installer -Algorithm SHA256).Hash | Set-Content "$installer.sha256"
Write-Host "Ready for transfer: $installer"
Write-Host "Ready for transfer: $bundle.zip"
Write-Host 'Verify redistribution terms for the supplied runtime/tool distributions. Test the ZIP on a clean Windows machine before site delivery.'
