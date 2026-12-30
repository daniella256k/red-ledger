# Makes the key that signs Red Ledger Mobile releases. Run once, yourself.
# keytool asks for a new password; it is not shown, saved or passed on.
$ErrorActionPreference = 'Stop'
$folder = Join-Path $env:USERPROFILE 'red-ledger-signing'
$key = Join-Path $folder 'red-ledger-mobile.p12'
if (Test-Path $key) { Write-Host "There is a key already: $key"; Write-Host 'Nothing was changed.'; exit 1 }
New-Item -ItemType Directory -Force $folder | Out-Null
Write-Host 'Choose a password for the signing key (at least 6 characters; you will not see it as you type).'
& 'C:\Program Files\Android\Android Studio\jbr\bin\keytool.exe' -genkeypair -keystore $key -storetype PKCS12 `
  -alias red-ledger-mobile -keyalg RSA -keysize 4096 -validity 18250 -dname 'CN=Red Ledger'
if ($LASTEXITCODE -ne 0 -or -not (Test-Path $key)) { Write-Host 'No key was made.'; exit 1 }
Write-Host ''
Write-Host "Made $key"
Write-Host 'Back up that file, and keep its password in your password manager.'
Write-Host 'Without both, updates can never be installed over this app. RELEASING.md says where else they may go: only GitHub''s release-signing environment.'
