# 诊断“没有找到 XJTU CDP 页面”问题：收集进程、端口、调试页面和任务日志。
# 输出写到 E:\大三上\思源\cdp-diagnose.txt。不收集密码、Cookie 或 API Key；页面 URL 会去掉查询参数。
$ErrorActionPreference = 'Continue'
$out = Join-Path (Split-Path (Split-Path $PSScriptRoot -Parent) -Parent) 'cdp-diagnose.txt'
$lines = New-Object System.Collections.Generic.List[string]
function Add($text) { $lines.Add([string]$text) }
function Section($title) { Add ''; Add "==== $title ====" }
function CleanUrl($url) { try { $u = [Uri]$url; return "$($u.Scheme)://$($u.Host)$($u.AbsolutePath)$($u.Fragment)" } catch { return [string]$url } }

Add "time: $(Get-Date -Format o)"
Section 'processes'
Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'XJTU|electron|node|msedge|chrome' } |
  ForEach-Object {
    $cmd = (([string]$_.CommandLine) -replace '\s+', ' ') -replace '(?i)(password|token|key)=\S+', '$1=***'
    if ($cmd.Length -gt 300) { $cmd = $cmd.Substring(0, 300) }
    Add ("{0} pid={1} parent={2} path={3} cmd={4}" -f $_.Name, $_.ProcessId, $_.ParentProcessId, $_.ExecutablePath, $cmd)
  }

Section 'ports'
netstat -ano | Select-String ':93(4[4-9]|5[0-9]|6[0-3]) |:9333 |:8765 ' | ForEach-Object { Add $_.Line.Trim() }

$backendCdp = $null
try { $backendCdp = [int](Invoke-RestMethod 'http://127.0.0.1:8765/health' -TimeoutSec 3).cdpPort } catch { }
Add "backend cdpPort: $backendCdp"
foreach ($port in (@($backendCdp, 9344, 9333) | Where-Object { $_ } | Select-Object -Unique)) {
  Section "cdp $port /json/version"
  try { Add ((Invoke-RestMethod "http://127.0.0.1:$port/json/version" -TimeoutSec 3) | ConvertTo-Json -Compress) } catch { Add "ERROR $($_.Exception.Message)" }
  Section "cdp $port /json/list"
  try { (Invoke-RestMethod "http://127.0.0.1:$port/json/list" -TimeoutSec 3) | ForEach-Object { Add ("type={0} ws={1} title={2} url={3}" -f $_.type, [bool]$_.webSocketDebuggerUrl, $_.title, (CleanUrl $_.url)) } } catch { Add "ERROR $($_.Exception.Message)" }
}

Section 'backend 8765 /health'
try { Add ((Invoke-RestMethod 'http://127.0.0.1:8765/health' -TimeoutSec 3) | ConvertTo-Json -Compress) } catch { Add "ERROR $($_.Exception.Message)" }

foreach ($name in 'dsh-video-storyboard', 'XJTU Course PDF') {
  $data = Join-Path $env:APPDATA "$name\data"
  Section "data dir $data"
  if (-not (Test-Path $data)) { Add 'missing'; continue }
  Get-ChildItem $data | ForEach-Object { Add ("{0} {1} {2}" -f $_.Name, $_.Length, $_.LastWriteTime) }
  $jobs = Join-Path $data 'jobs.json'
  if (Test-Path $jobs) {
    try {
      $parsed = Get-Content $jobs -Raw -Encoding UTF8 | ConvertFrom-Json
      foreach ($job in ($parsed.jobs | Select-Object -Last 3)) {
        Add "-- job $($job.id) status=$($job.status) created=$($job.createdAt) mode=$($job.request.mode) course=$($job.request.courseId) lesson=$($job.request.lessonId) exit=$($job.exitCode)"
        Add "   pageUrl=$(CleanUrl $job.request.page.url) selected=$($job.request.selectedLessonIds -join ',')"
        Add "   error=$($job.error)"
        foreach ($log in ($job.logs | Select-Object -Last 15)) { Add "   log: $log" }
      }
    } catch { Add "jobs.json parse error: $($_.Exception.Message)" }
  }
}

$lines | Set-Content -Path $out -Encoding UTF8
Write-Host "诊断已写入 $out"
