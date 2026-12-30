#Requires -Version 7.2
<#
  Run once on a new publisher machine with -Initialize, before the first build.
  For a release, run after producing the three public assets and before uploading.
  Returns the five files to attach. With -DraftNotes, sign first and then stage
  those exact files in a GitHub draft. Never publishes a release or pushes code.
#>
using namespace System.Security.Cryptography
[CmdletBinding(DefaultParameterSetName='Release')]
param(
    [Parameter(ParameterSetName='Setup', Mandatory)][switch]$Initialize,
    [Parameter(ParameterSetName='Release')][string]$ReleaseDir,
    [Parameter(ParameterSetName='Release')][string]$DraftNotes
)
$ErrorActionPreference = 'Stop'
if (!$IsWindows) { throw 'Signing requires the original Windows publisher account.' }
$root = Split-Path -Parent $PSScriptRoot
$publicPath = Join-Path $root 'src-tauri/update-public-key.hex'
$privateDir = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'RustVault-Release'
$privatePath = Join-Path $privateDir 'update-p256.dpapi'
$scope = [DataProtectionScope]::CurrentUser
$format = [DSASignatureFormat]::IeeeP1363FixedFieldConcatenation
$key = [ECDsa]::Create([ECCurve+NamedCurves]::nistP256)
$private = $null
try {
    if ($Initialize) {
        if ([IO.File]::Exists($publicPath) -or [IO.File]::Exists($privatePath)) {
            throw 'Signing identity already exists. Never replace an existing update key.'
        }
        $private = $key.ExportPkcs8PrivateKey()
        $sealed = [ProtectedData]::Protect($private, $null, $scope)
        [void][IO.Directory]::CreateDirectory($privateDir)
        $file = [IO.File]::Open($privatePath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write)
        try { $file.Write($sealed, 0, $sealed.Length) } finally { $file.Dispose() }
    } else {
        $private = [ProtectedData]::Unprotect([IO.File]::ReadAllBytes($privatePath), $null, $scope)
        $used = 0
        $key.ImportPkcs8PrivateKey($private, [ref]$used)
    }
    $point = $key.ExportParameters($false).Q
    $public = [Convert]::ToHexString([byte[]](@(4) + $point.X + $point.Y)).ToLowerInvariant()
    if ($Initialize) {
        [IO.File]::WriteAllText($publicPath, $public + "`n")
        Write-Host 'Initialized the publisher key. Only the public verification key is in the checkout.'
        return
    }
    if ($public -cne [IO.File]::ReadAllText($publicPath).Trim()) {
        throw 'Signing identity does not match this build.'
    }
    $version = (Get-Content -Raw -LiteralPath (Join-Path $root 'src-tauri/tauri.conf.json') | ConvertFrom-Json).version
    if ($version -cnotmatch '^[0-9]+\.[0-9]+\.[0-9]+$') { throw 'Expected a stable release.' }
    if (!$ReleaseDir) { $ReleaseDir = Join-Path $root "target/releases/v$version" }
    $dir = (Get-Item -LiteralPath $ReleaseDir).FullName
    $prefix = "RustVault-$version"
    $files = @("$prefix-source.zip", "$prefix-windows-x64-portable.zip", "$prefix-windows-x64-setup.exe")
    $lines = foreach ($name in $files) {
        $hash = (Get-FileHash -LiteralPath (Join-Path $dir $name) -Algorithm SHA256).Hash.ToLowerInvariant()
        "$hash  $name`n"
    }
    $sums = Join-Path $dir 'SHA256SUMS.txt'
    $bytes = [Text.Encoding]::ASCII.GetBytes(($lines -join ''))
    if ([IO.File]::Exists($sums)) {
        if (![Linq.Enumerable]::SequenceEqual([IO.File]::ReadAllBytes($sums), $bytes)) {
            throw 'Existing checksums disagree with the release files. Check the build before signing.'
        }
    } else {
        [IO.File]::WriteAllBytes($sums, $bytes)
    }
    $sigPath = "$sums.sig"
    $algorithm = [HashAlgorithmName]::SHA256
    if (![IO.File]::Exists($sigPath)) {
        [IO.File]::WriteAllBytes($sigPath, $key.SignData($bytes, $algorithm, $format))
    }
    if (!$key.VerifyData($bytes, [IO.File]::ReadAllBytes($sigPath), $algorithm, $format)) {
        throw 'Update signature did not verify. Nothing should be uploaded.'
    }
    $assets = @($files | ForEach-Object { Join-Path $dir $_ }) + @($sums, $sigPath)
} finally {
    if ($private) { [Array]::Clear($private) }
    $key.Dispose()
}

if ($DraftNotes) {
    $notes = (Get-Item -LiteralPath $DraftNotes -ErrorAction Stop).FullName
    $tag = "v$version"
    $head = git -C $root rev-parse HEAD
    if ($LASTEXITCODE -or !$head) { throw 'Cannot resolve the release commit.' }
    $tagHead = git -C $root rev-parse "$tag^{commit}"
    if ($LASTEXITCODE -or $head -ne $tagHead) { throw 'Check out the tagged commit before preparing a draft.' }
    $repo = 'holydoooge/rust-vault'
    $remote = gh api "repos/$repo/commits/$tag" --jq .sha
    if ($LASTEXITCODE -or $remote -ne $head) { throw 'The remote tag does not match this checkout.' }
    gh release create $tag --repo $repo --draft --verify-tag --target $head --title "RustVault $version" --notes-file $notes @assets
    if ($LASTEXITCODE) { throw 'Could not stage all assets. Check the draft before proceeding.' }
} else {
    $assets
}
