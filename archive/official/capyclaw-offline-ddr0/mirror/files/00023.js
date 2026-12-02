/* __FW_LEGACY_COMPAT__ 1 —— legacy 兼容装载层（机械包装）。
 * 原作品代码原样内联于标记区（未改动一字节）；旧运行合同由本层适配为
 * 通用入口声明（mount/destroy 生命周期，恰一次）。生成器 =
 * scripts/legacy_stage_compat.py（幂等重生成，勿手改）。
 * 注：本注释禁出现入口调用字面量（服务端合同按文本计数）。 */
Work.register((function () {
    var mat = null;
    var MaterialRender = { register: function (d) { if (mat === null) mat = d; } };

/* ==== 原作品代码开始（原样内联，勿改动） ==== */
/* v7 static: 去掉时间轴自转，苹果静止，仅手动拖动/旋转播放翻转视角。 */
/* 素材：低多边形苹果（MaterialRender 纯渲染契约，3D orbit 素材）
 * 经纬网格苹果（两极凹陷 + 果柄 + 叶子），画家算法 + 单光源光照，
 * 声明 orbit:true —— 查看器里单指拖动即可旋转查看细节；
 * 不声明 timeline：素材静止，不随时间自转。
 * 任何项目可 MaterialRender.attach(canvas, 'lowpoly_apple', { orbit:true }) 引用。 */
(function () {
    var LAT = 9, LON = 14;   // 网格密度（低多边形观感）

    // 苹果轮廓：纬度角 φ ∈ [-π/2, π/2]，返回 { r, y }
    function profile(phi) {
        var r = Math.cos(phi), y = Math.sin(phi);
        r *= 1 + 0.16 * Math.cos(phi * 0.9);          // 中上部略鼓
        var dip = Math.exp(-Math.pow((Math.abs(phi) - Math.PI / 2) / 0.38, 2));
        y *= 1 - 0.34 * dip;                           // 两极凹陷
        r *= 1 + 0.10 * dip;                           // 凹陷边缘外翻
        return { r: r, y: y * 0.94 };
    }

    // 预生成网格顶点与三角面（含果柄、叶子）
    var verts = [], faces = [];
    var i, j;
    for (i = 0; i <= LAT; i++) {
        var phi = -Math.PI / 2 + (i / LAT) * Math.PI;
        var pr = profile(phi);
        for (j = 0; j < LON; j++) {
            var th = (j / LON) * Math.PI * 2;
            verts.push([pr.r * Math.cos(th), pr.y, pr.r * Math.sin(th)]);
        }
    }
    function vAt(a, b) { return verts[a * LON + ((b % LON + LON) % LON)]; }
    // 每个四边形剖成两个三角；逐面轻微色差（低多边形拼色感）
    function shadeSeed(a, b) { return ((a * 31 + b * 17) % 7) / 7; }
    for (i = 0; i < LAT; i++) {
        for (j = 0; j < LON; j++) {
            var k = (j + 1) % LON;
            var quad = [i * LON + j, i * LON + k, (i + 1) * LON + k, (i + 1) * LON + j];
            faces.push({ idx: [quad[0], quad[1], quad[2]], base: [225, 48, 46], seed: shadeSeed(i, j) });
            faces.push({ idx: [quad[0], quad[2], quad[3]], base: [225, 48, 46], seed: shadeSeed(i, k) });
        }
    }
    // 果柄：顶部凹陷处斜出的六棱柱
    var stemBase = [0, profile(Math.PI / 2).y - 0.02, 0];
    var stemTip = [0.16, 1.32, 0.05];
    var stemStart = verts.length;
    var s;
    for (s = 0; s < 6; s++) {
        var a0 = (s / 6) * Math.PI * 2;
        verts.push([stemBase[0] + Math.cos(a0) * 0.07, stemBase[1], stemBase[2] + Math.sin(a0) * 0.07]);
        verts.push([stemTip[0] + Math.cos(a0) * 0.05, stemTip[1], stemTip[2] + Math.sin(a0) * 0.05]);
    }
    for (s = 0; s < 6; s++) {
        var s2 = (s + 1) % 6;
        var b0 = stemStart + s * 2, t0 = stemStart + s * 2 + 1;
        var b1 = stemStart + s2 * 2, t1 = stemStart + s2 * 2 + 1;
        faces.push({ idx: [b0, b1, t1], base: [122, 74, 40], seed: 0.4 });
        faces.push({ idx: [b0, t1, t0], base: [122, 74, 40], seed: 0.4 });
    }
    // 叶子：柄尖旁的两片三角
    var leafStart = verts.length;
    verts.push([stemTip[0], stemTip[1] - 0.1, stemTip[2]]);
    verts.push([0.62, 1.18, 0.14]);
    verts.push([0.30, 0.98, 0.38]);
    verts.push([0.30, 1.06, -0.20]);
    faces.push({ idx: [leafStart, leafStart + 1, leafStart + 2], base: [86, 178, 74], seed: 0.55 });
    faces.push({ idx: [leafStart, leafStart + 3, leafStart + 1], base: [86, 178, 74], seed: 0.55 });

    var LIGHT = (function () {
        var l = Math.hypot(0.5, -0.75, 0.55);
        return [0.5 / l, -0.75 / l, 0.55 / l];
    })();

    function rot(v, rx, ry) {
        var x = v[0], y = v[1], z = v[2];
        var c = Math.cos(ry), sn = Math.sin(ry);
        var x1 = x * c + z * sn, z1 = -x * sn + z * c;
        c = Math.cos(rx); sn = Math.sin(rx);
        return [x1, y * c - z1 * sn, y * sn + z1 * c];
    }

    MaterialRender.register({
        id: 'lowpoly_apple',
        name: '低多边形苹果',
        width: 512,
        height: 512,
        orbit: true,
        render: function (ctx, w, h, t, orbit) {
            var rx = 0.30 + (orbit ? orbit.x : 0);
            var ry = (orbit ? orbit.y : 0);   // 静态朝向，仅手动拖动 / 旋转播放翻转
            var cx = w / 2, cy = h / 2 + h * 0.03;
            var scale = w * 0.30, dist = 4.6;
            var pts = verts.map(function (v) {
                var r = rot(v, rx, ry);
                var p = dist / (dist - r[2]);
                return { x: cx + r[0] * scale * p, y: cy - r[1] * scale * p, z: r[2] };
            });
            var order = faces.map(function (f) {
                var p0 = pts[f.idx[0]], p1 = pts[f.idx[1]], p2 = pts[f.idx[2]];
                var z = (p0.z + p1.z + p2.z) / 3;
                var a = rot(verts[f.idx[0]], rx, ry), b = rot(verts[f.idx[1]], rx, ry), c = rot(verts[f.idx[2]], rx, ry);
                var u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
                var q = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
                var n = [u[1] * q[2] - u[2] * q[1], u[2] * q[0] - u[0] * q[2], u[0] * q[1] - u[1] * q[0]];
                var l = Math.hypot(n[0], n[1], n[2]) || 1;
                return { f: f, z: z, n: [n[0] / l, n[1] / l, n[2] / l] };
            }).sort(function (p, q) { return p.z - q.z; });
            order.forEach(function (o) {
                var lum = 0.42 + 0.58 * Math.max(0, o.n[0] * LIGHT[0] + o.n[1] * LIGHT[1] + o.n[2] * LIGHT[2]);
                lum *= 0.92 + o.f.seed * 0.12;   // 逐面轻微色差
                var col = o.f.base;
                ctx.fillStyle = 'rgb(' + Math.round(col[0] * lum) + ',' + Math.round(col[1] * lum) + ',' + Math.round(col[2] * lum) + ')';
                ctx.beginPath();
                o.f.idx.forEach(function (vi, k) {
                    if (k === 0) ctx.moveTo(pts[vi].x, pts[vi].y);
                    else ctx.lineTo(pts[vi].x, pts[vi].y);
                });
                ctx.closePath(); ctx.fill();
            });
        }
    });
})();

/* ==== 原作品代码结束 ==== */

    var S = { ctx: null, wrap: null, canvas: null, g: null, raf: 0,
              t0: 0, orbit: { x: 0, y: -0.35 }, drag: null, card: null };

    function draw(now) {
        if (!S.g || !mat) return;
        var t = 0;
        if (mat.timeline && mat.period) {
            t = ((now - S.t0) / 1000) % mat.period;
        }
        try {
            mat.render(S.g, S.canvas.width, S.canvas.height, t, S.orbit);
        } catch (e) {
            console.warn('[compat] render:', e);
        }
        if (mat.timeline) {
            S.raf = requestAnimationFrame(draw);
        }
    }
    function layout() {
        if (!S.wrap || !S.canvas) return;
        var vw = S.ctx.stage.clientWidth || 512;
        var vh = S.ctx.stage.clientHeight || 512;
        var s = Math.min(vw / S.canvas.width, vh / S.canvas.height, 2);
        S.canvas.style.width = Math.round(S.canvas.width * s) + 'px';
        S.canvas.style.height = Math.round(S.canvas.height * s) + 'px';
    }
    function mount(ctx) {
        S.ctx = ctx;
        S.wrap = document.createElement('div');
        S.wrap.setAttribute('data-rg-owned', '1');
        S.wrap.style.cssText = 'position:absolute;inset:0;display:flex;align-items:center;'
            + 'justify-content:center;background:#101418;overflow:hidden;'
            + 'touch-action:none;';
        ctx.stage.appendChild(S.wrap);
        if (!mat || typeof mat.render !== 'function') {
            _card(S.wrap, "低多边形苹果", ['该素材未声明 MaterialRender 渲染契约，无法预览。', '素材由引用方作品内嵌使用（兼容装载层）。']);
            return;
        }
        S.canvas = document.createElement('canvas');
        S.canvas.setAttribute('data-rg-owned', '1');
        S.canvas.width = mat.width || 512;
        S.canvas.height = mat.height || 512;
        S.g = S.canvas.getContext('2d');
        S.wrap.appendChild(S.canvas);
        if (mat.orbit) {
            S.wrap.addEventListener('pointerdown', function (ev) {
                S.drag = { x: ev.clientX, y: ev.clientY, ox: S.orbit.x, oy: S.orbit.y };
            });
            S.wrap.addEventListener('pointermove', function (ev) {
                if (!S.drag) return;
                S.orbit.x = Math.max(-Math.PI, Math.min(Math.PI,
                    S.drag.ox + (ev.clientX - S.drag.x) * 0.008));
                S.orbit.y = Math.max(-1.4, Math.min(1.4,
                    S.drag.oy + (ev.clientY - S.drag.y) * 0.008));
                if (!mat.timeline) draw(performance.now());
            });
            var stop = function () { S.drag = null; };
            S.wrap.addEventListener('pointerup', stop);
            S.wrap.addEventListener('pointercancel', stop);
        }
        ctx.onBounds(layout);
        S.t0 = performance.now();
        layout();
        draw(performance.now());
    }
    function destroy() {
        if (S.raf) cancelAnimationFrame(S.raf);
        if (S.wrap && S.wrap.parentNode) S.wrap.parentNode.removeChild(S.wrap);
    }
    return { mount: mount, destroy: destroy };
})());
