param(
    [Parameter(Mandatory)][string] $InstallerDirectory,
    [Parameter(Mandatory)][string] $ResultPath,
    [ValidatePattern('^[a-f0-9]{40}$')][string] $ExpectedCandidateSource,
    [string] $CandidateVerifier,
    [string] $BaselineInstallerDirectory,
    [ValidatePattern('^[a-f0-9]{40}$')][string] $ExpectedBaselineSource,
    [string] $BaselineVerifier
)

$ErrorActionPreference = 'Stop'
if (-not $IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'Run the installer lifecycle fixture only on a disposable GitHub-hosted Windows runner.'
}

function Read-Installer([string] $Directory, [string] $Source) {
    $receipt = Get-Content -LiteralPath (Join-Path $Directory 'installer-receipt.json') -Raw | ConvertFrom-Json
    if ($receipt.sourceCommit -ne $Source -or
        $receipt.product -ne 'dskcpy-windows-development-installer' -or
        $receipt.perUser -ne $true -or $receipt.releaseReady -ne $false -or
        $receipt.installer -notmatch '^dskcpy-Host-(?<version>[0-9A-Za-z.+-]+)-development-x64-setup\.exe$') {
        throw 'Expected an identified per-user development-installer receipt.'
    }
    $version = [System.Management.Automation.SemanticVersion]::new($Matches.version)
    $file = (Resolve-Path -LiteralPath (Join-Path $Directory $receipt.installer)).Path
    if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $receipt.installerSha256) {
        throw 'Installer digest differs from its build receipt.'
    }
    [pscustomobject]@{ File = $file; Version = $version; Source = $Source; Sha256 = $receipt.installerSha256 }
}

function Resolve-SourceVerifier([string] $Verifier, [string] $Source) {
    $file = (Resolve-Path -LiteralPath $Verifier).Path
    $verifierSource = git -C (Split-Path -Parent $file) rev-parse HEAD
    if ($LASTEXITCODE -ne 0 -or $verifierSource -ne $Source) {
        throw 'The bundle verifier must come from the exact installer source.'
    }
    $file
}

if ([bool] $BaselineInstallerDirectory -ne [bool] $ExpectedBaselineSource -or
    [bool] $BaselineInstallerDirectory -ne [bool] $BaselineVerifier) {
    throw 'Supply the baseline installer directory, exact source and matching bundle verifier together.'
}
if ([bool] $ExpectedCandidateSource -ne [bool] $CandidateVerifier) {
    throw 'Supply an external candidate source and matching bundle verifier together.'
}
if (!$ExpectedCandidateSource) {
    $ExpectedCandidateSource = git rev-parse HEAD
    if ($LASTEXITCODE -ne 0) {
        throw 'Could not identify the current installer source.'
    }
    $CandidateVerifier = Join-Path $PSScriptRoot '..\verify-bundle.mjs'
}
$CandidateVerifier = Resolve-SourceVerifier $CandidateVerifier $ExpectedCandidateSource
$candidate = Read-Installer $InstallerDirectory $ExpectedCandidateSource
$baseline = $null
if ($BaselineInstallerDirectory) {
    $baseline = Read-Installer $BaselineInstallerDirectory $ExpectedBaselineSource
    if ($baseline.Source -eq $candidate.Source -or $baseline.Version.CompareTo($candidate.Version) -ge 0) {
        throw 'The baseline must have a different source and an older version than the candidate.'
    }
    $BaselineVerifier = Resolve-SourceVerifier $BaselineVerifier $baseline.Source
}

$uninstallRoot = 'Software\Microsoft\Windows\CurrentVersion\Uninstall'
$userRoot = "HKCU:\$uninstallRoot"
$machineRoots = @("HKLM:\$uninstallRoot", "HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall")
$profile = Join-Path $env:APPDATA 'dskcpy Host'
$shortcuts = @(
    (Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'dskcpy Host.lnk')
    (Join-Path ([Environment]::GetFolderPath('Programs')) 'dskcpy Host.lnk')
)
function Get-HostRegistration([string[]] $Roots) {
    foreach ($root in $Roots) {
        if (Test-Path -LiteralPath $root) {
            Get-ChildItem -LiteralPath $root |
                ForEach-Object { Get-ItemProperty -LiteralPath $_.PSPath } |
                Where-Object { $_.DisplayName -like 'dskcpy Host*' }
        }
    }
}

if (@(Get-HostRegistration (@($userRoot) + $machineRoots)).Count -ne 0 -or (Test-Path -LiteralPath $profile) -or
    @($shortcuts | Where-Object { Test-Path -LiteralPath $_ }).Count -ne 0 -or (Get-Process -Name 'dskcpy Host' -ErrorAction SilentlyContinue)) {
    throw 'The disposable runner already has dskcpy state.'
}

$scratch = Join-Path $env:RUNNER_TEMP "dskcpy installer test $([Guid]::NewGuid().ToString('N'))"
New-Item -ItemType Directory -Path $scratch | Out-Null
$installation = Join-Path $scratch 'installed app'
$executable = Join-Path $installation 'dskcpy Host.exe'
$uninstaller = Join-Path $installation 'Uninstall dskcpy Host.exe'
$marker = Join-Path $profile 'installer-fixture.txt'
$markerValue = [Guid]::NewGuid().ToString('N')
$fixtureProfileCreated = $false

function Invoke-Installer([string] $Executable, [string] $Arguments) {
    $process = Start-Process -FilePath $Executable -ArgumentList $Arguments -Wait -PassThru
    if ($process.ExitCode -ne 0) {
        throw "Installer lifecycle command exited with code $($process.ExitCode)."
    }
}

function Assert-Installed($Expected, [string] $Verifier) {
    if (-not (Test-Path -LiteralPath $executable -PathType Leaf) -or -not (Test-Path -LiteralPath $uninstaller -PathType Leaf)) {
        throw 'Expected the host and uninstaller inside the fixture installation.'
    }
    $resources = Join-Path $installation 'resources'
    $metadata = Get-Content -LiteralPath (Join-Path $resources 'app\package.json') -Raw | ConvertFrom-Json
    $manifest = Get-Content -LiteralPath (Join-Path $resources 'host\build-manifest.json') -Raw | ConvertFrom-Json
    if ($metadata.version -ne $Expected.Version.ToString() -or $manifest.sourceCommit -ne $Expected.Source) {
        throw 'The installed payload version or source differs from the expected installer.'
    }
    $entries = @(Get-HostRegistration @($userRoot))
    if ($entries.Count -ne 1 -or
        $entries[0].QuietUninstallString -ne ('"{0}" /currentuser /S' -f $uninstaller) -or
        @(Get-HostRegistration $machineRoots).Count -ne 0) {
        throw 'Expected one per-user uninstall entry for the fixture path.'
    }
    $shell = New-Object -ComObject WScript.Shell
    foreach ($shortcut in $shortcuts) {
        if (-not (Test-Path -LiteralPath $shortcut -PathType Leaf) -or $shell.CreateShortcut($shortcut).TargetPath -ne $executable) {
            throw 'Expected both per-user shortcuts to target the fixture executable.'
        }
    }
    if (Get-Process -Name 'dskcpy Host' -ErrorAction SilentlyContinue) {
        throw 'The silent installation launched the host.'
    }
    & node $Verifier $resources | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw 'The installed runtime did not pass packaged-payload verification.'
    }
}

function Remove-FixtureInstallation {
    Invoke-Installer $uninstaller '/currentuser /S'
    if ((Test-Path -LiteralPath $installation) -or
        @(Get-HostRegistration (@($userRoot) + $machineRoots)).Count -ne 0 -or
        @($shortcuts | Where-Object { Test-Path -LiteralPath $_ }).Count -ne 0) {
        throw 'Uninstall left the app directory, registry entry or shortcuts.'
    }
    if ((Get-Content -LiteralPath $marker -Raw) -ne $markerValue) {
        throw 'Uninstall did not retain the fixture profile.'
    }
}

try {
    # NSIS requires an unquoted absolute /D value as the final argument.
    $first = if ($baseline) { $baseline } else { $candidate }
    $firstVerifier = if ($baseline) { $BaselineVerifier } else { $CandidateVerifier }
    Invoke-Installer $first.File "/S /D=$installation"
    Assert-Installed $first $firstVerifier

    New-Item -ItemType Directory -Path $profile | Out-Null
    $fixtureProfileCreated = $true
    Set-Content -LiteralPath $marker -Value $markerValue -NoNewline
    if ($baseline) {
        Invoke-Installer $candidate.File "/S /D=$installation"
        Assert-Installed $candidate $CandidateVerifier
        if ((Get-Content -LiteralPath $marker -Raw) -ne $markerValue) {
            throw 'Cross-version upgrade did not retain the fixture profile.'
        }
    }
    Invoke-Installer $candidate.File "/S /D=$installation"
    Assert-Installed $candidate $CandidateVerifier
    if ((Get-Content -LiteralPath $marker -Raw) -ne $markerValue) {
        throw 'Reinstall did not retain the fixture profile.'
    }

    Remove-FixtureInstallation
    if ($baseline) {
        # Reinstall the older release only after removing the newer app.
        Invoke-Installer $baseline.File "/S /D=$installation"
        Assert-Installed $baseline $BaselineVerifier
        if ((Get-Content -LiteralPath $marker -Raw) -ne $markerValue) {
            throw 'Rollback to the older installer did not retain the fixture profile.'
        }
        Remove-FixtureInstallation
    }

    [ordered]@{
        sourceCommit = $candidate.Source
        installerSha256 = $candidate.Sha256
        candidateVersion = $candidate.Version.ToString()
        baselineSourceCommit = if ($baseline) { $baseline.Source }
        baselineInstallerSha256 = if ($baseline) { $baseline.Sha256 }
        baselineVersion = if ($baseline) { $baseline.Version.ToString() }
        windowsRunner = 'github-hosted'
        cleanPerUserInstall = $true
        installedPayloadVerified = $true
        sameVersionReinstall = $true
        profileRetainedAfterReinstall = $true
        uninstallRemovedAppAndRegistration = $true
        profileRetainedAfterUninstall = $true
        crossVersionUpgradeTested = [bool] $baseline
        profileRetainedAfterCrossVersionUpgrade = [bool] $baseline
        installerRollbackTested = [bool] $baseline
        profileRetainedAfterRollback = [bool] $baseline
        rollbackMethod = if ($baseline) { 'uninstall-then-install-baseline' }
        physicalInstallQualified = $false
    } | ConvertTo-Json | Set-Content -LiteralPath $ResultPath -Encoding utf8
} finally {
    if (Test-Path -LiteralPath $uninstaller -PathType Leaf) {
        try { Invoke-Installer $uninstaller '/currentuser /S' }
        catch { Write-Warning 'The fixture uninstaller did not finish during cleanup.' }
    }
    if ($fixtureProfileCreated -and (Test-Path -LiteralPath $profile)) {
        Remove-Item -LiteralPath $profile -Recurse -Force
    }
    Remove-Item -LiteralPath $scratch -Recurse -Force
}
