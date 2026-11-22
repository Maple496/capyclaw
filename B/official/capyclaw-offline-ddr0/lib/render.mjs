/**
 * 作品渲染层（STANDARD v2 附录 A：消费方 render 层）。
 *
 * 把「内容 → work-v1 可运行代码」的表现逻辑从存储层（store.mjs）剥离：
 *   - wrapHtml：完整 HTML → work-v1 契约（iframe srcdoc + Work.register）；
 *   - wrapSession：会话消息体 → 自包含聊天查看器（含「在 DSH 中继续对话」深链）；
 *   - defaultContinueUrl：会话深链缺省值（DSH_WEB_URL/?session=<id>）。
 *
 * 纯函数、无存储状态。存储层只负责把渲染产物当字节落盘，不关心 HTML/CSS/JS 模板。
 * 注入防护：内容里的 `<` 统一转义为 \u003c，`</script>` 不会提前闭合脚本块。
 */

export function wrapHtml(html) {
  // 转义 < 防止内容里的 </script> 提前闭合脚本块（破坏/XSS）。
  const doc = JSON.stringify(html).replace(/</g, '\\u003c')
  return [
    '(function () {',
    `  var DOC = ${doc};`,
    '  function fill(stage) {',
    '    var f = document.createElement("iframe");',
    '    f.setAttribute("style", "width:100%;height:100%;border:0;display:block;background:#fff");',
    '    f.srcdoc = DOC;',
    '    stage.appendChild(f);',
    '  }',
    '  if (typeof window !== "undefined" && window.Work && typeof window.Work.register === "function") {',
    '    window.Work.register({',
    '      mount: function (t) {',
    '        var stage = (t && t.stage) || document.body;',
    '        fill(stage);',
    '        if (t && typeof t.ready === "function") t.ready();',
    '      },',
    '      destroy: function () {}',
    '    });',
    '  } else {',
    '    document.open(); document.write(DOC); document.close();',
    '  }',
    '})();',
  ].join('\n')
}

/** 会话查看器：自包含 HTML，渲染消息 + 「在 DSH 中继续对话」深链。 */
export function wrapSession(session) {
  const data = JSON.stringify(session).replace(/</g, '\\u003c')
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  :root{color-scheme:light dark}
  body{margin:0;font:14px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif;background:#f6f7f9;color:#222}
  @media (prefers-color-scheme:dark){body{background:#14161a;color:#e6e6e6}}
  header{position:sticky;top:0;display:flex;align-items:center;gap:8px;padding:10px 14px;background:rgba(128,128,128,.12);backdrop-filter:blur(6px)}
  header h1{font-size:15px;margin:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  header .meta{font-size:12px;opacity:.65}
  #log{max-width:860px;margin:0 auto;padding:16px 14px 90px}
  .msg{margin:0 0 14px;display:flex}
  .msg .bubble{max-width:80%;padding:10px 12px;border-radius:12px;white-space:pre-wrap;word-break:break-word;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.08)}
  @media (prefers-color-scheme:dark){.msg .bubble{background:#1e2126}}
  .msg.user{justify-content:flex-end}
  .msg.user .bubble{background:#d3e5ff;color:#123}
  @media (prefers-color-scheme:dark){.msg.user .bubble{background:#24406b;color:#dce8ff}}
  .msg .role{font-size:11px;opacity:.6;margin-bottom:4px}
  footer{position:fixed;left:0;right:0;bottom:0;display:flex;justify-content:center;padding:12px;background:linear-gradient(transparent,rgba(0,0,0,.15))}
  button{border:0;border-radius:10px;padding:10px 18px;font-size:14px;cursor:pointer;background:#3b82f6;color:#fff}
</style></head><body>
<header><h1 id="title"></h1><span class="meta" id="meta"></span></header>
<div id="log"></div>
<footer><button id="continue">在 DSH 中继续对话 →</button></footer>
<script>
  var S = ${data};
  document.getElementById('title').textContent = S.title || '会话记录';
  document.getElementById('meta').textContent = (S.model || '') + ' · ' + (S.messages || []).length + ' 条';
  var log = document.getElementById('log');
  (S.messages || []).forEach(function (m) {
    var row = document.createElement('div'); row.className = 'msg ' + (m.role === 'user' ? 'user' : 'assistant');
    var b = document.createElement('div'); b.className = 'bubble';
    var r = document.createElement('div'); r.className = 'role'; r.textContent = m.role === 'user' ? '我' : 'AI';
    var t = document.createElement('div'); t.textContent = m.content || '';
    b.appendChild(r); b.appendChild(t); row.appendChild(b); log.appendChild(row);
  });
  window.scrollTo(0, document.body.scrollHeight);
  document.getElementById('continue').addEventListener('click', function () {
    if (S.continueUrl) { window.open(S.continueUrl, '_blank'); }
    else { alert('未配置 continueUrl：请在入库时提供 session.continueUrl（DSH 会话深链）。'); }
  });
</script></body></html>`
  return wrapHtml(html)
}

/** 会话「继续对话」深链缺省值：显式 continueUrl > DSH_WEB_URL/?session=<sessionId> > ''。 */
export function defaultContinueUrl(session) {
  if (session.continueUrl) return session.continueUrl
  const base = process.env.DSH_WEB_URL || ''
  if (base && session.sessionId) return `${base.replace(/\/+$/, '')}/?session=${encodeURIComponent(session.sessionId)}`
  return ''
}
