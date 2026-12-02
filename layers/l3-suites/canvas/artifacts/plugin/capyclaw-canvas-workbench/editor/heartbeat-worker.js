/* Web Worker：独立线程保持心跳，不受浏览器标签页节流影响
 * 
 * 设计原则：
 * 1. 健壮降级：任何失败都通知主线程，主线程决定是否降级
 * 2. 自我监控：内置健康检查，连续失败自动报告
 * 3. 优雅退出：stop 后立即停止，不留残留定时器
 */

let active = false;
let clientId = null;
let apiBase = null;
let intervalHandle = null;
let consecutiveFailures = 0;
const MAX_FAILURES = 3; // 连续失败 3 次后通知主线程降级

self.onmessage = function(e) {
  const { type, data } = e.data;
  
  if (type === 'start') {
    active = true;
    clientId = data.clientId;
    apiBase = data.apiBase;
    consecutiveFailures = 0;
    startHeartbeat();
    self.postMessage({ type: 'started', clientId });
  } else if (type === 'stop') {
    active = false;
    if (intervalHandle) {
      clearInterval(intervalHandle);
      intervalHandle = null;
    }
    self.postMessage({ type: 'stopped' });
  } else if (type === 'ping') {
    // 主线程健康检查：返回当前状态
    self.postMessage({ 
      type: 'pong', 
      active, 
      clientId,
      consecutiveFailures,
      timestamp: Date.now()
    });
  }
};

function startHeartbeat() {
  if (intervalHandle) clearInterval(intervalHandle);
  
  // 心跳节奏统一为 3s：单一真源是 editor/heartbeat.mjs 的 HEARTBEAT_INTERVAL_MS。
  // 本文件是原样拷贝的经典 Worker，运行时不能 import npm 模块，故以字面量承载节奏，
  // 由 test/heartbeat-constants.test.mjs 钉死与常量一致，防止再次漂移。
  // 心跳对象是编辑器「在场租约」（editor-host /claim）；两层租约语义见 heartbeat.mjs 头注。
  intervalHandle = setInterval(() => {
    if (!active) return;
    
    sendClaim().catch(err => {
      consecutiveFailures++;
      self.postMessage({ 
        type: 'error', 
        message: err.message,
        consecutiveFailures,
        fatal: consecutiveFailures >= MAX_FAILURES
      });
      
      // 连续失败达到阈值，建议主线程降级
      if (consecutiveFailures >= MAX_FAILURES) {
        self.postMessage({ 
          type: 'fatal', 
          message: `连续 ${MAX_FAILURES} 次心跳失败，建议降级到主线程`
        });
      }
    });
  }, 3000);
  
  // 立即发送第一次
  sendClaim().catch(() => {});
}

async function sendClaim() {
  if (!apiBase || !clientId) {
    throw new Error('Worker 未初始化：缺少 apiBase 或 clientId');
  }
  
  const url = `${apiBase}/claim`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 8000); // 8 秒超时
  
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: clientId }),
      signal: controller.signal,
    });
    
    clearTimeout(timeoutId);
    
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    
    const data = await response.json();

    /* HTTP 200 但 ok:false = 租约已被其他窗口抢走（claim 被拒）。
     * 不能当成功：停止心跳并通知主线程回到待命，否则被抢占的窗口会一直
     * 以为自己还是 owner，继续写共享画面。 */
    if (data && data.ok === false) {
      active = false;
      if (intervalHandle) {
        clearInterval(intervalHandle);
        intervalHandle = null;
      }
      self.postMessage({ type: 'lost', owner: data.owner, epoch: data.epoch });
      return;
    }

    // 成功：重置失败计数
    if (consecutiveFailures > 0) {
      consecutiveFailures = 0;
      self.postMessage({ type: 'recovered' }); // 通知主线程已恢复
    }
    
    self.postMessage({ 
      type: 'heartbeat', 
      timestamp: Date.now(), 
      response: data,
      consecutiveFailures: 0
    });
  } catch (err) {
    clearTimeout(timeoutId);
    throw err;
  }
}
