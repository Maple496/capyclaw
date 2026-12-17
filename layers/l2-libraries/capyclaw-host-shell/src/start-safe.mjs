#!/usr/bin/env node
/* 安全启动脚本：自动检测并清理端口占用，然后启动 dsh */
import { exec, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { enforceRunInForeground } from './foreground-guard.mjs';

const execAsync = promisify(exec);

// ========== 前台运行守卫：强制在可见终端中运行 ==========
enforceRunInForeground({
  serviceName: 'DeepSeek Harness',
  strict: true,        // 严格模式：不通过则退出
  allowCI: false,      // 不允许在 CI 环境运行（这是桌面服务）
});

/* 只检查 dsh 自己的上游与代理端口，值与 auth-proxy.mjs 同源（同样读环境变量）。
 * 工作台的端口由基建动态分配、embedded 形态根本不监听端口，所以这里**不列工作台端口**。 */
const UP_PORT = Number(process.env.DSH_UP_PORT) || 3080;
const PROXY_PORT = Number(process.env.DSH_PROXY_PORT) || 3081;
const PORTS_TO_CHECK = [...new Set([UP_PORT, PROXY_PORT])];
/* 允许被清理的占用者身份：dsh 本体或本仓库的 auth-proxy 包装层。 */
const DSHPROC_RE = /(?:@deepseek-ai[\\/]dsh|(?:^|[\s\\/])dsh(?:\.(?:mjs|js|cjs))?(?:\s|$)|deepseek[-_ ]?harness|auth-proxy\.mjs)/i;

async function findProcessOnPort(port) {
  if (process.platform === 'win32') {
    try {
      /* 解析 netstat 行而不是 findstr 子串匹配：`:3080` 会误匹配 `:30800`。 */
      const { stdout } = await execAsync('netstat -ano', { windowsHide: true, timeout: 5000 });
      for (const raw of stdout.split(/\r?\n/)) {
        const parts = raw.trim().split(/\s+/);
        if (parts.length < 5 || parts[0].toUpperCase() !== 'TCP') continue;
        if (!/^LISTENING$/i.test(parts[3])) continue;
        const local = parts[1];
        const idx = local.lastIndexOf(':');
        if (idx <= 0 || Number(local.slice(idx + 1)) !== port) continue;
        const pid = Number(parts[4]);
        if (Number.isInteger(pid) && pid > 0) return pid;
      }
      return null;
    } catch (e) {
      return null; // 端口未被占用
    }
  }

  // macOS/Linux：lsof 优先（macOS 自带），ss 兜底（多数 Linux 发行版自带）
  try {
    const { stdout } = await execAsync(`lsof -nP -iTCP:${port} -sTCP:LISTEN -t`);
    const pid = parseInt(stdout.trim().split('\n')[0], 10);
    if (Number.isFinite(pid) && pid > 0) return pid;
  } catch (e) { /* lsof 缺失或无监听 */ }
  try {
    const { stdout } = await execAsync(`ss -ltnp "sport = :${port}"`);
    const match = stdout.match(/pid=(\d+)/);
    if (match) return parseInt(match[1], 10);
  } catch (e) { /* ss 缺失或无监听 */ }
  return null;
}

/** 取进程命令行用于身份校验；取不到返回空串（视为不可确认，不杀）。 */
async function commandLineOf(pid) {
  try {
    if (process.platform === 'win32') {
      const ps = `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`;
      const { stdout } = await execAsync(
        `powershell.exe -NoProfile -NonInteractive -Command "${ps}"`,
        { windowsHide: true, timeout: 8000 },
      );
      return String(stdout || '').trim();
    }
    const { stdout } = await execAsync(`ps -p ${pid} -o command=`, { timeout: 5000 });
    return String(stdout || '').trim();
  } catch {
    return '';
  }
}

async function assertKillable(pid) {
  if (String(process.env.DSH_TRUST_PORT_HOLDER || '') === '1') return;
  const cmd = await commandLineOf(pid);
  if (cmd && DSHPROC_RE.test(cmd)) return;
  const detail = cmd ? `命令行：${cmd}` : '无法读取进程命令行';
  throw new Error(
    `端口占用者 PID ${pid} 不是可确认的 dsh/auth-proxy 进程（${detail}）。`
    + '拒绝强杀无关进程；请确认后手工释放端口，或显式设置 DSH_TRUST_PORT_HOLDER=1 信任当前占用者。',
  );
}

async function killProcess(pid) {
  try {
    if (process.platform === 'win32') {
      await execAsync(`taskkill /F /PID ${pid}`);
    } else {
      // 先礼后兵：SIGTERM 给进程清理机会，500ms 后仍在就 SIGKILL（对齐 /F 语义）
      try { process.kill(pid, 'SIGTERM'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
      await new Promise(r => setTimeout(r, 500));
      try { process.kill(pid, 0); process.kill(pid, 'SIGKILL'); } catch (e) { /* 已退出 */ }
    }
    console.log(`✓ 已终止进程 ${pid}`);
    return true;
  } catch (e) {
    console.error(`✗ 终止进程 ${pid} 失败:`, e.message);
    return false;
  }
}

async function checkAndCleanPorts() {
  console.log('=== 检查端口占用 ===');
  
  for (const port of PORTS_TO_CHECK) {
    const pid = await findProcessOnPort(port);
    if (pid) {
      console.log(`端口 ${port} 被进程 ${pid} 占用`);
      
      // 检查是否是当前进程（避免自杀）
      if (pid === process.pid) {
        console.log(`  跳过（当前进程）`);
        continue;
      }
      await assertKillable(pid);
      // 尝试终止
      const killed = await killProcess(pid);
      if (killed) {
        // 等待端口释放
        await new Promise(r => setTimeout(r, 1000));
      }
    } else {
      console.log(`端口 ${port}: ✓ 空闲`);
    }
  }
  
  console.log('');
}

async function startDsh() {
  console.log('=== 启动 dsh ===');
  
  // 启动 auth-proxy.mjs（它会自动拉起 dsh）；绝对路径 + process.execPath，
  // 不依赖 cwd——收编进包后脚本不再与调用目录同处，原相对路径 'node auth-proxy.mjs' 必失败
  const child = spawn(process.execPath, [
    join(dirname(fileURLToPath(import.meta.url)), 'auth-proxy.mjs'),
  ], {
    stdio: 'inherit',
  });
  
  child.on('error', (err) => {
    console.error('✗ 启动失败:', err);
    process.exit(1);
  });
  
  child.on('exit', (code) => {
    console.log(`dsh 已退出，代码: ${code}`);
    process.exit(code);
  });
  
  // 转发信号
  process.on('SIGINT', () => child.kill('SIGINT'));
  process.on('SIGTERM', () => child.kill('SIGTERM'));
}

// 主流程
(async () => {
  try {
    await checkAndCleanPorts();
    await startDsh();
  } catch (e) {
    console.error('启动失败:', e);
    process.exit(1);
  }
})();
