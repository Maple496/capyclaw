$ErrorActionPreference = 'Continue'
$log = '<LOCAL_PATH>'
function L($m) { Add-Content -LiteralPath $log -Value ("[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $m) }
L 'script start; waiting 10s for agent turn to finish'
Start-Sleep -Seconds 10
L 'killing GUI tree + tailcat (frees DDA capture slot, stops production agent)'
taskkill /IM "DeepSeek Harness.exe" /T /F 2>&1 | Out-Null
taskkill /IM dsh-tailcat-host.exe /F 2>&1 | Out-Null
Start-Sleep -Seconds 3
$env:RSP_PS = 'powershell'
$env:PATH = '<LOCAL_PATH>' + $env:PATH
$node = '<LOCAL_PATH>'
$root = '<LOCAL_PATH>'
L 'bench-with-cpu start (isolated NEW-code agent on 8766, no production contention)'
Push-Location $root
& $node scripts/bench-with-cpu.mjs --seconds 12 --clicks 10 --stability 20 *>> $log
L "bench exit=$LASTEXITCODE"
Pop-Location
L 'relaunching GUI (loads new capture + workbench ESM)'
Start-Process '<LOCAL_PATH> Harness\DeepSeek Harness.exe'
schtasks /delete /tn "RspNewcodeBenchOnce" /f 2>&1 | Out-Null
L 'done'