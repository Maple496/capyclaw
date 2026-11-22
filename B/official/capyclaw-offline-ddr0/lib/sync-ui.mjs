/**
 * 主站同步按钮 —— 宿主注入层 UI（不碰 static/index.html 源文件）。
 *
 * 与 prefixShim 同一套机制：renderIndex 回首页时把这段 <script> 插进 <head>，
 * DOM 就绪后在右下角挂一个浮标按钮。重新同步前端（换 index.html）不会丢按钮，
 * 因为按钮根本不在 SPA 源文件里。
 *
 * 行为（离线优先）：
 *  - 加载时 GET {prefix}/api/local/sync 探测：501（JSON 回滚/降级）→ 隐藏按钮；
 *    成功 → 标题显示上次同步时间/台账件数；服务端正在跑（CLI 触发）→ 置忙并轮询到结束。
 *  - 点击 → POST {prefix}/api/local/sync（body {}）：同步中禁用按钮；
 *    409 → 「已有同步在进行」；ok:false/5xx → 失败提示；成功 → 报告摘要 toast，
 *    有更新/新增时给「刷新查看」动作（location.reload 让 SPA 拿到新版本）。
 *
 * 纯函数、无 I/O：只产出 HTML 字符串，前缀由调用方传入（与 prefixShim 一致）。
 */

/** 浮标 + toast 的注入脚本。prefix 为本次请求的公共前缀（可空=根挂载）。 */
export function syncButtonShim(prefix = '') {
  const literal = JSON.stringify(String(prefix || ''))
  return (
    '<script>(function(){' +
    `var P=${literal};` +
    "var BTN_ID='offline-ddr0-sync-btn',TOAST_ID='offline-ddr0-sync-toast';" +
    "function url(p){return (P||'')+p}" +
    'function ready(fn){if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",fn);else fn()}' +
    'ready(function(){' +
    "if(document.getElementById(BTN_ID))return;" +
    // 浮标按钮：白底深字+阴影，浅色/深色主题下都清晰；不依赖 SPA 的样式表。
    "var btn=document.createElement('button');btn.id=BTN_ID;btn.type='button';" +
    "btn.textContent='\\u{1F504} 同步主站';" +
    "btn.title='从 ddr0.com 拉取预装作品的最新版本（只在版本更新时下载）';" +
    "btn.setAttribute('style','position:fixed;right:16px;bottom:16px;z-index:2147483000;" +
    'padding:8px 14px;border-radius:999px;border:1px solid rgba(0,0,0,.15);' +
    'background:rgba(255,255,255,.94);color:#1f2328;font:12px/1.4 system-ui,-apple-system,sans-serif;' +
    "box-shadow:0 2px 10px rgba(0,0,0,.18);cursor:pointer;backdrop-filter:blur(6px)');" +
    // toast：深色小卡片，浮在按钮上方；带可选「刷新查看」动作。
    "var toast=document.createElement('div');toast.id=TOAST_ID;" +
    "toast.setAttribute('style','position:fixed;right:16px;bottom:58px;z-index:2147483000;" +
    'max-width:340px;display:none;padding:10px 12px;border-radius:10px;' +
    'background:#1f2328;color:#fff;font:12px/1.5 system-ui,-apple-system,sans-serif;' +
    "box-shadow:0 4px 16px rgba(0,0,0,.3)');" +
    'document.body.appendChild(btn);document.body.appendChild(toast);' +
    'var hideTimer=null;' +
    'function showToast(msg,action){' +
    'while(toast.firstChild)toast.removeChild(toast.firstChild);' +
    "var span=document.createElement('span');span.textContent=msg;toast.appendChild(span);" +
    'if(action){' +
    "var a=document.createElement('button');a.type='button';a.textContent=action.label;" +
    "a.setAttribute('style','margin-left:8px;padding:2px 8px;border-radius:6px;border:0;" +
    "background:#fff;color:#1f2328;font:12px system-ui;cursor:pointer');" +
    'a.addEventListener("click",function(){try{action.fn()}catch(e){}});toast.appendChild(a);' +
    '}' +
    "toast.style.display='block';" +
    'if(hideTimer)clearTimeout(hideTimer);' +
    'hideTimer=setTimeout(function(){toast.style.display="none"},action?15000:8000);' +
    '}' +
    'function setBusy(b){' +
    'btn.disabled=b;' +
    "btn.style.opacity=b?'0.6':'1';btn.style.cursor=b?'default':'pointer';" +
    "btn.textContent=b?'\\u23F3 同步中\\u2026':'\\u{1F504} 同步主站';" +
    '}' +
    'function applyStatus(d){' +
    "if(!d)return;" +
    "if(d.lastSyncAt){try{btn.title='上次同步：'+new Date(d.lastSyncAt).toLocaleString()+" +
    "'\\n台账 '+d.tracked+' 件 · 点击拉取最新版本'}catch(e){}}" +
    '}' +
    // 服务端正在跑（例如 CLI 触发）：置忙并每 3s 轮询到结束，避免用户重复触发。
    'var pollTimer=null;' +
    'function watchRunning(){' +
    'if(pollTimer)return;' +
    'pollTimer=setInterval(function(){' +
    "fetch(url('/api/local/sync'),{method:'GET'}).then(function(r){return r.json()})" +
    '.then(function(d){if(d&&!d.running){clearInterval(pollTimer);pollTimer=null;setBusy(false);applyStatus(d)}})' +
    '.catch(function(){});' +
    '},3000);' +
    '}' +
    // 探测可用性：501 = JSON 回滚/降级，同步不可用 → 收起按钮（不打扰）。
    "fetch(url('/api/local/sync'),{method:'GET'}).then(function(r){" +
    "if(r.status===501){btn.style.display='none';toast.style.display='none';return null}" +
    'return r.json();' +
    '}).then(function(d){' +
    'if(!d)return;applyStatus(d);' +
    'if(d.running){setBusy(true);watchRunning()}' +
    '}).catch(function(){/* 探测失败不隐藏：点击时再报错 */});' +
    'btn.addEventListener("click",function(){' +
    'if(btn.disabled)return;' +
    'setBusy(true);' +
    "fetch(url('/api/local/sync'),{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'})" +
    '.then(function(r){return r.json().then(function(d){return {status:r.status,data:d}})})' +
    '.then(function(res){' +
    "if(res.status===409){showToast('已有同步在进行中，请稍候');watchRunning();return}" +
    'var d=res.data||{};' +
    "if(res.status!==200||d.ok===false){showToast('同步失败：'+(d.detail||d.error||('HTTP '+res.status)));return}" +
    "var changed=(d.updated||0)+(d.seeded||0);" +
    "var msg='同步完成：检查 '+(d.checked||0)+' · 更新 '+(d.updated||0)+' · 新增 '+(d.seeded||0)+" +
    "' · 跳过 '+(d.skipped||0)+(d.failed?' · 失败 '+d.failed:'');" +
    'applyStatus(d);' +
    "if(changed>0){showToast(msg,{label:'刷新查看',fn:function(){location.reload()}})}" +
    'else{showToast(msg)}' +
    '})' +
    ".catch(function(e){showToast('同步失败：'+((e&&e.message)||e))})" +
    '.then(function(){if(!pollTimer)setBusy(false)});' +
    '});' +
    '});' +
    '})()</script>'
  )
}