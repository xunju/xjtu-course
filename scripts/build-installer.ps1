param([string]$Iscc = '')
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$previousCompiler = $env:INNO_SETUP_ISCC
try {
  if ($Iscc) {
    $resolvedCompiler = Get-Command $Iscc -ErrorAction SilentlyContinue
    $env:INNO_SETUP_ISCC = if ($resolvedCompiler) { $resolvedCompiler.Source } else { (Resolve-Path -LiteralPath $Iscc).Path }
  }
  Push-Location -LiteralPath $root
  try { npm run desktop:package; $buildExitCode = $LASTEXITCODE } finally { Pop-Location }
  exit $buildExitCode
} finally { $env:INNO_SETUP_ISCC = $previousCompiler }
