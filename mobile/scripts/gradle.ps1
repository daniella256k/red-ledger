# Runs Gradle with Android Studio's Java, keeping its downloads inside this folder.
$env:JAVA_HOME = 'C:\Program Files\Android\Android Studio\jbr'
$env:GRADLE_USER_HOME = Join-Path $PSScriptRoot '..\.gradle-home'
& (Join-Path $PSScriptRoot '..\android\gradlew.bat') -p (Join-Path $PSScriptRoot '..\android') --console=plain @args
exit $LASTEXITCODE
