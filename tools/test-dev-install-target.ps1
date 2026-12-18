$ErrorActionPreference = 'Stop'
$root = Join-Path ([System.IO.Path]::GetTempPath()) ('promptfuel-install-test-' + [guid]::NewGuid())
$oldPath = $env:PATH
$oldLog = $env:PROMPTFUEL_TEST_INSTALL_LOG
try {
    $toolDir = Join-Path $root 'tools'
    $bin = Join-Path $root 'bin'
    $data = Join-Path $root 'user data'
    $extensions = Join-Path $root 'extension data'
    New-Item -ItemType Directory -Path $toolDir, $bin, $data, $extensions, (Join-Path $root 'node_modules') | Out-Null
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'dev-validate-install.ps1') -Destination $toolDir
    Set-Content -LiteralPath (Join-Path $root 'package.json') -Value '{"name":"synthetic","version":"1.0.0"}'
    Set-Content -LiteralPath (Join-Path $bin 'npm.cmd') -Value '@exit /b 0'
    Set-Content -LiteralPath (Join-Path $bin 'npx.cmd') -Value '@exit /b 0'
    Set-Content -LiteralPath (Join-Path $bin 'code.cmd') -Value '@echo %* > "%PROMPTFUEL_TEST_INSTALL_LOG%"'
    $env:PATH = "$bin;$oldPath"
    $env:PROMPTFUEL_TEST_INSTALL_LOG = Join-Path $root 'invocation.txt'
    $script = Join-Path $toolDir 'dev-validate-install.ps1'
    & powershell -NoProfile -File $script -SkipCompile -SkipSmoke | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Default invocation failed' }
    $default = Get-Content -Raw -LiteralPath $env:PROMPTFUEL_TEST_INSTALL_LOG
    if ($default -match '--user-data-dir|--extensions-dir' -or $default -notmatch '--install-extension') { throw 'Default arguments incorrect' }
    & powershell -NoProfile -File $script -SkipCompile -SkipSmoke -UserDataDir $data -ExtensionsDir $extensions | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Isolated invocation failed' }
    $isolated = Get-Content -Raw -LiteralPath $env:PROMPTFUEL_TEST_INSTALL_LOG
    if (-not $isolated.Contains('--user-data-dir "' + $data + '"') -or -not $isolated.Contains('--extensions-dir "' + $extensions + '"')) { throw 'Isolated arguments incorrect' }
    Remove-Item -LiteralPath $env:PROMPTFUEL_TEST_INSTALL_LOG
    $ErrorActionPreference = 'Continue'
    & powershell -NoProfile -File $script -SkipCompile -SkipSmoke -UserDataDir (Join-Path $root 'missing') -ExtensionsDir $extensions 2>$null | Out-Null
    $ErrorActionPreference = 'Stop'
    if ($LASTEXITCODE -eq 0 -or (Test-Path -LiteralPath $env:PROMPTFUEL_TEST_INSTALL_LOG)) { throw 'Invalid target did not fail closed' }
    Write-Host 'PASS: synthetic development installation targets'
} finally {
    $env:PATH = $oldPath
    $env:PROMPTFUEL_TEST_INSTALL_LOG = $oldLog
    if (Test-Path -LiteralPath $root) {
        $resolvedRoot = (Resolve-Path -LiteralPath $root).ProviderPath
        $expectedParent = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd('\')
        if ([System.IO.Path]::GetDirectoryName($resolvedRoot) -ne $expectedParent -or -not [System.IO.Path]::GetFileName($resolvedRoot).StartsWith('promptfuel-install-test-')) {
            throw 'Refusing to remove an unexpected test directory.'
        }
        Remove-Item -LiteralPath $resolvedRoot -Recurse -Force
    }
}
