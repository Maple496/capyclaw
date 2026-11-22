/* 小王子：星辰之旅 · 第一章 B-612 —— 容器内嵌可玩入口（2026-11-14 上架）。
 * 原作：B 站 toy《小王子：星辰之旅 · 第一章 B-612》（Unity WebGPU），
 * 作者 Sac_beflame = 本人。原站内容经 port-8222 littleprince-relay 流式
 * 中转到本站同源路径 /apps/works/3902/（全响应 ACAO 补头 + 沙箱存储垫片
 * 注入 + .bundle→.unityweb 补位；详见登记作品 WORKS-3902 与
 * applications/port-8222/）。
 * 形态 = 舞台内嵌 iframe：同源 https 无混合内容，CSP frame-src 'self'
 * 同源放行；沙箱 opaque origin 的 caches/indexedDB 缺失由中转侧 shim.js
 * 解决（UnityCache 拒绝即失败的兜底）。 */
Work.register({
    mount(ctx) {
        var base = String((window.__CFG && window.__CFG.origin) || '');
        if (!base) base = 'https://ddr0.com';
        var f = document.createElement('iframe');
        f.src = base + '/apps/works/3902/';
        f.setAttribute('allowfullscreen', '');
        f.setAttribute('allow', 'autoplay; fullscreen; gamepad; pointer-lock');
        f.style.cssText = 'position:absolute;top:0;left:0;width:100%;'
            + 'height:100%;border:none;background:#0e1230;';
        ctx.stage.appendChild(f);
        ctx.ready();
    }
});
