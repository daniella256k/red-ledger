# Signs the release APK made by "npm run release:build". Run it yourself: it asks for the signing key's password.
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$java = 'C:\Program Files\Android\Android Studio\jbr\bin\java.exe'
$key = Join-Path $env:USERPROFILE 'red-ledger-signing\red-ledger-mobile.p12'
$signer = Join-Path $env:LOCALAPPDATA 'Android\Sdk\build-tools\37.0.0\lib\apksigner.jar'
$unsigned = Join-Path $root 'android\app\build\outputs\apk\release\app-release-unsigned.apk'
$version = (Get-Content -Raw (Join-Path $root 'package.json') | ConvertFrom-Json).version
$name = "Red-Ledger-Mobile-$version-arm64.apk"
$out = Join-Path $root 'release'
$apk = Join-Path $out $name

if (-not (Test-Path $key)) { Write-Host 'There is no signing key yet. Run scripts\make-key.ps1 first.'; exit 1 }
if (-not (Test-Path $unsigned)) { Write-Host 'There is no release build yet. Run: npm run release:build'; exit 1 }
New-Item -ItemType Directory -Force $out | Out-Null

# Nothing in a public app should name this PC's user folder.
Add-Type -AssemblyName System.IO.Compression.FileSystem
$latin = [Text.Encoding]::GetEncoding(28591)
$private = @($env:USERPROFILE, $env:USERPROFILE.Replace('\', '/'), $env:USERPROFILE.Replace('\', '\\'))
$zip = [IO.Compression.ZipFile]::OpenRead($unsigned)
$found = @()
try {
  foreach ($entry in $zip.Entries) {
    $reader = New-Object IO.StreamReader($entry.Open(), $latin)
    $text = $reader.ReadToEnd()
    $reader.Dispose()
    foreach ($word in $private) { if ($text.IndexOf($word, [StringComparison]::OrdinalIgnoreCase) -ge 0) { $found += $entry.FullName; break } }
  }
} finally { $zip.Dispose() }
if ($found.Count -gt 0) { Write-Host "Not signed. This PC's user folder is named in: $($found -join ', ')"; exit 1 }
Write-Host 'No private folder names in the app.'

# PowerShell can take a printed warning for a failure; the exit codes below decide.
$ErrorActionPreference = 'Continue'
& $java --enable-native-access=ALL-UNNAMED -jar $signer sign --ks $key --ks-type PKCS12 --ks-key-alias red-ledger-mobile --v1-signing-enabled false --v2-signing-enabled true --v3-signing-enabled true --v4-signing-enabled false --out $apk $unsigned
if ($LASTEXITCODE -ne 0) { Write-Host 'The app was not signed.'; exit 1 }
& $java --enable-native-access=ALL-UNNAMED -jar $signer verify --print-certs $apk
if ($LASTEXITCODE -ne 0) { Write-Host 'The signature did not check out.'; exit 1 }

$hash = (Get-FileHash $apk -Algorithm SHA256).Hash.ToLower()
[IO.File]::WriteAllText((Join-Path $out 'SHA256SUMS.txt'), "$hash  $name`n")
Copy-Item (Join-Path $root 'dist\www\licenses.txt') (Join-Path $out 'LICENSES.txt') -Force
Write-Host ''
Write-Host "Signed: $apk"
