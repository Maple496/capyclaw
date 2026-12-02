$ErrorActionPreference = 'Continue'
$log = '<LOCAL_PATH>'
function L($m) { Add-Content -LiteralPath $log -Value ("[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $m) }
L 'script start; waiting 12s for agent turn to finish'
Start-Sleep -Seconds 12
L 'killing GUI tree + tailcat'
taskkill /IM "DeepSeek Harness.exe" /T /F 2>&1 | Out-Null
taskkill /IM dsh-tailcat-host.exe /F 2>&1 | Out-Null
Start-Sleep -Seconds 3
$prof = '<LOCAL_PATH>'
$ig = Join-Path $prof 'node_modules\.ignored'
$d = Get-ChildItem $ig -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -like 'dsh-mobile-tailcat-win32-x64_tmp_*' }
$ok = 0; $fail = 0
foreach ($x in $d) { try { Remove-Item -LiteralPath $x.FullName -Recurse -Force -ErrorAction Stop; $ok++ } catch { $fail++ } }
L "tmp removed=$ok fail=$fail"
$loc = Join-Path $prof 'node_modules\@local'
$locals = @()
if (Test-Path $loc) { Get-ChildItem $loc -Force | Where-Object { $_.LinkType } | ForEach-Object { $locals += [pscustomobject]@{ Name = $_.Name; Target = $_.Target[0] } } }
L "local symlinks snapshot=$($locals.Count)"
$node = '<LOCAL_PATH>'
$pnpm = '<LOCAL_PATH>'
L 'pnpm install start'
& $node $pnpm install -C $prof *>> $log
L "pnpm exit=$LASTEXITCODE"
foreach ($s in $locals) { $p = Join-Path $loc $s.Name; if (-not (Test-Path $p)) { New-Item -ItemType SymbolicLink -Path $p -Target $s.Target -Force | Out-Null; L "restored $($s.Name)" } }
L 'restarting GUI'
Start-Process '<LOCAL_PATH> Harness\DeepSeek Harness.exe'
schtasks /delete /tn "TailcatUnlockOnce" /f 2>&1 | Out-Null
L 'done'
