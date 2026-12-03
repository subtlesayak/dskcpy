param(
    [Parameter(Mandatory)][string] $InstallerDirectory,
    [Parameter(Mandatory)][string] $ResultPath
)

$ErrorActionPreference = 'Stop'
if (-not $IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'Run the installer lifecycle fixture only on a disposable GitHub-hosted Windows runner.'
}

$receipt = Get-Content -LiteralPath (Join-Path $InstallerDirectory 'installer-receipt.json') -Raw | ConvertFrom-Json
$source = (git rev-parse HEAD).Trim()
if ($LASTEXITCODE -ne 0 -or $receipt.sourceCommit -ne $source -or
    $receipt.product -ne 'dskcpy-windows-development-installer' -or
    $receipt.perUser -ne $true -or $receipt.releaseReady -ne $false -or
    $receipt.installer -notmatch '^dskcpy-Host-[0-9A-Za-z.+-]+-development-x64-setup\.exe$') {
    throw 'Expected the current source development-installer receipt.'
}
$installer = (Resolve-Path -LiteralPath (Join-Path $InstallerDirectory $receipt.installer)).Path
if ((Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash -ne $receipt.installerSha256) {
    throw 'Installer digest differs from its build receipt.'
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
$verify = Join-Path $PSScriptRoot '..\verify-bundle.mjs'
$marker = Join-Path $profile 'installer-fixture.txt'
$markerValue = [Guid]::NewGuid().ToString('N')
$fixtureProfileCreated = $false

function Invoke-Installer([string] $Executable, [string] $Arguments) {
    $process = Start-Process -FilePath $Executable -ArgumentList $Arguments -Wait -PassThru
    if ($process.ExitCode -ne 0) {
        throw "Installer lifecycle command exited with code $($process.ExitCode)."
    }
}

function Assert-Installed {
    if (-not (Test-Path -LiteralPath $executable -PathType Leaf) -or -not (Test-Path -LiteralPath $uninstaller -PathType Leaf)) {
        throw 'Expected the host and uninstaller inside the fixture installation.'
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
    & node $verify (Join-Path $installation 'resources') | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw 'The installed runtime did not pass packaged-payload verification.'
    }
}

try {
    # NSIS requires an unquoted absolute /D value as the final argument.
    Invoke-Installer $installer "/S /D=$installation"
    Assert-Installed

    New-Item -ItemType Directory -Path $profile | Out-Null
    $fixtureProfileCreated = $true
    Set-Content -LiteralPath $marker -Value $markerValue -NoNewline
    Invoke-Installer $installer "/S /D=$installation"
    Assert-Installed
    if ((Get-Content -LiteralPath $marker -Raw) -ne $markerValue) {
        throw 'Reinstall did not retain the fixture profile.'
    }

    Invoke-Installer $uninstaller '/currentuser /S'
    if ((Test-Path -LiteralPath $installation) -or
        @(Get-HostRegistration (@($userRoot) + $machineRoots)).Count -ne 0 -or
        @($shortcuts | Where-Object { Test-Path -LiteralPath $_ }).Count -ne 0) {
        throw 'Uninstall left the app directory, registry entry or shortcuts.'
    }
    if ((Get-Content -LiteralPath $marker -Raw) -ne $markerValue) {
        throw 'Uninstall did not retain the fixture profile.'
    }

    [ordered]@{
        sourceCommit = $source
        installerSha256 = $receipt.installerSha256
        windowsRunner = 'github-hosted'
        cleanPerUserInstall = $true
        installedPayloadVerified = $true
        sameVersionReinstall = $true
        profileRetainedAfterReinstall = $true
        uninstallRemovedAppAndRegistration = $true
        profileRetainedAfterUninstall = $true
        crossVersionUpgradeTested = $false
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
