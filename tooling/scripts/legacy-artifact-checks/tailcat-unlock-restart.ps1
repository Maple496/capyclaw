$ErrorActionPreference = 'Continue'
# 仓库根：本脚本位于 tooling/scripts/legacy-artifact-checks/，上三级即仓库根。
$repo = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))
$log = Join-Path $repo 'artifacts\tailcat-unlock.log'
function L($m) { Add-Content -LiteralPath $log -Value ("[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $m) }
L 'script start; waiting 12s for agent turn to finish'
Start-Sleep -Seconds 12
L 'killing GUI tree + tailcat'
taskkill /IM "DeepSeek Harness.exe" /T /F 2>&1 | Out-Null
taskkill /IM dsh-tailcat-host.exe /F 2>&1 | Out-Null
Start-Sleep -Seconds 3
$dshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
$prof = if ($env:DSH_PROFILE_DIR) { $env:DSH_PROFILE_DIR } else { Join-Path $dshHome 'profiles\desktop' }
$ig = Join-Path $prof 'node_modules\.ignored'
$d = Get-ChildItem $ig -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -like 'dsh-mobile-tailcat-win32-x64_tmp_*' }
$ok = 0; $fail = 0
foreach ($x in $d) { try { Remove-Item -LiteralPath $x.FullName -Recurse -Force -ErrorAction Stop; $ok++ } catch { $fail++ } }
L "tmp removed=$ok fail=$fail"
$loc = Join-Path $prof 'node_modules\@local'
$locals = @()
if (Test-Path $loc) { Get-ChildItem $loc -Force | Where-Object { $_.LinkType } | ForEach-Object { $locals += [pscustomobject]@{ Name = $_.Name; Target = $_.Target[0] } } }
L "local symlinks snapshot=$($locals.Count)"
$node = Join-Path $dshHome 'dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
$pnpm = Join-Path $dshHome 'dsh-runtimes\dsh-primary-runtime\dependencies\pnpm\bin\pnpm.mjs'
L 'pnpm install start'
& $node $pnpm install -C $prof *>> $log
L "pnpm exit=$LASTEXITCODE"
foreach ($s in $locals) { $p = Join-Path $loc $s.Name; if (-not (Test-Path $p)) { New-Item -ItemType SymbolicLink -Path $p -Target $s.Target -Force | Out-Null; L "restored $($s.Name)" } }
L 'restarting GUI'
Start-Process (Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\DeepSeek Harness.exe')
schtasks /delete /tn "TailcatUnlockOnce" /f 2>&1 | Out-Null
L 'done'
