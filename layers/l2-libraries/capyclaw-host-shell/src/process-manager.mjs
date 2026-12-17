/* 精确进程管理：只管理自己启动的子进程，不误杀无关 node 进程 */
import fs from 'node:fs';
import path from 'node:path';
import { exec, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';

const execAsync = promisify(exec);
/* PID 记录文件：env 可覆盖；缺省落调用目录（npm 安装形态下包目录不宜写状态）。 */
const PID_FILE = process.env.DSH_PID_FILE || path.join(process.cwd(), '.dsh-pids.json');

/**
 * 记录进程组：主进程 + 子进程（dsh）
 */
export function savePids(mainPid, childPid) {
  try {
    fs.writeFileSync(PID_FILE, JSON.stringify({
      main: mainPid,
      child: childPid,
      /* 记录命令行用于回收时核对身份：PID 会被系统复用，仅按 PID 发信号可能误杀无关进程。 */
      mainCmd: commandLineOf(mainPid),
      childCmd: childPid ? commandLineOf(childPid) : '',
      timestamp: Date.now(),
    }));
  } catch (e) {
    console.warn('保存 PID 失败:', e.message);
  }
}

/** 取进程命令行（同步，仅启动/清理时用）。取不到返回空串（视为不可确认）。 */
function commandLineOf(pid) {
  if (!pid) return '';
  try {
    if (process.platform === 'win32') {
      return String(execFileSync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`,
      ], { encoding: 'utf8', windowsHide: true, timeout: 8000 }) || '').trim();
    }
    return String(execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 5000 }) || '').trim();
  } catch {
    return '';
  }
}

/**
 * 清理旧实例：只杀死记录在 PID_FILE 里的进程
 */
export async function cleanupOldInstance() {
  if (!fs.existsSync(PID_FILE)) return;
  
  try {
    const data = JSON.parse(fs.readFileSync(PID_FILE, 'utf8'));
    const { main, child } = data;
    
    // 检查进程是否还活着
    const killed = [];
    
    for (const [name, pid, recordedCmd] of [['子进程', child, data.childCmd], ['主进程', main, data.mainCmd]]) {
      if (!pid) continue;
      
      try {
        // 检查进程是否存在（信号 0 只探测，跨平台）
        process.kill(pid, 0);

        /* 身份核对：PID 可能已被系统复用。只有命令行与记录一致（或记录非空且一致）
         * 才允许发信号；无法确认时保留 PID 文件并跳过，宁可留旧进程也不误杀。 */
        const nowCmd = commandLineOf(pid);
        if (!recordedCmd || !nowCmd || recordedCmd !== nowCmd) {
          console.warn(`跳过终止 ${name} (PID ${pid})：无法确认仍是旧实例（记录=${recordedCmd || '无'}，当前=${nowCmd || '无'}）`);
          continue;
        }
        
        // 进程还活着，尝试终止（Windows 用 taskkill，POSIX 用信号）
        if (process.platform === 'win32') {
          await execAsync(`taskkill /F /PID ${pid}`);
        } else {
          try { process.kill(pid, 'SIGTERM'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
          await new Promise(r => setTimeout(r, 300));
          try { process.kill(pid, 0); process.kill(pid, 'SIGKILL'); } catch (e) { /* 已退出 */ }
        }
        killed.push(`${name}(${pid})`);
        console.log(`✓ 已终止旧实例 ${name} (PID ${pid})`);
      } catch (e) {
        // 进程已不存在，跳过
      }
    }
    
    if (killed.length > 0) {
      console.log(`清理完成: ${killed.join(', ')}`);
      await new Promise(r => setTimeout(r, 1000)); // 等待端口释放
    }
    
    // 清理旧 PID 文件
    fs.unlinkSync(PID_FILE);
  } catch (e) {
    console.warn('清理旧实例失败:', e.message);
    // 文件损坏，直接删除
    try { fs.unlinkSync(PID_FILE); } catch {}
  }
}

/**
 * 退出时清理
 */
export function setupCleanup() {
  const cleanup = () => {
    try {
      if (fs.existsSync(PID_FILE)) {
        const data = JSON.parse(fs.readFileSync(PID_FILE, 'utf8'));
        if (data.main === process.pid) {
          fs.unlinkSync(PID_FILE);
        }
      }
    } catch (e) { /* 忽略清理失败 */ }
  };
  
  process.on('exit', cleanup);
  process.on('SIGINT', () => { cleanup(); process.exit(0); });
  process.on('SIGTERM', () => { cleanup(); process.exit(0); });
}
