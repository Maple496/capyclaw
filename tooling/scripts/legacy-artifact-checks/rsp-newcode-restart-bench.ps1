$ErrorActionPreference = 'Continue'
# 仓库根：本脚本位于 tooling/scripts/legacy-artifact-checks/，上三级即仓库根。
$repo = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))
$log = Join-Path $repo 'artifacts\rsp-newcode.log'
function L($m) { Add-Content -LiteralPath $log -Value ("[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $m) }
L 'script start; waiting 10s for agent turn to finish'
Start-Sleep -Seconds 10
L 'killing GUI tree + tailcat (frees DDA capture slot, stops production agent)'
taskkill /IM "DeepSeek Harness.exe" /T /F 2>&1 | Out-Null
taskkill /IM dsh-tailcat-host.exe /F 2>&1 | Out-Null
Start-Sleep -Seconds 3
$env:RSP_PS = 'powershell'
$env:PATH = "$(Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Links');$env:PATH"
$dshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
$node = Join-Path $dshHome 'dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
# 旧布局（A\projects\rsp-agent-win）已随 8e186da 重构删除；保留原相对位置，仅作历史参考。
$root = Join-Path $repo 'A\projects\rsp-agent-win'
L 'bench-with-cpu start (isolated NEW-code agent on 8766, no production contention)'
Push-Location $root
& $node scripts/bench-with-cpu.mjs --seconds 12 --clicks 10 --stability 20 *>> $log
L "bench exit=$LASTEXITCODE"
Pop-Location
L 'relaunching GUI (loads new capture + workbench ESM)'
Start-Process (Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\DeepSeek Harness.exe')
schtasks /delete /tn "RspNewcodeBenchOnce" /f 2>&1 | Out-Null
L 'done'
