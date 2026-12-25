/** UI 纯函数与本地目录数据：安装方式文案、安装状态文案、数字格式（缺字段「—」不显示假数）；
 *  单一应用网格（唯一 #catalogGrid，无分区/来源角标/在线状态条/展示墙/最近查看/拖动排序）；
 *  卡片与详情只按服务端 app.installed === true 分流「卸载 / 安装（暂无可安装包）」按钮，不从 installRecord 或 /api/state 推断；
 *  本地 catalog 不含评分/手填数字/local-demo。
 *  从 app.js 按标记提取纯函数进 vm 直测。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const uiDir = path.join(HERE, '..', 'ui')
const src = readFileSync(path.join(uiDir, 'app.js'), 'utf8')
const html = readFileSync(path.join(uiDir, 'index.html'), 'utf8')
const css = readFileSync(path.join(uiDir, 'style.css'), 'utf8')
const m = src.match(/\/\* install-label:start[\s\S]*?\*\/([\s\S]*?)\/\* install-state-label:end \*\//)
assert.ok(m, 'app.js 应含 install-label / install-state-label 标记段')
const ctx = vm.createContext({})
/* fmtBytes 在 app.js 别处定义（与被测逻辑无关），这里给个最小实现。 */
vm.runInContext(`const fmtBytes = (n) => String(n) + 'B'\n${m[1]}\nglobalThis.fns = { installLabel, isCloud, fmtNum, fmtSize, fmtDate, installStateLabel, installStateHint, INSTALL_STATE_LABEL }`, ctx)
const { installLabel, isCloud, fmtNum, fmtSize, fmtDate, installStateLabel, installStateHint, INSTALL_STATE_LABEL } = ctx.fns

/* 与旧测试相同的去注释：只查可执行代码，不查注释里的否定说明。 */
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
const bare = stripComments(src)
/* 逻辑视图：把模板/字符串字面量也抹掉，只检查控制流与表达式（避免把展示文案当成判断依据）。 */
const code = bare.replace(/`[\s\S]*?`/g, "''").replace(/'(?:\\.|[^'\\])*'/g, "''")

test('安装方式：有 tarball 显示云端安装（不写死 CLI 命令）；没有 → 暂无可安装包（没有模拟安装）', () => {
  assert.equal(installLabel({ version: '0.2.0', install: { backend: 'capyclaw-url', tarball: 'https://x/a.tgz' } }), '云端安装 · v0.2.0')
  assert.equal(installLabel({ version: '2.5.84', install: { backend: 'capyclaw-url', tarball: 'https://x/a.tgz' } }), '云端安装 · v2.5.84')
  assert.equal(installLabel({ version: '0.1.3', install: { backend: 'local-demo' } }), '暂无可安装包', '只剩 backend 名没有包也不可装')
  assert.equal(installLabel({ version: '1.0.0' }), '暂无可安装包')
  assert.equal(installLabel({ version: '1.0.0', install: { backend: 'capyclaw-url', file: 'capyclaw-x-1.0.0.tgz' } }), '云端安装 · v1.0.0')
})

test('热应用文案：安装/卸载 toast 以 hotEffectConfirmed/needsRestart 判定；确认说明不再写死 CLI 命令或一律重启', () => {
  assert.ok(bare.includes('res.hotEffectConfirmed === true || res.needsRestart === false'), 'doInstall / doUninstall 用回执字段判定是否热生效')
  assert.ok(bare.includes('安装完成并通过校验：已热生效'), '安装热生效 toast')
  assert.ok(bare.includes('安装完成并通过校验：已写入 profile，重启 DSH 后生效'), '安装未热生效分支保留重启提示')
  assert.ok(bare.includes("'已热生效' : '重启 DSH 后生效'"), '卸载 toast 按回执分流热生效/重启')
  assert.ok(bare.includes('已卸载 ${id}，${res.hotEffectConfirmed === true || res.needsRestart === false ?'), '卸载 toast 使用响应字段')
  assert.ok(!/已卸载 \$\{id\}，重启 DSH 后生效\$\{/.test(bare), '卸载 toast 不再一律提示重启')
  assert.ok(bare.includes('将调用 DSH 插件管理器（优先，热生效）把套件装进当前 profile；装后校验包版本与启用列表，环境不支持热重载时需重启 DSH 后生效。'), '安装确认说明改为中性（pluginManager 优先 + 不支持时重启）')
  assert.ok(bare.includes('卸载将调用 DSH 插件管理器从当前 profile 摘除该套件'), '卸载确认说明改为调用插件管理器')
  assert.ok(bare.includes('支持热重载时立即生效，否则重启 DSH 后生效'), '卸载确认说明不再写死重启')
  assert.ok(bare.includes('p?.hotApply'), '卸载确认说明按预览的 hotApply 分流（link 开发包 / 未接入管理器时回退）')
  assert.ok(bare.includes('本地 link 开发包走本地链接卸载，未接入宿主插件管理器时回退 DSH CLI，重启 DSH 后生效。'), '不支持热重载时如实说明回退与需重启')
  assert.ok(!bare.includes('将执行 DSH 自己的命令'), '安装确认不再写死 dsh plugin add')
  assert.ok(!bare.includes('dsh plugin add &lt;套件包地址&gt;'), '安装确认不再展示写死的 dsh plugin add 命令')
  assert.ok(!bare.includes('dsh plugin remove ${esc(p?.package'), '卸载确认不再展示写死的 dsh plugin remove 命令')
  assert.ok(!bare.includes('dsh plugin add）'), 'installLabel 不再写死 dsh plugin add')
})

test('isCloud：未安装看 install.backend，已安装看 installRecord.backend', () => {
  assert.equal(isCloud({ install: { backend: 'capyclaw-url' } }), true)
  assert.equal(isCloud({ install: { backend: 'local-demo' }, installRecord: { backend: 'capyclaw-url' } }), true)
  assert.equal(isCloud({ install: { backend: 'local-demo' } }), false)
  assert.equal(isCloud({ install: {} }), false)
  assert.equal(isCloud(null), false)
})

test('数字与状态文案：缺字段显示「—」不显示假数；六种安装状态都有中文文案', () => {
  assert.equal(fmtNum(undefined), '—')
  assert.equal(fmtNum(null), '—')
  assert.equal(fmtNum(''), '—')
  assert.equal(fmtNum('abc'), '—')
  assert.equal(fmtNum(0), '0', '真实的 0 照常显示')
  assert.equal(fmtNum(12345), '12,345')
  assert.equal(fmtSize(undefined), '—')
  assert.equal(fmtSize({}), '—')
  assert.equal(fmtSize({ packed: 2048 }), '2048B')
  assert.equal(fmtDate(undefined), '—')
  assert.equal(fmtDate('not-a-date'), 'not-a-date')
  assert.deepEqual(Object.keys(INSTALL_STATE_LABEL).sort(), ['broken', 'disabled', 'enabled', 'not-installed', 'pending-restart', 'unknown'])
  /* pending-restart 只是旧后端值的展示别名：仍是「已启用」语义 + 重启提示，不是第二个可装/可卸状态 */
  assert.equal(installStateLabel({ installState: 'pending-restart' }), '已启用（待重启）')
  assert.equal(installStateLabel({ installState: 'enabled' }), '已启用')
  assert.equal(installStateLabel({ installState: 'not-installed' }), '未安装')
  assert.equal(installStateLabel({}), '未知')
  /* 提示文案不把「待重启」说成由商店安装记录决定的状态 */
  assert.match(installStateHint({ installState: 'enabled' }), /profile/)
  assert.match(installStateHint({ installState: 'not-installed' }), /profile/)
  assert.ok(!Object.values(ctx.fns).some((v) => typeof v === 'string' && /安装记录/.test(v)), 'UI 文案不再把商店记录当判定依据')
})

/* ---------- 单一应用网格：index.html 结构 ---------- */
test('index.html：只有一个应用区 #catalogGrid；旧分区/来源角标/在线状态条/展示墙均已删除', () => {
  assert.equal((html.match(/id="catalogGrid"/g) || []).length, 1, '唯一应用区 #catalogGrid')
  assert.equal((html.match(/class="grid"/g) || []).length, 1, '页面上只有一个网格容器')
  assert.ok(html.includes('<div id="catalogGrid" class="grid"></div>'), '应用网格就是 #catalogGrid')
  assert.ok(html.includes('<p id="empty"'), '空列表提示 #empty 保留')
  for (const id of ['refreshBtn', 'search', 'tags', 'modal', 'modalClose', 'modalBody', 'toast']) {
    assert.ok(html.includes(`id="${id}"`), `缺少 #${id}`)
  }
  assert.ok(!/installedSection|installedGrid|wallSection|wallGrid|recentSection|recentGrid|onlineBar|onlineRefresh|onlineDot|onlineText|sourceBadge|src-badge/.test(html), '旧分区/在线状态条/来源角标/展示墙 DOM 已删除')
  assert.ok(!/已安装工作台|主区展示|最近查看|商店目录|在线目录|拖动排序|已安装区/.test(html), '旧分区标题/提示已删除')
  assert.ok(!/draggable|handle/.test(html), '不再有拖动手柄')
  /* 头部：logo + 标题 + 一句简短说明 + 右侧刷新按钮 */
  assert.ok(/<h1>应用商店<\/h1>/.test(html))
  assert.ok(/<button id="refreshBtn"/.test(html))
  /* 底部保留 modal / toast 与三个脚本 */
  assert.ok(html.indexOf('id="modal"') < html.indexOf('src="app.js"'))
  assert.ok(html.includes('<script src="embed.js"></script>') && html.includes('<script src="visibility.js"></script>') && html.includes('<script src="app.js"></script>'), '三个脚本引用保留')
})

test('app.js：单一列表渲染；没有把 a.installed 拆成两个列表；没有分区/展示墙/最近查看/在线状态条/拖动排序代码', () => {
  assert.ok(bare.includes('const list = filtered()'), '只过滤出一个列表')
  assert.ok(bare.includes("$('#catalogGrid').innerHTML = list.map((a) => cardHtml(a)).join('')"), '唯一列表渲染到 #catalogGrid')
  assert.ok(bare.includes("$('#empty').hidden = list.length > 0"), '空列表显示提示')
  assert.ok(!/\ba\.installed\b/.test(bare), '不再按 a.installed 把列表拆成已安装区/其余两段')
  assert.ok(!/list\.filter\(\(a\) => a\.installed\)|list\.filter\(\(a\) => !a\.installed\)/.test(bare), '没有 installed / rest 双列表')
  for (const gone of [
    'stateBadge', 'srcBadge', 'viaBadge', 'src-badge', 'install-mode', 'draggable', 'class="handle"',
    'renderRecent', 'renderSourceBadge', 'renderOnlineBar', 'renderWall', 'loadWall', 'openWallDetail',
    'confirmWallRemove', 'doWallHide', 'doWallUnhide', 'commitOrder', 'commitWallOrder', 'wallCardHtml', 'wallOrdered',
    'wall-open', 'wall-detail', 'wall-remove', 'wall-hide', 'wall-unhide',
    'installedSection', 'installedGrid', 'installedCount', 'wallSection', 'wallGrid', 'wallCount', 'wallHiddenWrap', 'wallHiddenList',
    'recentSection', 'recentGrid', 'onlineBar', 'onlineRefresh', 'onlineText', 'onlineDetail', 'sourceBadge', 'dragId', 'wallDragId',
    'dragstart', 'dragover', 'dragend', 'drop-target', 'dragging',
  ]) {
    assert.ok(!bare.includes(gone), `旧分区/角标/拖拽代码 "${gone}" 应已删除`)
  }
  assert.ok(!/api\/status|api\/history|api\/wall-|api\/order/.test(bare), '不再调用旧分区接口（status/history/wall/order）')
  assert.ok(bare.includes("api('api/catalog')") && bare.includes("api('api/state')"), 'reload 只用 /api/catalog + /api/state')
  assert.ok(!/localStorage|sessionStorage/.test(bare), 'UI 不在本地持久化任何安装状态')
})

test('卡片/详情：只按服务端 app.installed === true 分流出「卸载」或「安装/暂无可安装包」，不从 installRecord 或 /api/state 推断', () => {
  assert.equal((bare.match(/const installed = app\.installed === true/g) || []).length, 2, 'cardHtml 与 openDetail 都直接用服务端 app.installed === true')
  assert.ok(bare.includes('const installed = app.installed === true'), '直接读服务端真实字段 app.installed === true')
  /* 卡片底部：详情 + 唯一动作按钮；已安装 → 卸载，未安装 → 安装（无可安装包时禁用并显示「暂无可安装包」） */
  assert.ok(bare.includes('? `<button class="btn danger" data-act="uninstall" data-id="${esc(app.id)}">卸载</button>`'), '已安装 → 卸载按钮')
  assert.ok(bare.includes(': `<button class="btn primary" data-act="install" data-id="${esc(app.id)}" ${installable ? \'\' : \'disabled\'}>${installable ? \'安装\' : \'暂无可安装包\'}</button>`'), '未安装 → 安装/暂无可安装包（无包时 disabled）')
  assert.equal((bare.match(/data-act="uninstall" data-id="\$\{esc\(app\.id\)\}">卸载<\/button>/g) || []).length, 2, '卡片与详情共用同一卸载按钮')
  assert.equal((bare.match(/data-act="install" data-id="\$\{esc\(app\.id\)\}" \$\{installable \? '' : 'disabled'\}>\$\{installable \? '安装' : '暂无可安装包'\}<\/button>/g) || []).length, 2, '卡片与详情共用同一安装按钮')
  assert.ok(bare.includes('<button class="btn" data-act="detail" data-id="${esc(app.id)}">详情</button>${action}</div>'), '卡片底部只有「详情」+ 唯一动作按钮')
  assert.ok(!/installRecord/.test(bare.split('function cardHtml')[1].split('function filtered')[0]), 'cardHtml 不看 installRecord')
  /* 详情：删除「来源」整块与「安装状态」行 */
  assert.ok(!/来源|信息源|社区/.test(bare), '详情不再显示「来源」整块（包名 / 信息源 / 社区）')
  assert.ok(!bare.includes("row('安装状态'") && !bare.includes('安装状态</'), '「数据与安装」不再显示安装状态行')
  assert.ok(!bare.includes('renderRecent') && !bare.includes('openWallDetail'), '已删除旧详情入口')

  /* 不从 installRecord 推断 installed：凡出现 installRecord 的语句，其三元条件里不得出现 installed */
  const recLines = code.split(/[;\n]/).filter((s) => /installRecord/.test(s))
  for (const stmt of recLines) {
    const q = stmt.indexOf('?')
    assert.ok(q < 0 || !/\binstalled\b/.test(stmt.slice(0, q)) || !/installRecord/.test(stmt.slice(0, q)), `installRecord 不得作为取 installed 的条件：${stmt.trim().slice(0, 120)}`)
  }
  assert.ok(!/\b(?:installRecord|installRecords)\b[^;\n]*\binstalled\s*=(?!=)/.test(code), '不从记录给 installed 赋值')
  assert.ok(!/\binstalled\s*=(?!=)[^;\n]*installRecord/.test(code), 'installed 不来自 installRecord')
  assert.ok(!/state\.installed\b|state\.installRecords\b|\bsnap\.installed\b/.test(code), '不另存安装记录副本，也不从 /api/state 的 installed 推断')
  /* 仅在已安装后展示历史（安装命令/时间/写入 profile）：app.installed && rec 只控制这一行是否展示 */
  assert.ok(bare.includes("${row('版本', esc(app.version || '—'))}"), '详情仍展示「数据与安装」')
  assert.ok(bare.includes("${app.installed && rec ? `${row('安装命令'"), '安装命令/时间/写入 profile 仍以 app.installed && rec 作展示条件')
  assert.ok(!/\b(?:installRecord|installRecords)\b[^;\n]*\binstalled\s*=(?!=)/.test(code))
})

test('状态摘要：只看服务器投影的已安装集合（installed 键集合），键序/记录内容/排序不影响', () => {
  const dg = src.match(/\/\* install-state-digest:start[\s\S]*?\*\/([\s\S]*?)\/\* install-state-digest:end \*\//)
  assert.ok(dg, 'app.js 应含 install-state-digest 标记段')
  const c2 = vm.createContext({})
  vm.runInContext(`${dg[1]}\nglobalThis.d = installedStateDigest`, c2)
  const d = c2.d
  const s1 = { installed: { b: {}, a: {} }, order: ['a', 'b'], wallOrder: [], wallHidden: [], installRecords: { a: {}, z: {} } }
  const s2 = { installed: { a: {}, b: {} }, order: ['b', 'a'], wallOrder: ['x'], wallHidden: ['y'], installRecords: { z: { installedAt: '2099-01-01T00:00:00Z' } } }
  assert.equal(d(s1), d(s2), '同一已安装集合 = 同一摘要（键序/记录/排序变化不触发 reload）')
  assert.notEqual(d(s1), d({ ...s2, installed: { a: {} } }), '已安装集合变化 → 触发 reload')
  assert.notEqual(d({ installed: {} }), d({ installed: { a: {} } }), '从未安装到已安装 → 触发 reload')
  assert.equal(d(null), d({}), '缺字段按空处理')
  assert.equal(d(null), d({ installed: [] }), '非法 installed 按空处理')
})

test('app.js：状态基线只由服务器投影摘要赋值；轮询比较后 reload', () => {
  assert.deepEqual([...code.matchAll(/lastStateJson\s*=\s*([^\n]+)/g)].map((x) => x[1].trim()), ['installedStateDigest(snap)'], 'lastStateJson 只由服务器投影摘要赋值')
  const rest = code.replace(/state\.lastStateJson\s*=\s*installedStateDigest\(snap\)/g, '').replace('if (installedStateDigest(snap) !== state.lastStateJson) await reload()', '').replace("lastStateJson: ''", '')
  assert.ok(!/lastStateJson/.test(rest), `lastStateJson 只作比较基线/初值空串（多出的出现：${(rest.match(/lastStateJson[^\n]{0,40}/) || [''])[0]}）`)
})

test('UI 源码：没有写死的下载数/评分数/星级，没有「模拟安装」', () => {
  for (const file of ['app.js', 'index.html']) {
    /* 只查可执行代码，不查注释（注释里有「没有评分」这类否定说明）。 */
    const text = stripComments(readFileSync(path.join(uiDir, file), 'utf8'))
    assert.ok(!/rating|评分|★|☆|模拟安装|local-demo/.test(text), `${file} 不应有评分或模拟安装`)
    assert.ok(!/\d+(\.\d+)?\s*(万|次下载|下载)/.test(text), `${file} 不应写死下载数`)
  }
})

test('style.css：旧分区/角标/拖拽样式已清理，卡片/网格/按钮/模态/标签/chips/详情样式保留', () => {
  for (const gone of ['.online-bar', '.online-dot', '.online-detail', '.src-badge', '.install-mode', '.install-dir', '.recent-grid', '.recent-card', '.recent-icon', '.recent-text', '.recent-name', '.recent-sub', '.handle', '.hidden-list', '.hidden-item', '.card.dragging', '.drop-target', '.badge', '.state {', '.state.']) {
    assert.ok(!css.includes(gone), `style.css 仍含废弃样式 ${gone}`)
  }
  for (const kept of ['.grid {', '.card {', '.btn {', '.btn.primary', '.btn.danger', '.toolbar', '.tag-chip', '.chip {', '.modal {', '.modal-panel', '.detail-head', '.detail-sec', '.kv {', '.stages', '.data-dirs', '.perm', '.toast', '.empty']) {
    assert.ok(css.includes(kept), `style.css 缺少在用样式 ${kept}`)
  }
})

test('本地 catalog：无 rating / 手填数字 / local-demo；云端条目带 tarball + integrity/sha512，体积与 manifest 一致', () => {
  const raw = readFileSync(path.join(HERE, '..', 'lib', 'catalog.json'), 'utf8')
  assert.ok(!/"rating"|评分(?!、)|local-demo|downloads|"views"|updatedAt|"size"|publishedAt/.test(raw), '本地回退目录只留文字元数据：数字以在线目录为准')
  const catalog = JSON.parse(raw)
  assert.equal(catalog.source.id, 'local')
  const cloud = catalog.apps.filter((a) => a.install?.backend === 'capyclaw-url')
  assert.equal(catalog.apps.length, 18, 'catalog.json 保留 18 条（含自引用占位，运行时本地源过滤掉商店自身）')
  assert.equal(catalog.catalogVersion, '2026-12-18')
  assert.equal(new Set(catalog.apps.map((a) => a.id)).size, catalog.apps.length, 'apps 按 id 唯一')
  for (const a of cloud) {
    assert.match(a.install.tarball, /^https:\/\/capyclaw\.com\/packages\/capyclaw\//, a.id)
    assert.equal(a.install.package, a.package, a.id)
    assert.equal(a.install.version, a.version, a.id)
    if (a.id === 'app-store') {
      /* 自引用占位：运行时 listApps 过滤掉商店自身；版本/安装地址跟到 0.3.0，sha 仍以在线目录为准。 */
      assert.equal(a.version, '0.3.0', '自引用占位版本同步到 0.3.0')
      assert.equal(a.install.version, '0.3.0')
      assert.equal(a.install.tarball, 'https://capyclaw.com/packages/capyclaw/capyclaw-app-store-suite-0.3.0.tgz')
      assert.equal(a.install.sha512, undefined, 'app-store 本地条目是自引用占位，sha 以在线目录为准')
      continue
    }
    assert.match(a.install.integrity, /^sha512-[A-Za-z0-9+/=]+$/, a.id)
    assert.match(a.install.sha512, /^[0-9a-f]{128}$/, a.id)
    assert.ok(a.install.bytes > 0, a.id)
  }
  assert.equal(cloud.length, 17)
  assert.deepEqual(catalog.apps.filter((a) => !a.install?.tarball).map((a) => a.id), ['ink'], '没有可安装包的条目不声明 install.backend')
  for (const a of catalog.apps.filter((x) => ['atelier', 'dev', 'modelinfo', 'schedule', 'sketch', 'speech', 'ssh', 'app-store'].includes(x.id))) {
    assert.ok(a.intro && a.tagline.length <= 40 && a.tags.length >= 2 && a.capabilities.length >= 1, a.id)
    assert.ok(a.tools.every((t) => t.startsWith(a.id === 'app-store' ? 'appstore_' : a.id === 'schedule' ? 'schedpanel_' : `${a.id}_`)), `${a.id} 工具名前缀`)
  }
})
