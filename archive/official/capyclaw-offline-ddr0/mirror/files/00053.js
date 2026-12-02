/**
 * @caps flow-kit
 * 图谱装饰器套件 —— 只读查看版（V12，复刻 WORKS-2521 Flow 编排台的画布视图）。
 * 宿主作品 META view.decorator 钉版引用本套件后，WorkView 舞台经
 * /version/<n>/decorator.js 端点下发本套件字节，把作品的 view.source 数据
 * （裸 JSON 直供 ctx.viewDoc，围栏物化保底）渲染成只读编排画布。
 *
 * V12（2026-09-28，用户裁定「参考 2522 背后那台程序复刻查看功能」）：
 * 视觉与走线复刻 2521 编辑器——同款点阵画布 / 半透明节点卡 / 空进实出
 * 端口 / bezier 走线（同侧外弓·异侧顺流·回流 U 绕 + 扇出分层 + 叠边排斥）
 * / when 守卫虚线 / 边界出入门。零编辑面：无工具栏、无拖节点、无拉线、
 * 无右键菜单；查看交互 = 平移 / 滚轮缩放 / 双击适配 / 点选高亮 /
 * 双击节点开只读参数卡。
 * 主题跟随：桥 fw:theme 推送 + theme-query 补拉（亮暗 token 同 2521）。
 * 守卫形注册：主文档无 Work 全局，typeof 判定后再注册。
 * 舞台契约：不改写宿主 stage 定位（absolute/inset:0 撑高），只追加子层。
 */
(function () {
    'use strict';

    /* ---------- 主题令牌（同 2521 tokens.css 子集；亮值默认、暗值翻转） ---------- */
    var CSS_TEXT = [
        ':root{--primary:#5C4033;--primary-2:#3E2A20;--text-1:#5C4033;',
        ' --text-2:#7A5C47;--text-3:#9C7E68;--text-muted:#B5987F;',
        ' --border:#DCE3EC;--border-soft:#E4EAF1;--neu-bg:#E0E5EC;',
        ' --neu-inset:#D1D9E6;--neu-radius-sub:16px;}',
        ':root[data-theme="dark"]{color-scheme:dark;--primary:#C89E6E;',
        ' --primary-2:#E2C29B;--text-1:#F2F2F2;--text-2:#C9C9C9;',
        ' --text-3:#999999;--text-muted:#6E6E6E;--border:#3A3A3A;',
        ' --border-soft:#303030;--neu-bg:#1A1A1A;--neu-inset:#131313;}',
        '*{box-sizing:border-box;}',
        '.flowed-canvas{position:absolute;inset:0;overflow:hidden;',
        ' touch-action:none;background:var(--neu-bg);',
        ' font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",',
        ' "PingFang SC","Microsoft YaHei",sans-serif;color:var(--text-1);}',
        '.flowed-canvas::before{content:"";position:absolute;inset:0;',
        ' background-image:radial-gradient(circle,var(--text-3) 1px,',
        ' transparent 1.4px);background-size:22px 22px;opacity:.26;',
        ' pointer-events:none;z-index:0;}',
        '.flowed-world{position:absolute;left:0;top:0;transform-origin:0 0;z-index:1;}',
        '.flowed-edges{position:absolute;left:0;top:0;overflow:visible;}',
        '.flowed-edge-hit{fill:none;stroke:transparent;stroke-width:14;}',
        '.flowed-edge-line{fill:none;stroke:var(--text-2);stroke-width:2;opacity:.9;}',
        '.flowed-edge.selected .flowed-edge-line{stroke:#f6ad55;stroke-width:3;}',
        '.flowed-edge-guard .flowed-edge-line{stroke-dasharray:7 5;}',
        '.flowed-edge-whenlabel{fill:#b794f4;font-size:11px;font-weight:600;}',
        '.flowed-node{position:absolute;width:180px;height:40px;',
        ' background:color-mix(in srgb,var(--neu-bg) 55%,transparent);',
        ' background:rgba(224,229,236,.55);',
        ' border:1px solid var(--border-soft);border-radius:var(--neu-radius-sub);',
        ' box-shadow:3px 3px 7px rgba(163,177,198,.45);cursor:default;}',
        ':root[data-theme="dark"] .flowed-node{background:rgba(26,26,26,.62);',
        ' box-shadow:3px 3px 7px rgba(0,0,0,.5);}',
        '.flowed-node.selected{border-color:#f6ad55;',
        ' box-shadow:0 0 0 2px rgba(246,173,85,.35);}',
        '.flowed-node-head{display:flex;align-items:center;gap:6px;padding:6px 8px;',
        ' height:100%;font-size:12px;border-radius:inherit;}',
        '.flowed-node-type{font-size:10px;padding:1px 6px;border-radius:4px;',
        ' background:#2b6cb0;color:#fff;flex-shrink:0;}',
        '.flowed-node-type.t-pyfunc{background:#2f855a;}',
        '.flowed-node-id{flex:1;overflow:hidden;text-overflow:ellipsis;',
        ' white-space:nowrap;font-weight:600;}',
        '.flowed-port{position:absolute;top:50%;margin-top:-8px;width:16px;',
        ' height:16px;border-radius:50%;border:2px solid var(--text-3);}',
        '.flowed-port.in{left:-7px;background:transparent;',
        ' border-color:var(--primary);}',
        '.flowed-port.out{right:-7px;background:var(--primary);}',
        '.flowed-bport{position:absolute;top:50%;width:16px;height:16px;',
        ' margin-top:-8px;z-index:6;}',
        '.flowed-bport.in{left:9px;}',
        '.flowed-bport.out{right:9px;}',
        '.flowed-bport::before{content:"";position:absolute;inset:0;',
        ' border-radius:50%;background:var(--neu-bg);border:2px solid var(--text-3);}',
        '.flowed-bport.in::before{background:transparent;',
        ' border-color:var(--primary);}',
        '.flowed-bport.out::before{background:var(--primary);}',
        '.flowed-hint{position:absolute;left:12px;top:10px;z-index:8;',
        ' font-size:12px;opacity:.6;pointer-events:none;}',
        '.flowed-card{position:absolute;right:12px;top:12px;z-index:9;',
        ' width:min(340px,72%);max-height:calc(100% - 24px);overflow:auto;',
        ' background:color-mix(in srgb,var(--neu-bg) 92%,transparent);',
        ' border:1px solid var(--border-soft);border-radius:var(--neu-radius-sub);',
        ' box-shadow:5px 5px 10px rgba(163,177,198,.5);padding:12px 14px;',
        ' font-size:12px;line-height:1.55;}',
        ':root[data-theme="dark"] .flowed-card{background:rgba(26,26,26,.94);',
        ' box-shadow:5px 5px 10px rgba(0,0,0,.55);}',
        '.flowed-card h4{margin:0 0 6px;font-size:13px;display:flex;',
        ' align-items:center;gap:6px;}',
        '.flowed-card-close{margin-left:auto;border:none;background:transparent;',
        ' color:inherit;font-size:16px;cursor:pointer;line-height:1;padding:2px 6px;}',
        '.flowed-card pre{margin:4px 0 8px;padding:8px;white-space:pre-wrap;',
        ' word-break:break-all;background:var(--neu-inset);border-radius:8px;',
        ' font-size:11px;max-height:180px;overflow:auto;color:var(--text-1);',
        ' -webkit-user-select:text;user-select:text;}',
        '.flowed-card .k{color:var(--text-3);margin-right:4px;}',
        '.flowed-empty{position:absolute;inset:0;display:flex;align-items:center;',
        ' justify-content:center;font-size:13px;opacity:.6;padding:20px;',
        ' text-align:center;}',
    ].join('\n');

    var NODE_W = 180, NODE_H = 40, PORT_CY = NODE_H / 2;
    var CANVAS_IN = '__canvas_in', CANVAS_OUT = '__canvas_out';
    var TYPE_LABELS = { pyfunc: '函数' };

    function parseDoc(md) {
        md = String(md || '').trim();
        if (!md) return null;
        var m = /```(?:workflow|workflow-source)[ \t]*\r?\n([\s\S]*?)```/
            .exec(md);
        var body = m ? m[1] : (/^[\{\[]/.test(md) ? md : '');
        if (!body) return null;
        try {
            var g = JSON.parse(body);
        } catch (e) { return null; }
        if (!g || !Array.isArray(g.nodes) || !g.nodes.length) return null;
        return g;
    }

    /* 缺坐标网格补排（有坐标尊重坐标） */
    function layout(g) {
        var nodes = g.nodes.slice();
        var cols = Math.max(1, Math.ceil(Math.sqrt(nodes.length)));
        nodes.forEach(function (n, i) {
            if (typeof n.x !== 'number') n.x = (i % cols) * 260 + 60;
            if (typeof n.y !== 'number') n.y = Math.floor(i / cols) * 120 + 60;
        });
        return g;
    }

    /* ---------- 走线（复刻 2521 flow-alg-edges：纯函数） ---------- */
    function branchOf(a, b, fa, fb) {
        if (fa === fb) return 'bow';
        return (b.x >= a.x) === (fa > 0) ? 'flow' : 'back';
    }
    function shiftC(c, a, b) {
        var k = a.spread == null ? (b.spread || 0) : a.spread;
        if (!k) return c;
        var vx = b.x - a.x, vy = b.y - a.y;
        var vl = Math.sqrt(vx * vx + vy * vy);
        var nx = vl > 0.001 ? -vy / vl : 0;
        var ny = vl > 0.001 ? vx / vl : 1;
        return { c1x: c.c1x + nx * k, c1y: c.c1y + ny * k,
                 c2x: c.c2x + nx * k, c2y: c.c2y + ny * k };
    }
    function controls(a, b) {
        var fa = a.face == null ? 1 : a.face;
        var fb = b.face == null ? -1 : b.face;
        if (fa === fb) {
            var span = Math.max(Math.abs(b.x - a.x), Math.abs(b.y - a.y));
            var mul = a.bowMul == null ? 1 : a.bowMul;
            var bow = Math.max(60, Math.min(190, span * 0.62)) * mul;
            bow = Math.min(bow, 240);
            return { c1x: a.x + fa * bow, c1y: a.y,
                     c2x: b.x + fb * bow, c2y: b.y };
        }
        var dx = Math.max(50, Math.abs(b.x - a.x) / 2);
        if (branchOf(a, b, fa, fb) === 'flow') {
            return shiftC({ c1x: a.x + fa * dx, c1y: a.y,
                            c2x: b.x + fb * dx, c2y: b.y }, a, b);
        }
        var dy = Math.min(160, Math.max(60, dx / 2));
        var dir = b.y >= a.y ? 1 : -1;
        return shiftC({ c1x: a.x, c1y: a.y + dy * dir,
                        c2x: b.x, c2y: b.y + dy * dir }, a, b);
    }
    function pathC(a, c, b) {
        return 'M ' + a.x + ' ' + a.y + ' C ' + c.c1x + ' ' + c.c1y
            + ', ' + c.c2x + ' ' + c.c2y + ', ' + b.x + ' ' + b.y;
    }
    function geom(pa, pb) {
        var c = controls(pa, pb);
        return { d: pathC(pa, c, pb),
                 pa: pa, pb: pb, c: c };
    }
    function lineD(g) {
        var ex = g.pb.x - g.c.c2x, ey = g.pb.y - g.c.c2y;
        var tl = Math.sqrt(ex * ex + ey * ey);
        if (tl < 0.001) { ex = 1; ey = 0; } else { ex /= tl; ey /= tl; }
        return pathC(g.pa, g.c, { x: g.pb.x - ex * 9, y: g.pb.y - ey * 9 });
    }
    /* 同源同面扇出分层 */
    function computeLanes(conns, anchorOf, keyOf) {
        var groups = {};
        (conns || []).forEach(function (c) {
            var a = anchorOf(c.from, true);
            if (!a) return;
            var f = a.face == null ? 1 : (a.face > 0 ? 1 : 0);
            var key = c.from + '\u0000' + f;
            (groups[key] = groups[key] || []).push({ c: c, a: a });
        });
        var lane = {};
        Object.keys(groups).forEach(function (k) {
            var list = groups[k];
            if (list.length < 2) return;
            var f = k.indexOf('\u00001') >= 0 ? 1 : -1;
            list.forEach(function (it) {
                var t = anchorOf(it.c.to, false);
                if (t) it.ang = Math.atan2(t.y - it.a.y, (t.x - it.a.x) * f);
            });
            list.sort(function (x, y) { return x.ang - y.ang; });
            list.forEach(function (it, i) {
                lane[keyOf(it.c)] = 1 + 0.55 * (list.length - 1 - i);
            });
        });
        return lane;
    }

    /* ---------- 只读画布 ---------- */
    var svgNS = 'http://www.w3.org/2000/svg';

    function mount(ctx) {
        var stage = ctx.stage;
        var doc = document;
        var style = doc.createElement('style');
        style.textContent = CSS_TEXT;
        doc.head.appendChild(style);

        /* 主题跟随（同 2521：fw:theme 推送 + theme-query 补拉） */
        function onThemeMode(mode) {
            doc.documentElement.setAttribute('data-theme',
                mode === 'dark' ? 'dark' : 'light');
        }
        window.addEventListener('message', function (e) {
            var d = e.data;
            if (d && d.type === 'fw:theme') onThemeMode(d.mode);
        });

        var g = parseDoc(ctx.viewDoc || ctx.doc);
        var title = (ctx.work && ctx.work.ref) || '';
        if (!g) {
            var emp = doc.createElement('div');
            emp.className = 'flowed-empty';
            emp.textContent = (title ? title + ' · ' : '')
                + '无工作流数据（view.source 分节为空）';
            stage.appendChild(emp);
            if (typeof ctx.ready === 'function') ctx.ready();
            return;
        }
        layout(g);
        onThemeMode(window.__fw_theme_guess || 'light');
        try { parent.postMessage({ type: 'theme-query' }, '*'); }
        catch (e) { /* 父已离场 */ }

        var canvas = doc.createElement('div');
        canvas.className = 'flowed-canvas';
        stage.appendChild(canvas);
        var hint = doc.createElement('div');
        hint.className = 'flowed-hint';
        hint.textContent = (g.name || title ? (g.name || title) + ' · ' : '')
            + '只读 · 拖动平移 · 滚轮缩放 · 双击适配 · 双击节点看参数';
        canvas.appendChild(hint);

        var world = doc.createElement('div');
        world.className = 'flowed-world';
        canvas.appendChild(world);
        var svg = doc.createElementNS(svgNS, 'svg');
        svg.setAttribute('class', 'flowed-edges');
        world.appendChild(svg);

        /* 箭头 marker（同 2521：userSpaceOnUse，不随线宽变） */
        var defs = doc.createElementNS(svgNS, 'defs');
        ['flowed-arrow', 'flowed-arrow-sel'].forEach(function (id, i) {
            var mk = doc.createElementNS(svgNS, 'marker');
            mk.setAttribute('id', id);
            mk.setAttribute('viewBox', '0 0 10 10');
            mk.setAttribute('refX', '10');
            mk.setAttribute('refY', '5');
            mk.setAttribute('markerWidth', '11');
            mk.setAttribute('markerHeight', '11');
            mk.setAttribute('markerUnits', 'userSpaceOnUse');
            mk.setAttribute('orient', 'auto');
            mk.setAttribute('style', 'fill:' + (i ? '#f6ad55' : 'var(--text-2)')
                + ';fill-opacity:1');
            var tri = doc.createElementNS(svgNS, 'path');
            tri.setAttribute('d', 'M0,0 L10,5 L0,10 Z');
            mk.appendChild(tri);
            defs.appendChild(mk);
        });
        svg.appendChild(defs);

        var byId = {};
        g.nodes.forEach(function (n) { byId[n.id] = n; });

        var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        g.nodes.forEach(function (n) {
            minX = Math.min(minX, n.x); minY = Math.min(minY, n.y);
            maxX = Math.max(maxX, n.x + NODE_W);
            maxY = Math.max(maxY, n.y + NODE_H);
        });
        var W = Math.max(maxX + 300, 2000), H = Math.max(maxY + 300, 1600);
        svg.setAttribute('width', W);
        svg.setAttribute('height', H);
        svg.style.width = W + 'px';
        svg.style.height = H + 'px';

        /* 边界出入门（屏幕钉位；__canvas_in/out 边锚在其圆心） */
        var inDot = doc.createElement('div');
        inDot.className = 'flowed-bport in';
        var outDot = doc.createElement('div');
        outDot.className = 'flowed-bport out';
        canvas.appendChild(inDot);
        canvas.appendChild(outDot);

        /* 视图态（平移/缩放；世界坐标静态、边界边随镜头重算） */
        var panX = 0, panY = 0, zoom = 1;
        function applyTransform() {
            world.style.transform = 'translate(' + panX + 'px,' + panY
                + 'px) scale(' + zoom + ')';
            syncBound();
        }
        function toWorld(cx, cy) {
            var r = canvas.getBoundingClientRect();
            return { x: (cx - r.left - panX) / zoom,
                     y: (cy - r.top - panY) / zoom };
        }
        function boundWorldPos(side) {
            var d = side === 'in' ? inDot : outDot;
            var r = d.getBoundingClientRect(), cr = canvas.getBoundingClientRect();
            return { x: (r.left + r.width / 2 - cr.left - panX) / zoom,
                     y: (r.top + r.height / 2 - cr.top - panY) / zoom };
        }

        function anchorPt(id, isFrom) {
            if (id === CANVAS_IN) { var p = boundWorldPos('in'); p.face = 1; return p; }
            if (id === CANVAS_OUT) { var q = boundWorldPos('out'); q.face = -1; return q; }
            var n = byId[id];
            if (!n) return null;
            var out = isFrom;
            return { x: n.x + (out ? NODE_W : 2), y: n.y + PORT_CY,
                     face: out ? 1 : -1 };
        }

        var nodeEls = {};
        g.nodes.forEach(function (n) {
            var div = doc.createElement('div');
            div.className = 'flowed-node';
            div.style.left = n.x + 'px';
            div.style.top = n.y + 'px';
            div.setAttribute('data-id', n.id);
            var head = doc.createElement('div');
            head.className = 'flowed-node-head';
            var badge = doc.createElement('span');
            badge.className = 'flowed-node-type t-' + n.type;
            badge.textContent = n.tag || TYPE_LABELS[n.type] || n.type;
            if (n.color) badge.style.background = n.color;
            head.appendChild(badge);
            var idEl = doc.createElement('span');
            idEl.className = 'flowed-node-id';
            idEl.textContent = n.id;
            head.appendChild(idEl);
            div.appendChild(head);
            var pin = doc.createElement('span');
            pin.className = 'flowed-port in';
            var pout = doc.createElement('span');
            pout.className = 'flowed-port out';
            div.appendChild(pin);
            div.appendChild(pout);
            world.appendChild(div);
            nodeEls[n.id] = div;
        });

        var conns = (Array.isArray(g.edges) ? g.edges : []).filter(function (e) {
            var known = function (x) { return byId[x] || x === CANVAS_IN
                || x === CANVAS_OUT; };
            return known(e.from) && known(e.to);
        }).map(function (e) {
            return { from: e.from, to: e.to, when: e.when || '' };
        });
        function keyOf(c) { return c.from + '|' + c.to; }

        var lane = computeLanes(conns, anchorPt, keyOf);
        var wlpSeq = 0;
        var boundEdgeEls = [];
        conns.forEach(function (c) {
            var aA = anchorPt(c.from, true);
            var aB = anchorPt(c.to, false);
            if (!aA || !aB) return;
            var lm = lane[keyOf(c)];
            if (lm != null) aA.bowMul = lm;
            var gm = geom(aA, aB);
            var ge = doc.createElementNS(svgNS, 'g');
            var guard = !!(c.when && String(c.when).trim());
            ge.setAttribute('class', 'flowed-edge'
                + (guard ? ' flowed-edge-guard' : ''));
            var hit = doc.createElementNS(svgNS, 'path');
            hit.setAttribute('class', 'flowed-edge-hit');
            hit.setAttribute('d', gm.d);
            var line = doc.createElementNS(svgNS, 'path');
            line.setAttribute('class', 'flowed-edge-line');
            line.setAttribute('d', lineD(gm));
            line.setAttribute('marker-end', 'url(#flowed-arrow)');
            line.setAttribute('id', 'flowed-wlp-' + (++wlpSeq));
            ge.appendChild(hit);
            ge.appendChild(line);
            if (guard) {
                var wtxt = String(c.when).trim();
                var whenEl = doc.createElementNS(svgNS, 'text');
                whenEl.setAttribute('class', 'flowed-edge-whenlabel');
                var tp = doc.createElementNS(svgNS, 'textPath');
                tp.setAttribute('href', '#' + line.id);
                tp.setAttribute('startOffset', '50%');
                tp.setAttribute('text-anchor', 'middle');
                var ts = doc.createElementNS(svgNS, 'tspan');
                ts.setAttribute('dy', '-6');
                ts.textContent = wtxt.length > 24
                    ? wtxt.slice(0, 24) + '…' : wtxt;
                tp.appendChild(ts);
                whenEl.appendChild(tp);
                ge.appendChild(whenEl);
            }
            ge.addEventListener('pointerdown', function (ev) {
                ev.stopPropagation();
                selectEdge(ge);
            });
            svg.appendChild(ge);
            if (c.from === CANVAS_IN || c.to === CANVAS_OUT
                    || c.from === CANVAS_OUT || c.to === CANVAS_IN) {
                boundEdgeEls.push({ c: c, ge: ge, gm: gm });
            }
        });

        function syncBound() {
            boundEdgeEls.forEach(function (b) {
                var aA = anchorPt(b.c.from, true);
                var aB = anchorPt(b.c.to, false);
                if (!aA || !aB) return;
                var lm = lane[keyOf(b.c)];
                if (lm != null) aA.bowMul = lm;
                b.gm.pa = aA; b.gm.pb = aB; b.gm.c = controls(aA, aB);
                var d = b.gm.d = pathC(aA, b.gm.c, aB);
                var ld = lineD(b.gm);
                b.ge.querySelector('.flowed-edge-hit').setAttribute('d', d);
                var ln = b.ge.querySelector('.flowed-edge-line');
                ln.setAttribute('d', ld);
            });
        }

        /* ---------- 查看交互：平移 / 缩放 / 适配 / 只读选择 ---------- */
        var selNode = null, selEdge = null, card = null;
        function selectNode(id) {
            if (selNode) nodeEls[selNode].classList.remove('selected');
            if (selEdge) { selEdge.classList.remove('selected'); selEdge = null; }
            selNode = id;
            if (id) nodeEls[id].classList.add('selected');
        }
        function selectEdge(ge) {
            if (selEdge) selEdge.classList.remove('selected');
            if (selNode) {
                nodeEls[selNode].classList.remove('selected');
                selNode = null;
            }
            selEdge = ge;
            ge.classList.add('selected');
        }
        function closeCard() {
            if (card) { card.parentNode.removeChild(card); card = null; }
        }
        function esc(el) {
            return String(el).replace(/&/g, '&amp;').replace(/</g, '&lt;')
                .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        }
        function field(label, val) {
            if (val == null || val === '') return '';
            var s = typeof val === 'string' ? val : JSON.stringify(val, null, 1);
            return '<div><span class="k">' + esc(label) + '</span></div>'
                + '<pre>' + esc(s.length > 4000 ? s.slice(0, 4000) + '\n…' : s)
                + '</pre>';
        }
        function openCard(n) {
            closeCard();
            card = doc.createElement('div');
            card.className = 'flowed-card';
            var ins = conns.filter(function (c) { return c.to === n.id; })
                .map(function (c) { return c.from + (c.when ? '（' + c.when + '）' : ''); });
            var outs = conns.filter(function (c) { return c.from === n.id; })
                .map(function (c) { return c.to + (c.when ? '（' + c.when + '）' : ''); });
            card.innerHTML = '<h4><span class="flowed-node-type t-' + esc(n.type)
                + '">' + esc(n.tag || TYPE_LABELS[n.type] || n.type)
                + '</span>' + esc(n.id)
                + '<button class="flowed-card-close" aria-label="关闭">×</button></h4>'
                + field('tool', n.tool)
                + field('args', n.args)
                + field('prompt', n.prompt)
                + field('answer', n.answer)
                + field('code', n.code)
                + ((n.temperature != null || n.max_tokens != null)
                    ? '<div><span class="k">参数</span> '
                      + 'temperature=' + esc(n.temperature != null ? n.temperature : '—')
                      + ' · max_tokens=' + esc(n.max_tokens != null ? n.max_tokens : '—')
                      + (n.output ? ' · output=' + esc(n.output) : '') + '</div>' : '')
                + field('入边', ins.join('、')) + field('出边', outs.join('、'));
            card.querySelector('.flowed-card-close')
                .addEventListener('click', closeCard);
            canvas.appendChild(card);
        }

        canvas.addEventListener('pointerdown', function (ev) {
            if (ev.target && ev.target.closest
                    && ev.target.closest('.flowed-node,.flowed-edge,.flowed-card')) {
                return;
            }
            canvas.setPointerCapture(ev.pointerId);
            var sx = ev.clientX - panX, sy = ev.clientY - panY;
            function mv(e2) {
                panX = e2.clientX - sx;
                panY = e2.clientY - sy;
                applyTransform();
            }
            function up() {
                canvas.removeEventListener('pointermove', mv);
                canvas.removeEventListener('pointerup', up);
            }
            canvas.addEventListener('pointermove', mv);
            canvas.addEventListener('pointerup', up);
        });
        canvas.addEventListener('wheel', function (ev) {
            ev.preventDefault();
            var r = canvas.getBoundingClientRect();
            var cx = ev.clientX - r.left, cy = ev.clientY - r.top;
            var nz = Math.max(0.2, Math.min(2.5,
                zoom * (ev.deltaY < 0 ? 1.1 : 0.9)));
            var wx = (cx - panX) / zoom, wy = (cy - panY) / zoom;
            zoom = nz;
            panX = cx - wx * zoom;
            panY = cy - wy * zoom;
            applyTransform();
        }, { passive: false });

        function fit() {
            var r = canvas.getBoundingClientRect();
            var z = Math.min(1.4, Math.min(
                (r.width - 60) / Math.max(200, maxX - minX),
                (r.height - 20) / Math.max(140, maxY - minY)));
            z = Math.max(0.2, z);
            panX = (r.width - (maxX - minX) * z) / 2 - minX * z;
            panY = (r.height - (maxY - minY) * z) / 2 - minY * z;
            zoom = z;
            applyTransform();
        }
        canvas.addEventListener('dblclick', function (ev) {
            if (ev.target && ev.target.closest
                    && ev.target.closest('.flowed-node,.flowed-edge,.flowed-card')) {
                return;
            }
            fit();
        });
        Object.keys(nodeEls).forEach(function (id) {
            nodeEls[id].addEventListener('pointerdown', function (ev) {
                ev.stopPropagation();
                selectNode(id);
            });
            nodeEls[id].addEventListener('dblclick', function (ev) {
                ev.stopPropagation();
                selectNode(id);
                openCard(byId[id]);
            });
        });
        window.addEventListener('keydown', function (ev) {
            if (ev.key === 'Escape') {
                closeCard();
                selectNode(null);
                if (selEdge) { selEdge.classList.remove('selected'); selEdge = null; }
            }
        });

        applyTransform();
        requestAnimationFrame(function () { requestAnimationFrame(fit); });
        if (typeof ctx.ready === 'function') ctx.ready();
    }

    /* 守卫形注册（主文档无 Work 全局；WorkView 沙箱内有） */
    if (typeof Work !== 'undefined' && Work && typeof Work.register === 'function') {
        Work.register({ mount: mount });
    }
})();