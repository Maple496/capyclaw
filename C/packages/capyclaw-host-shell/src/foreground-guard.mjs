/* 前台运行守卫：强制程序必须在可见终端窗口中运行
 * 
 * 设计原则：终端窗口的生命周期 = 程序的生命周期
 * 
 * 这个守卫会：
 * 1. 检测是否在真实的交互式终端中运行（不是后台/服务/管道）
 * 2. 检测父进程是否是终端（cmd.exe, bash, powershell, zsh, Terminal, iTerm2 等）
 * 3. 拒绝后台运行、daemon 模式、nohup 等方式
 * 4. 确保用户可以看到运行状态并通过关闭窗口停止服务
 *
 * 平台：win32 用 wmic 查父/祖父进程名；darwin/linux 用 ps（macOS 无 wmic）。
 */
import process from 'node:process';
import { execSync } from 'node:child_process';

const ALLOWED_PARENTS_WIN32 = [
  'cmd.exe',           // Windows Command Prompt
  'powershell.exe',    // PowerShell
  'pwsh.exe',          // PowerShell Core
  'WindowsTerminal.exe', // Windows Terminal
  'ConEmu64.exe',      // ConEmu
  'mintty.exe',        // Git Bash / MinGW
  'bash.exe',          // Git Bash
  'node.exe',          // Node.js (when started from terminal via wrapper script)
];

/* POSIX（macOS/Linux）允许的父进程：常见 shell + 终端模拟器 + 复用器。
 * 名字取 ps 的 comm（basename、小写比对）；Linux comm 截断到 15 字符，
 * 比对时对长名做前缀补偿（见 isAllowedParent）。 */
const ALLOWED_PARENTS_POSIX = [
  'bash', 'zsh', 'sh', 'fish', 'dash', 'ksh', 'tcsh', 'csh',
  'node',              // 经 wrapper 脚本（npm run / npx）从终端拉起
  'login',             // macOS Terminal.app → login → shell 链
  'tmux', 'screen',    // 终端复用器（可见会话）
  'terminal',          // macOS Terminal.app
  'iterm2',            // iTerm2
  'alacritty', 'kitty', 'wezterm-gui', 'hyper',
  'gnome-terminal-server', 'konsole', 'xterm', 'xfce4-terminal', 'tilix', 'terminator',
];

/* 取进程名（basename）。macOS 的 ps comm 返回可执行文件全路径，Linux 返回名字。 */
function posixProcessName(pid) {
  const output = execSync(`ps -o comm= -p ${pid}`, {
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'ignore'],
    timeout: 2000,
  });
  const name = output.trim();
  if (!name) return null;
  return name.split('/').pop() || null;
}

/* 取父进程 pid（POSIX）。 */
function posixParentPid(pid) {
  const output = execSync(`ps -o ppid= -p ${pid}`, {
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'ignore'],
    timeout: 2000,
  });
  const value = parseInt(output.trim(), 10);
  return Number.isFinite(value) && value > 0 ? value : null;
}

export class ForegroundGuard {
  constructor(options = {}) {
    this.strict = options.strict !== false; // 默认严格模式
    this.allowCI = options.allowCI === true; // CI 环境例外
    this.serviceName = options.serviceName || 'Service';
  }

  /**
   * 检查是否在 CI 环境中
   */
  isCI() {
    return !!(
      process.env.CI ||
      process.env.GITHUB_ACTIONS ||
      process.env.GITLAB_CI ||
      process.env.JENKINS_HOME ||
      process.env.TRAVIS
    );
  }

  /**
   * 检查是否在交互式终端中
   */
  isInteractiveTTY() {
    // stdout 和 stderr 都必须是 TTY
    return process.stdout.isTTY && process.stderr.isTTY;
  }

  /**
   * 获取父进程名称（win32 用 wmic；darwin/linux 用 ps）
   */
  getParentProcessName() {
    try {
      const ppid = process.ppid;
      if (!ppid) return null;

      if (process.platform !== 'win32') {
        return posixProcessName(ppid);
      }

      // 使用 wmic 获取父进程名称
      const cmd = `wmic process where "ProcessId=${ppid}" get Name /value`;
      const output = execSync(cmd, { 
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'ignore'],
        timeout: 2000,
      });
      
      const match = output.match(/Name=([^\r\n]+)/);
      return match ? match[1].trim() : null;
    } catch (e) {
      return null;
    }
  }

  /**
   * 名字是否在允许列表里（按平台选表；POSIX 补偿 Linux comm 的 15 字符截断）
   */
  isAllowedParent(name) {
    const lower = String(name).toLowerCase();
    if (process.platform === 'win32') {
      return ALLOWED_PARENTS_WIN32.some(allowed => lower === allowed.toLowerCase());
    }
    return ALLOWED_PARENTS_POSIX.some(allowed =>
      lower === allowed || (allowed.length > 15 && lower.length === 15 && allowed.startsWith(lower))
    );
  }

  /**
   * 检查父进程是否是允许的终端
   */
  isParentTerminal() {
    const parentName = this.getParentProcessName();
    if (!parentName) return false;

    // 如果父进程是 node，检查祖父进程（wrapper 脚本场景）
    const nodeName = process.platform === 'win32' ? 'node.exe' : 'node';
    if (parentName.toLowerCase() === nodeName) {
      return this.checkGrandparentTerminal();
    }

    return this.isAllowedParent(parentName);
  }

  /**
   * 检查祖父进程（当父进程是 node 时）
   */
  checkGrandparentTerminal() {
    try {
      const ppid = process.ppid;
      if (!ppid) return false;

      let grandparentName;
      if (process.platform !== 'win32') {
        const gppid = posixParentPid(ppid);
        if (!gppid) return false;
        grandparentName = posixProcessName(gppid);
      } else {
        // 获取父进程的父进程ID
        const cmd = `wmic process where "ProcessId=${ppid}" get ParentProcessId /value`;
        const output = execSync(cmd, { 
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'ignore'],
          timeout: 2000,
        });
        
        const match = output.match(/ParentProcessId=([^\r\n]+)/);
        if (!match) return false;
        
        const gppid = parseInt(match[1].trim());
        if (!gppid) return false;

        // 获取祖父进程名称
        const cmd2 = `wmic process where "ProcessId=${gppid}" get Name /value`;
        const output2 = execSync(cmd2, { 
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'ignore'],
          timeout: 2000,
        });
        
        const match2 = output2.match(/Name=([^\r\n]+)/);
        grandparentName = match2 ? match2[1].trim() : null;
      }
      
      if (!grandparentName) return false;

      // 检查祖父进程是否是终端（祖父不能再是 node，避免无限套娃）
      const nodeName = process.platform === 'win32' ? 'node.exe' : 'node';
      return grandparentName.toLowerCase() !== nodeName && this.isAllowedParent(grandparentName);
    } catch (e) {
      return false;
    }
  }

  /**
   * 检查是否在后台运行
   */
  isBackgroundProcess() {
    // 检查常见的后台运行标记
    if (process.env.DETACHED === '1') return true;
    if (process.env.DAEMON === '1') return true;
    if (process.env.PM2_HOME) return true; // PM2 进程管理器
    
    return false;
  }

  /**
   * 执行守卫检查
   * @returns {Object} { allowed: boolean, reason: string }
   */
  check() {
    // CI 环境例外
    if (this.allowCI && this.isCI()) {
      return { allowed: true, reason: 'CI environment' };
    }

    // 检查后台运行标记
    if (this.isBackgroundProcess()) {
      return {
        allowed: false,
        reason: '检测到后台运行模式（DETACHED/DAEMON/PM2）',
        suggestion: `请使用可见终端窗口启动 ${this.serviceName}`,
      };
    }

    // 检查是否是交互式 TTY
    if (!this.isInteractiveTTY()) {
      return {
        allowed: false,
        reason: '未检测到交互式终端（stdout/stderr 不是 TTY）',
        suggestion: `请在真实的终端窗口中运行，不要重定向输出或使用管道`,
      };
    }

    // 检查父进程
    const parentName = this.getParentProcessName();
    if (!this.isParentTerminal()) {
      return {
        allowed: false,
        reason: `父进程不是终端程序（当前父进程: ${parentName || '未知'}）`,
        suggestion: process.platform === 'win32'
          ? '请通过双击 .cmd 文件或在终端中直接运行'
          : '请在终端窗口（Terminal / iTerm2 等）中直接运行',
        parentProcess: parentName,
      };
    }

    return { 
      allowed: true, 
      reason: 'Running in foreground terminal',
      parentProcess: parentName,
    };
  }

  /**
   * 强制执行守卫（不通过则退出进程）
   */
  enforce() {
    const result = this.check();

    if (!result.allowed) {
      console.error('\n==========================================================');
      console.error(`❌ ${this.serviceName} 前台运行守卫：启动被拒绝`);
      console.error('==========================================================\n');
      console.error(`原因: ${result.reason}`);
      if (result.suggestion) {
        console.error(`建议: ${result.suggestion}`);
      }
      console.error('\n设计原则：');
      console.error('  终端窗口的生命周期 = 程序的生命周期');
      console.error('  - 终端窗口打开 → 服务运行');
      console.error('  - 终端窗口关闭 → 服务停止');
      console.error('\n这确保了：');
      console.error('  ✓ 用户可以直观看到服务运行状态');
      console.error('  ✓ 可以通过日志了解服务行为');
      console.error('  ✓ 可以通过关闭窗口停止服务');
      console.error('  ✓ 避免孤儿进程占用资源');
      console.error('\n==========================================================\n');
      
      if (this.strict) {
        process.exit(1);
      }
      return false;
    }

    console.log(`✓ 前台运行守卫检查通过 (父进程: ${result.parentProcess})`);
    return true;
  }

  /**
   * 设置终端窗口标题（ANSI OSC 序列，Windows/macOS/Linux 终端通用）
   */
  setTerminalTitle(title) {
    process.stdout.write(`\x1b]0;${title}\x07`);
  }

  /**
   * 监听进程信号，确保清理
   */
  setupCleanupHandlers(cleanupFn) {
    const cleanup = async () => {
      console.log('\n正在停止服务...');
      try {
        if (cleanupFn) await cleanupFn();
        console.log('服务已停止');
      } catch (e) {
        console.error('清理失败:', e.message);
      }
      process.exit(0);
    };

    process.on('SIGINT', cleanup);
    process.on('SIGTERM', cleanup);
    process.on('SIGHUP', cleanup);
    
    // Windows 特殊处理
    if (process.platform === 'win32') {
      // Ctrl+C
      process.on('SIGBREAK', cleanup);
    }
  }
}

/**
 * 便捷函数：创建并执行守卫
 */
export function enforceRunInForeground(options = {}) {
  const guard = new ForegroundGuard(options);
  return guard.enforce();
}

export default ForegroundGuard;
