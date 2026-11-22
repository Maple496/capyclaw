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

/* 只检查 dsh 自己的上游与代理端口。
 * 工作台的端口由基建动态分配、embedded 形态根本不监听端口，所以这里**不列工作台端口**：
 * 写死一个已经没有归属的端口，只会在别人正常占用它时误杀一个无关进程。 */
const PORTS_TO_CHECK = [3080, 3081]; // dsh upstream, proxy

async function findProcessOnPort(port) {
  if (process.platform === 'win32') {
    try {
      // Windows: netstat -ano | findstr :PORT
      const { stdout } = await execAsync(`netstat -ano | findstr :${port}`);
      const lines = stdout.split('\n').filter(l => l.includes('LISTENING'));
      if (lines.length === 0) return null;

      // 提取 PID（最后一列）
      const match = lines[0].match(/\s+(\d+)\s*$/);
      return match ? parseInt(match[1]) : null;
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
