param(
  [string]$Output = (Join-Path (Split-Path -Parent $PSScriptRoot) 'runtime'),
  [string]$Node = '',
  [string]$Python = '',
  [string]$PythonVersion = '3.12.7',
  [string]$PythonPackages = (Join-Path (Split-Path -Parent $PSScriptRoot) '.ocr-venv\Lib\site-packages'),
  [string]$FfmpegBin = ''
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (-not $Node) { $Node = (Get-Command node -ErrorAction Stop).Source }
if (-not $FfmpegBin) {
  $ffmpeg = (Get-Command ffmpeg -ErrorAction Stop).Source
  $FfmpegBin = Split-Path -Parent $ffmpeg
}
foreach ($path in @($Node, $FfmpegBin, $PythonPackages)) { if (-not (Test-Path -LiteralPath $path)) { throw "路径不存在：$path" } }
New-Item -ItemType Directory -Force -Path $Output, (Join-Path $Output 'python-base'), (Join-Path $Output 'python-packages'), (Join-Path $Output 'ffmpeg\bin') | Out-Null
Copy-Item -LiteralPath $Node -Destination (Join-Path $Output 'node.exe') -Force
$pythonBase = Join-Path $Output 'python-base'
if (-not $Python) {
  # Official embedded CPython is self contained; copying a Conda interpreter
  # omits native DLLs and can accidentally depend on the developer's machine.
  $archive = Join-Path $root ".tmp\python-$PythonVersion-embed-amd64.zip"
  New-Item -ItemType Directory -Force (Split-Path -Parent $archive) | Out-Null
  if (-not (Test-Path -LiteralPath $archive)) {
    Invoke-WebRequest -Uri "https://www.python.org/ftp/python/$PythonVersion/python-$PythonVersion-embed-amd64.zip" -OutFile $archive
  }
  if ($PythonVersion -eq '3.12.7' -and (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne '0D57BB6CB078B74D23DBFE91F77D6780D45BED328911609F1F7EE2BA1606BF44') { throw 'Python archive SHA256 mismatch' }
  if (Get-ChildItem -LiteralPath $pythonBase -Force) {
    $backup = Join-Path $root ('.tmp\python-base-' + [guid]::NewGuid().ToString('N'))
    Move-Item -LiteralPath $pythonBase -Destination $backup
  }
  Expand-Archive -LiteralPath $archive -DestinationPath $pythonBase -Force
  $pth = Get-ChildItem -LiteralPath $pythonBase -Filter '*._pth' | Select-Object -First 1
  $zip = Get-ChildItem -LiteralPath $pythonBase -Filter 'python*.zip' | Select-Object -First 1
  Set-Content -LiteralPath $pth.FullName -Value @($zip.Name, '.', '../python-packages') -Encoding ascii
} else {
  $pythonHome = Split-Path -Parent (Resolve-Path -LiteralPath $Python).Path
  if (Test-Path -LiteralPath (Join-Path $pythonHome 'conda-meta')) { throw 'Conda Python is not a portable runtime; omit -Python to use official embedded CPython' }
  Get-ChildItem -LiteralPath $pythonHome -File -Force | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $pythonBase $_.Name) -Force }
  foreach ($folder in @('DLLs','Lib')) {
    $source = Join-Path $pythonHome $folder
    if (Test-Path -LiteralPath $source) {
      & robocopy $source (Join-Path $pythonBase $folder) /E /XD site-packages __pycache__ /NFL /NDL /NJH /NJS /NP | Out-Null
      if ($LASTEXITCODE -ge 8) { throw "复制 Python $folder 失败（robocopy $LASTEXITCODE）" }
    }
  }
}
$packageDestination = Join-Path $Output 'python-packages'
# Mirroring a verified, dedicated output directory also makes repeated prepares
# idempotent. Copy-Item into existing package directories nests cv2/cv2 etc.
$resolvedOutput = [IO.Path]::GetFullPath($Output).TrimEnd('\')
$resolvedPackages = [IO.Path]::GetFullPath($packageDestination)
if ($resolvedPackages -ne (Join-Path $resolvedOutput 'python-packages') -or $resolvedPackages -eq [IO.Path]::GetFullPath($PythonPackages)) { throw 'Unsafe runtime package destination' }
& robocopy $PythonPackages $resolvedPackages /MIR /XD __pycache__ pip /XF *.pyc /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "复制 OCR packages 失败（robocopy $LASTEXITCODE）" }
Get-ChildItem -LiteralPath $FfmpegBin -File | Copy-Item -Destination (Join-Path $Output 'ffmpeg\bin') -Force
$fontTag = 'Sans2.004'
$fontOrigin = "https://raw.githubusercontent.com/notofonts/noto-cjk/$fontTag"
$fontFiles = @(
  @{ Name = 'NotoSansCJKsc-Regular.otf'; Path = 'Sans/OTF/SimplifiedChinese/NotoSansCJKsc-Regular.otf'; SHA256 = '2C76254F6FC379FDDFCE0A7E84FB5385BB135D3E399294F6EEB6680D0365B74B' },
  @{ Name = 'NotoSansCJK-OFL.txt'; Path = 'LICENSE'; SHA256 = '6A73F9541C2DE74158C0E7CF6B0A58EF774F5A780BF191F2D7EC9CC53EFE2BF2' }
)
$fontDir = Join-Path $Output 'fonts'
New-Item -ItemType Directory -Force (Join-Path $root '.tmp'), $fontDir | Out-Null
foreach ($entry in $fontFiles) {
  $asset = Join-Path (Join-Path $root '.tmp') $entry.Name
  if (-not (Test-Path -LiteralPath $asset)) {
    Invoke-WebRequest -UseBasicParsing -Uri "$fontOrigin/$($entry.Path)" -OutFile $asset -TimeoutSec 300
  }
  if ((Get-FileHash -LiteralPath $asset -Algorithm SHA256).Hash -ne $entry.SHA256) { throw "Font asset SHA256 mismatch: $asset" }
  Copy-Item -LiteralPath $asset -Destination (Join-Path $fontDir $entry.Name) -Force
}
Write-Output "Prepared runtime under $Output"
Write-Output 'OCR models are bundled inside python-packages/rapidocr/models; preserve the included third-party license files.'
