Work.register({
  mount(ctx) {
    const stage = ctx.stage;
    const W = 1920, H = 1080;
    const THEME = {
      bg: '#0B1020',
      ink: '#F5F7FF',
      dim: '#9AA3C7',
      accent: '#5B8CFF',
      accent2: '#FFB65B'
    };

    const SLIDES = [
      {
        layout: 'cover',
        title: '380_V4 放映适配方案',
        points: [],
        sub: '让 380_V4 作品适配当前幻灯片播放条件'
      },
      {
        layout: 'bullets',
        title: '现状与目标',
        points: [
          '380_V4 为待适配作品',
          '目标：满足当前播放条件',
          '兼顾清晰度与流畅度',
          '输出可直接放映的版本'
        ],
        visual: 'left-right'
      },
      {
        layout: 'bigstat',
        title: '关键指标一览',
        points: [
          '分辨率与帧率达标',
          '加载时间控制在秒级',
          '兼容主流播放环境'
        ],
        stats: [
          { num: '1920×1080', label: '分辨率' },
          { num: '60fps', label: '帧率' },
          { num: '≤3s', label: '加载时间' }
        ]
      },
      {
        layout: 'split',
        title: '播放条件拆解',
        points: [
          '画面：比例与安全区',
          '音频：采样率与音量',
          '性能：内存与解码方式',
          '环境：浏览器与系统版本'
        ]
      },
      {
        layout: 'bullets',
        title: '适配改造要点',
        points: [
          '统一分辨率与帧率参数',
          '压缩素材体积',
          '补齐缺失的音频轨道',
          '加入播放前自检提示'
        ],
        visual: 'flow'
      },
      {
        layout: 'quote',
        title: '核心原则',
        points: ['先保证能播，再追求好看']
      },
      {
        layout: 'bullets',
        title: '验证与交付',
        points: [
          '多设备实机播放测试',
          '记录卡顿与异常点',
          '输出最终放映包',
          '附一页使用说明'
        ],
        visual: 'checklist'
      },
      {
        layout: 'end',
        title: '谢谢观看',
        points: ['380_V4 已就绪，随时可播'],
        sub: '— 放映适配方案 · 完 —'
      }
    ];

    const FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Helvetica Neue", Arial, sans-serif';

    // 注入样式（查重）
    if (!document.getElementById('deck-style-v4')) {
      const st = document.createElement('style');
      st.id = 'deck-style-v4';
      st.textContent = `
        .deck-frame { position: absolute; top: 50%; left: 50%; transform-origin: center center; }
        .deck-section {
          position: absolute; inset: 0; width: ${W}px; height: ${H}px;
          box-sizing: border-box; overflow: hidden;
          font-family: ${FONT};
          color: ${THEME.ink};
          background: ${THEME.bg};
        }
        .deck-section.anim { animation: deckIn .6s cubic-bezier(.22,.8,.28,1) both; }
        @keyframes deckIn {
          0% { opacity: 0; transform: translateY(28px) scale(.985); }
          100% { opacity: 1; transform: translateY(0) scale(1); }
        }
        .deck-chrome { position: absolute; z-index: 50; pointer-events: none; }
        .deck-dots { display: flex; gap: 12px; align-items: center; }
        .deck-dot { width: 12px; height: 12px; border-radius: 50%; background: rgba(154,163,199,.35); transition: all .3s; }
        .deck-dot.on { background: ${THEME.accent}; width: 34px; border-radius: 6px; }
        .deck-progress { height: 6px; background: rgba(154,163,199,.18); border-radius: 3px; overflow: hidden; }
        .deck-progress > i { display: block; height: 100%; background: linear-gradient(90deg, ${THEME.accent}, ${THEME.accent2}); border-radius: 3px; transition: width .4s ease; }
      `;
      document.head.appendChild(st);
    }

    // 构建舞台
    const frame = document.createElement('div');
    frame.className = 'deck-frame';
    frame.style.width = W + 'px';
    frame.style.height = H + 'px';

    let current = 0;
    const sections = [];

    function pad(n) { return n < 10 ? '0' + n : '' + n; }

    function slideHTML(s, idx) {
      const base = `position:absolute;inset:0;width:${W}px;height:${H}px;box-sizing:border-box;overflow:hidden;`;
      const bg = `background:radial-gradient(1200px 700px at 20% 10%, rgba(91,140,255,.16), transparent 60%), radial-gradient(1000px 800px at 90% 90%, rgba(255,182,91,.10), transparent 55%), ${THEME.bg};`;

      if (s.layout === 'cover') {
        return `<section class="deck-section" data-i="${idx}" style="${base}${bg}display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:0 160px;">
          <div style="font-size:22px;letter-spacing:.5em;color:${THEME.accent};margin-bottom:36px;">🎞️ DECK · 放映适配</div>
          <h1 style="margin:0;font-size:112px;font-weight:800;letter-spacing:.02em;line-height:1.1;background:linear-gradient(120deg,${THEME.ink},${THEME.accent});-webkit-background-clip:text;background-clip:text;color:transparent;">${s.title}</h1>
          <div style="margin-top:44px;width:120px;height:6px;border-radius:3px;background:linear-gradient(90deg,${THEME.accent},${THEME.accent2});"></div>
          <div style="margin-top:44px;font-size:30px;color:${THEME.dim};letter-spacing:.06em;">${s.sub}</div>
        </section>`;
      }

      if (s.layout === 'bigstat') {
        const stats = s.stats.map((x, i) => `
          <div style="flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:0 30px;">
            <div style="font-size:96px;font-weight:800;letter-spacing:.01em;color:${i === 1 ? THEME.accent2 : THEME.ink};">${x.num}</div>
            <div style="margin-top:22px;font-size:28px;color:${THEME.dim};letter-spacing:.08em;">${x.label}</div>
          </div>`).join(`<div style="width:2px;height:180px;background:rgba(154,163,199,.25);"></div>`);
        return `<section class="deck-section" data-i="${idx}" style="${base}${bg}padding:120px 160px;display:flex;flex-direction:column;">
          <h2 style="margin:0;font-size:64px;font-weight:800;letter-spacing:.02em;">${s.title}</h2>
          <div style="margin-top:28px;width:96px;height:6px;border-radius:3px;background:${THEME.accent};"></div>
          <div style="flex:1;display:flex;align-items:center;justify-content:center;margin-top:20px;">${stats}</div>
          <div style="display:flex;gap:56px;justify-content:center;color:${THEME.dim};font-size:26px;">${s.points.map(p => `<span>· ${p}</span>`).join('')}</div>
        </section>`;
      }

      if (s.layout === 'split') {
        const icons = ['🖼️', '🔊', '⚙️', '🌐'];
        const cells = s.points.map((p, i) => `
          <div style="display:flex;align-items:center;gap:26px;padding:44px 50px;border-radius:22px;background:rgba(255,255,255,.04);border:1px solid rgba(154,163,199,.18);">
            <div style="font-size:52px;width:80px;text-align:center;">${icons[i] || '•'}</div>
            <div style="font-size:34px;color:${THEME.ink};line-height:1.4;">${p}</div>
          </div>`).join('');
        return `<section class="deck-section" data-i="${idx}" style="${base}${bg}padding:120px 160px;display:flex;flex-direction:column;">
          <h2 style="margin:0;font-size:64px;font-weight:800;letter-spacing:.02em;">${s.title}</h2>
          <div style="margin-top:28px;width:96px;height:6px;border-radius:3px;background:${THEME.accent};"></div>
          <div style="flex:1;display:grid;grid-template-columns:1fr 1fr;grid-template-rows:1fr 1fr;gap:36px;margin-top:56px;">${cells}</div>
        </section>`;
      }

      if (s.layout === 'quote') {
        return `<section class="deck-section" data-i="${idx}" style="${base}${bg}display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:0 220px;">
          <div style="font-size:120px;color:${THEME.accent};opacity:.35;line-height:1;margin-bottom:10px;">“</div>
          <div style="font-size:84px;font-weight:800;line-height:1.35;letter-spacing:.02em;border:3px solid ${THEME.accent};border-radius:28px;padding:70px 90px;box-shadow:0 0 60px rgba(91,140,255,.18);">${s.points[0]}</div>
          <div style="margin-top:56px;font-size:26px;letter-spacing:.4em;color:${THEME.dim};">核心原则</div>
        </section>`;
      }

      if (s.layout === 'end') {
        return `<section class="deck-section" data-i="${idx}" style="${base}${bg}display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:0 160px;">
          <h1 style="margin:0;font-size:104px;font-weight:800;letter-spacing:.04em;">${s.title}</h1>
          <div style="margin-top:40px;width:120px;height:6px;border-radius:3px;background:linear-gradient(90deg,${THEME.accent},${THEME.accent2});"></div>
          <div style="margin-top:44px;font-size:34px;color:${THEME.accent2};letter-spacing:.04em;">${s.points[0]}</div>
          <div style="margin-top:120px;font-size:24px;color:${THEME.dim};letter-spacing:.3em;">${s.sub}</div>
        </section>`;
      }

      // bullets
      let list;
      if (s.visual === 'checklist') {
        list = s.points.map(p => `
          <li style="display:flex;align-items:center;gap:26px;font-size:38px;color:${THEME.ink};list-style:none;padding:22px 0;">
            <span style="display:inline-flex;align-items:center;justify-content:center;width:44px;height:44px;border-radius:10px;border:3px solid ${THEME.accent};color:${THEME.accent};font-size:28px;font-weight:800;">✓</span>
            <span>${p}</span>
          </li>`).join('');
      } else if (s.visual === 'flow') {
        list = s.points.map((p, i) => `
          <li style="display:flex;align-items:center;gap:24px;font-size:38px;color:${THEME.ink};list-style:none;padding:20px 0;">
            <span style="display:inline-flex;align-items:center;justify-content:center;width:52px;height:52px;border-radius:50%;background:${i % 2 ? THEME.accent2 : THEME.accent};color:${THEME.bg};font-size:26px;font-weight:800;">${i + 1}</span>
            <span>${p}</span>
            ${i < s.points.length - 1 ? `<span style="color:${THEME.dim};font-size:30px;margin-left:6px;">→</span>` : ''}
          </li>`).join('');
      } else if (s.visual === 'left-right') {
        const half = Math.ceil(s.points.length / 2);
        const left = s.points.slice(0, half);
        const right = s.points.slice(half);
        const col = (title, arr, color) => `
          <div style="flex:1;padding:56px 60px;border-radius:24px;background:rgba(255,255,255,.04);border:1px solid rgba(154,163,199,.18);">
            <div style="font-size:30px;letter-spacing:.2em;color:${color};margin-bottom:34px;">${title}</div>
            <ul style="margin:0;padding:0;">
              ${arr.map(p => `<li style="list-style:none;font-size:36px;color:${THEME.ink};padding:16px 0;display:flex;gap:18px;"><span style="color:${color};">·</span><span>${p}</span></li>`).join('')}
            </ul>
          </div>`;
        return `<section class="deck-section" data-i="${idx}" style="${base}${bg}padding:120px 160px;display:flex;flex-direction:column;">
          <h2 style="margin:0;font-size:64px;font-weight:800;letter-spacing:.02em;">${s.title}</h2>
          <div style="margin-top:28px;width:96px;height:6px;border-radius:3px;background:${THEME.accent};"></div>
          <div style="flex:1;display:flex;gap:40px;margin-top:56px;align-items:stretch;">
            ${col('现 状', left, THEME.dim)}
            ${col('目 标', right, THEME.accent2)}
          </div>
        </section>`;
      } else {
        list = s.points.map(p => `
          <li style="display:flex;align-items:center;gap:26px;font-size:40px;color:${THEME.ink};list-style:none;padding:24px 0;">
            <span style="width:14px;height:14px;border-radius:50%;background:${THEME.accent};flex:0 0 auto;"></span>
            <span>${p}</span>
          </li>`).join('');
      }

      return `<section class="deck-section" data-i="${idx}" style="${base}${bg}padding:120px 160px;display:flex;flex-direction:column;">
        <h2 style="margin:0;font-size:64px;font-weight:800;letter-spacing:.02em;">${s.title}</h2>
        <div style="margin-top:28px;width:96px;height:6px;border-radius:3px;background:${THEME.accent};"></div>
        <ul style="margin:56px 0 0;padding:0;flex:1;display:flex;flex-direction:column;justify-content:center;">${list}</ul>
      </section>`;
    }

    // 渲染所有 section
    SLIDES.forEach((s, i) => {
      const wrap = document.createElement('div');
      wrap.innerHTML = slideHTML(s, i);
      const sec = wrap.firstElementChild;
      sections.push(sec);
      frame.appendChild(sec);
    });

    // 常驻铬件
    const progress = document.createElement('div');
    progress.className = 'deck-chrome deck-progress';
    progress.style.left = '160px';
    progress.style.right = '160px';
    progress.style.top = '54px';
    progress.innerHTML = '<i style="width:0%"></i>';

    const pageNum = document.createElement('div');
    pageNum.className = 'deck-chrome';
    pageNum.style.right = '160px';
    pageNum.style.top = '80px';
    pageNum.style.fontSize = '26px';
    pageNum.style.letterSpacing = '.1em';
    pageNum.style.color = THEME.dim;

    const dots = document.createElement('div');
    dots.className = 'deck-chrome deck-dots';
    dots.style.left = '50%';
    dots.style.bottom = '54px';
    dots.style.transform = 'translateX(-50%)';
    SLIDES.forEach(() => {
      const d = document.createElement('div');
      d.className = 'deck-dot';
      dots.appendChild(d);
    });

    frame.appendChild(progress);
    frame.appendChild(pageNum);
    frame.appendChild(dots);
    stage.appendChild(frame);

    function render() {
      sections.forEach((sec, i) => {
        const on = i === current;
        sec.style.display = on ? 'block' : 'none';
        sec.classList.remove('anim');
        if (on) {
          // 触发重排以重挂动画
          void sec.offsetWidth;
          sec.classList.add('anim');
        }
      });
      const pct = SLIDES.length > 1 ? (current / (SLIDES.length - 1)) * 100 : 100;
      progress.querySelector('i').style.width = pct + '%';
      pageNum.textContent = pad(current + 1) + ' / ' + pad(SLIDES.length);
      Array.from(dots.children).forEach((d, i) => {
        d.classList.toggle('on', i === current);
      });
    }

    function go(n) {
      const next = Math.max(0, Math.min(SLIDES.length - 1, n));
      if (next === current) return;
      current = next;
      render();
    }

    function next() { go(current + 1); }
    function prev() { go(current - 1); }

    // 尺寸适配
    let scale = 1;
    function layout() {
      const b = ctx.bounds;
      const s = Math.min(b.w / W, b.h / H);
      scale = s;
      frame.style.transform = `translate(-50%, -50%) scale(${s})`;
    }

    // 键盘
    function onKey(e) {
      const k = e.key;
      if (k === 'ArrowRight' || k === 'ArrowDown' || k === ' ' || k === 'Spacebar' || k === 'PageDown') {
        e.preventDefault(); next();
      } else if (k === 'ArrowLeft' || k === 'ArrowUp' || k === 'PageUp') {
        e.preventDefault(); prev();
      } else if (k === 'Home') {
        e.preventDefault(); go(0);
      } else if (k === 'End') {
        e.preventDefault(); go(SLIDES.length - 1);
      }
    }
    document.addEventListener('keydown', onKey);

    // 点击
    function onPointer(e) {
      const rect = stage.getBoundingClientRect();
      const x = e.clientX - rect.left;
      if (x < rect.width / 4) prev();
      else next();
    }
    stage.addEventListener('pointerdown', onPointer);

    const offBounds = ctx.onBounds(function () { layout(); });

    layout();
    render();

    ctx._deckCleanup = function () {
      document.removeEventListener('keydown', onKey);
      stage.removeEventListener('pointerdown', onPointer);
      if (typeof offBounds === 'function') offBounds();
    };
  },

  destroy(ctx) {
    if (ctx._deckCleanup) {
      ctx._deckCleanup();
      ctx._deckCleanup = null;
    }
    ctx.stage.innerHTML = '';
  }
});