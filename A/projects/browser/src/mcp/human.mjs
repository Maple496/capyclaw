/**
 * 拟人操作与反自动化指纹（纯函数 + 可注入 RNG，可单测）。
 *
 * 为什么需要这层：
 *   - Playwright 的 click/type 是「机器节奏」：0ms 位移、0ms 按键间隔、固定延迟、
 *     从元素正中心命中。风控（Cloudflare/DataDome/Akamai/reCAPTCHA）与行为模型看
 *     的就是这些统计特征：轨迹是直线、速度恒定、按键间隔方差极小、没有过冲/修正。
 *   - 浏览器侧还有静态指纹：navigator.webdriver、缺失的 chrome.runtime、空 plugins、
 *     被 CDP 打开过的痕迹、WebGL 厂商串与平台不一致。
 *
 * 这里只做「让自动化看起来像真人」的通用工程手段（业界公开做法：
 * ghost-cursor 的贝塞尔 + 最小急动度 + 微颤、playwright-stealth 的指纹补丁、
 * patchright 的 CDP 泄漏面收敛），不涉及破解验证码或绕过登录。
 *
 * 设计口径：
 *   - 全部纯函数，RNG 注入 → 测试可复现；引擎里用 mulberry32(seed)。
 *   - 节奏参数分档（fast/normal/careful），速度与拟真度可显式取舍。
 *   - 指纹补丁一次性注入（addInitScript），不额外开 CDP 会话。
 */

/* --------------------------------------------------------------------------
 * 随机数：可复现的 mulberry32 + 截断高斯
 * ------------------------------------------------------------------------ */

/** 32 位种子 → [0,1) 伪随机序列（同一 seed 完全可复现，测试用）。 */
export function mulberry32(seed) {
  let a = seed >>> 0
  return function next() {
    a = (a + 0x6D2B79F5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

/** 截断到 ±3σ 的高斯噪声：人的反应时间/按键间隔都是右偏分布，不是均匀分布。 */
export function gauss(rng, mean, sd) {
  const u1 = Math.max(rng(), 1e-9)
  const u2 = rng()
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2)
  return mean + clamp(z, -3, 3) * sd
}

/** 区间内均匀整数。 */
export function randInt(rng, min, max) {
  return Math.floor(min + rng() * (max - min + 1))
}

/* --------------------------------------------------------------------------
 * 节奏档位
 * ------------------------------------------------------------------------ */

/**
 * fast   ：明显像人但不是慢动作（默认）。按键 20–60ms/字符、点击按住 15–40ms。
 * normal ：常规打字速度（60–130ms/字符），适合需要过行为风控的站点。
 * careful：慢速谨慎操作（120–260ms/字符），带少量打错回退。
 * off    ：完全机器节奏（最快，~5–20ms/动作），仅用于速度优先/内部基准。
 */
export const HUMAN_PROFILES = Object.freeze({
  fast: {
    name: 'fast',
    /* 无头里每个 mouse.move / waitForTimeout 都要等一个渲染帧（实测 16.5ms），
       所以 fast 档刻意压点数量与等待次数：3–4 个点仍是一条曲线，但不再为拟人白付 200ms。 */
    reactionMs: [0, 5],
    moveSteps: [3, 4],
    curvature: 0.14,
    jitterPx: 0.4,
    holdMs: [1, 4],
    typeMean: 0.35,
    typeSd: 0.35,
    typeMin: 0,
    typeMax: 3,
    /* 停顿是拟人里最贵的一项（一次停顿就是一帧 16ms），fast 档只保留偶发的「想一下」。 */
    pauseChance: 0.12,
    pauseMs: [1, 8],
    typoRate: 0,
    scrollSteps: [2, 2],
    scrollIntervalMs: [0, 3],
    pasteOverChars: 12,
    /* fast 档轨迹一次批量送达（事件时间戳几乎相同）：速度优先的取舍。
       行为风控敏感的站点用 normal/careful——它们按真实时间间隔逐点发 mousemove。 */
    pacedMoves: false,
    moveMs: [0, 0],
    dwellMs: [0, 0],
  },
  normal: {
    name: 'normal',
    reactionMs: [80, 260],
    moveSteps: [12, 22],
    curvature: 0.2,
    jitterPx: 0.7,
    holdMs: [45, 120],
    typeMean: 92,
    typeSd: 32,
    typeMin: 25,
    typeMax: 400,
    pauseChance: 0.12,
    pauseMs: [120, 420],
    typoRate: 0.01,
    scrollSteps: [3, 5],
    scrollIntervalMs: [30, 90],
    pasteOverChars: 120,
    /* 逐点按最小急动度节奏发 mousemove：事件间隔 8–40ms，和真人手移动一致。
       批量同帧送达的轨迹（时间戳全相同）是行为风控的显著机器特征。 */
    pacedMoves: true,
    moveMs: [240, 420],
    /* 到达目标后、按下前的短暂停留：人眼确认落点再按。 */
    dwellMs: [30, 90],
  },
  careful: {
    name: 'careful',
    reactionMs: [180, 560],
    moveSteps: [18, 34],
    curvature: 0.24,
    jitterPx: 1,
    holdMs: [70, 170],
    typeMean: 185,
    typeSd: 60,
    typeMin: 50,
    typeMax: 700,
    pauseChance: 0.2,
    pauseMs: [250, 900],
    typoRate: 0.03,
    scrollSteps: [4, 7],
    scrollIntervalMs: [60, 160],
    pasteOverChars: 200,
    pacedMoves: true,
    moveMs: [420, 720],
    dwellMs: [60, 160],
  },
})

/** 档位名 → 配置；'off'/未知 → null（调用方按机器节奏走）。 */
export function resolveHumanProfile(name) {
  const key = String(name || '').trim().toLowerCase()
  if (!key || key === 'off' || key === 'none' || key === 'false') return null
  return HUMAN_PROFILES[key] || HUMAN_PROFILES.fast
}

/* --------------------------------------------------------------------------
 * 鼠标轨迹
 * ------------------------------------------------------------------------ */

/** 最小急动度（minimum jerk）时间规整：人的手臂起停是「慢-快-慢」。 */
export function minJerk(t) {
  const x = clamp(t, 0, 1)
  return x ** 3 * (10 - 15 * x + 6 * x * x)
}

function cubicAt(p0, p1, p2, p3, t) {
  const u = 1 - t
  return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3
}

/**
 * 两点的拟人轨迹：三次贝塞尔（控制点带随机侧向弯折）+ 最小急动度采样 +
 * 高频微颤（越靠近终点越弱，模拟手眼修正收敛）。
 * 返回不含起点的点列，终点精确等于 to。
 */
export function bezierPath(from, to, rng, profile = HUMAN_PROFILES.fast) {
  const x0 = Number(from?.x) || 0
  const y0 = Number(from?.y) || 0
  const x1 = Number(to?.x) || 0
  const y1 = Number(to?.y) || 0
  const dist = Math.hypot(x1 - x0, y1 - y0)
  const [minSteps, maxSteps] = profile?.moveSteps || [8, 14]
  const steps = randInt(rng, minSteps, maxSteps)
  /* 几乎不动的位移（元素正中心点击）不需要轨迹：人不挪鼠标也会点。 */
  if (dist < 2) return [{ x: x1, y: y1 }]
  const nx = -(y1 - y0) / dist
  const ny = (x1 - x0) / dist
  const curvature = Number(profile?.curvature) || 0.16
  const bend1 = (rng() - 0.5) * 2 * curvature * dist
  const bend2 = (rng() - 0.5) * 2 * curvature * dist
  const c1 = { x: x0 + (x1 - x0) * (0.25 + rng() * 0.15) + nx * bend1, y: y0 + (y1 - y0) * (0.25 + rng() * 0.15) + ny * bend1 }
  const c2 = { x: x0 + (x1 - x0) * (0.6 + rng() * 0.15) + nx * bend2, y: y0 + (y1 - y0) * (0.6 + rng() * 0.15) + ny * bend2 }
  const amp = Number(profile?.jitterPx) || 0.5
  const phase = rng() * Math.PI * 2
  const points = []
  for (let i = 1; i <= steps; i += 1) {
    const t = minJerk(i / steps)
    let x = cubicAt(x0, c1.x, c2.x, x1, t)
    let y = cubicAt(y0, c1.y, c2.y, y1, t)
    if (i < steps) {
      /* 微颤：8–12Hz 生理抖动，按剩余进度衰减；只抖亚像素，不改命中点。 */
      const wobble = Math.sin(t * Math.PI * 2 * (3 + rng()) + phase) * amp * (1 - t)
      x += wobble
      y += wobble * 0.6
    }
    points.push({ x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100 })
  }
  points[points.length - 1] = { x: x1, y: y1 }
  return points
}

/**
 * 一次移动的总时长（Fitts 定律味道）：距离越远耗时越长，但限制在合理倍率内。
 * 返回 ms；profile.moveMs 是该档位的基准时长区间。
 */
export function moveDurationMs(dist, rng, profile = HUMAN_PROFILES.normal) {
  const [lo, hi] = profile?.moveMs || [240, 420]
  if (!(hi > 0)) return 0
  const base = randInt(rng, lo, hi)
  const scale = clamp(Math.log2(Math.max(Number(dist) || 0, 1) / 120 + 1), 0.55, 1.6)
  return Math.round(base * scale)
}

/**
 * 把总时长按最小急动度分配到轨迹各点：返回「发第 i 个点之前等多少 ms」。
 * 起停慢、中段快，与 bezierPath 的采样同一时间规整——事件间隔因此和真人一致，
 * 而不是 N 个 mousemove 挤在同一毫秒。总和 ≈ totalMs（取整误差 ±n/2 ms）。
 */
export function moveDelays(points, totalMs) {
  const n = Array.isArray(points) ? points.length : 0
  if (!n || !(totalMs > 0)) return new Array(n).fill(0)
  const out = []
  let prev = 0
  for (let i = 1; i <= n; i += 1) {
    const t = minJerk(i / n)
    out.push(Math.max(0, Math.round((t - prev) * totalMs)))
    prev = t
  }
  return out
}

/* --------------------------------------------------------------------------
 * 打字节奏
 * ------------------------------------------------------------------------ */

const SHIFT_HINTS = new Set(['@', '#', '$', '%', '&', '*', '(', ')', '_', '+', ':', '"', '<', '>', '?', '|', '~', '^', '{', '}', '!'])

/**
 * 打字计划：逐字符延迟（高斯抖动 + 词间停顿 + 可选打错回退）。
 * 返回事件数组：
 *   { type: 'key', key, delayMs }            —— 敲这个字符（delayMs 是敲之前的停顿）
 *   { type: 'wait', ms }                     —— 思考/走神停顿
 *   { type: 'typo', key, delayMs, fixMs }    —— 敲错一个相邻键，然后退格（fixMs 后）
 *   { type: 'backspace', delayMs }           —— 退格
 * 长文本（超过 profile.pasteOverChars）由引擎走「粘贴」路径，不生成逐字符计划。
 */
export function typingPlan(text, rng, profile = HUMAN_PROFILES.fast) {
  const source = String(text ?? '')
  const events = []
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]
    let delay = Math.round(gauss(rng, profile.typeMean, profile.typeSd))
    delay = Math.round(clamp(delay, profile.typeMin, profile.typeMax))
    if (ch === ' ') delay = Math.round(delay * 1.12)
    if (SHIFT_HINTS.has(ch)) delay = Math.round(delay * 1.08)
    if (rng() < (profile.typoRate || 0)) {
      const wrong = typoKeyFor(ch, rng)
      if (wrong && wrong !== ch) {
        events.push({ type: 'typo', key: wrong, delayMs: delay, fixMs: Math.round(gauss(rng, 130, 40)) })
        continue
      }
    }
    events.push({ type: 'key', key: ch, delayMs: delay })
    if (rng() < (profile.pauseChance || 0)) {
      events.push({ type: 'wait', ms: randInt(rng, profile.pauseMs[0], profile.pauseMs[1]) })
    }
  }
  return events
}

/** 邻键映射（QWERTY 手误只会在邻键上发生，随机字符反而不像人）。 */
const NEIGHBORS = {
  a: 'sq', b: 'vn', c: 'xv', d: 'sf', e: 'wr', f: 'dg', g: 'fh', h: 'gj', i: 'uo', j: 'hk',
  k: 'jl', l: 'k', m: 'n', n: 'bm', o: 'ip', p: 'o', q: 'wa', r: 'et', s: 'ad', t: 'ry',
  u: 'yi', v: 'cb', w: 'qe', x: 'zc', y: 'tu', z: 'x',
}

export function typoKeyFor(ch, rng) {
  const lower = String(ch || '').toLowerCase()
  const ring = NEIGHBORS[lower]
  if (!ring) return ''
  return ring[Math.floor(rng() * ring.length)]
}

/* --------------------------------------------------------------------------
 * 滚轮节奏
 * ------------------------------------------------------------------------ */

/**
 * 滚轮计划：一次滚轮 tick 只滚一小段，动量衰减（人不会一次 wheel 滚 600px）。
 * 返回 [{ dy, delayMs }]，dy 之和 = distance。
 */
export function scrollPlan(distance, rng, profile = HUMAN_PROFILES.fast) {
  const total = Number(distance) || 0
  const [minSteps, maxSteps] = profile?.scrollSteps || [2, 3]
  const n = randInt(rng, minSteps, maxSteps)
  const weights = Array.from({ length: n }, () => 0.6 + rng() * 0.8)
  const sum = weights.reduce((a, b) => a + b, 0)
  const [gapMin, gapMax] = profile?.scrollIntervalMs || [12, 40]
  let acc = 0
  return weights.map((w, i) => {
    const dy = i === n - 1 ? Math.round(total - acc) : Math.round((total * w) / sum)
    acc += dy
    return { dy, delayMs: randInt(rng, gapMin, gapMax) }
  })
}

/* --------------------------------------------------------------------------
 * 反自动化指纹补丁（一次性 init script）
 * ------------------------------------------------------------------------ */

/**
 * 生成注入脚本：收敛最常见的自动化静态指纹。
 * 只改「明显不像真人浏览器」的部分，不做 Canvas/Audio 噪声（会破坏站点功能与
 * 可复现性，副作用大于收益）。
 *
 * opts: { platform, languages, webglVendor, webglRenderer, hardwareConcurrency, deviceMemory }
 */
/**
 * UA 客户端提示（UA-CH）的单一真源：JS 侧 navigator.userAgentData 与网络侧
 * Sec-CH-UA / Sec-CH-UA-Full-Version-List 请求头必须用同一份品牌清单，否则
 * 「JS 说 Google Chrome、请求头说 Chromium」这种口径不一致本身就是检测点。
 * 引擎用它做 CDP Emulation.setUserAgentOverride 的 userAgentMetadata，
 * stealthInitScript 用它做页内补丁——两边永远一致。
 */
export function uaClientHints(ua, uaFull, platform = 'Win32') {
  const parts = /(?:Chrome|HeadlessChrome)\/(\d+)\.(\d+)\.(\d+)\.(\d+)/.exec(String(ua || ''))
  const major = parts ? parts[1] : ''
  const full = String(uaFull || '') || (parts ? `${parts[1]}.${parts[2]}.${parts[3]}.${parts[4]}` : '')
  const os = /Mac/i.test(platform) ? 'macOS' : /Linux/i.test(platform) ? 'Linux' : 'Windows'
  return {
    brands: major ? [
      { brand: 'Chromium', version: major },
      { brand: 'Google Chrome', version: major },
      { brand: 'Not?A_Brand', version: '99' },
    ] : [],
    fullVersionList: major ? [
      { brand: 'Chromium', version: full },
      { brand: 'Google Chrome', version: full },
      { brand: 'Not?A_Brand', version: '99.0.0.0' },
    ] : [],
    platform: os,
    platformVersion: os === 'Windows' ? '15.0.0' : '14.0.0',
    architecture: 'x86',
    bitness: '64',
    model: '',
    mobile: false,
    wow64: false,
    formFactors: ['Desktop'],
  }
}

export function stealthInitScript(opts = {}) {
  const platform = String(opts.platform || 'Win32')
  const languages = Array.isArray(opts.languages) && opts.languages.length ? opts.languages : ['zh-CN', 'zh', 'en-US', 'en']
  const webglVendor = String(opts.webglVendor || 'Google Inc. (Intel)')
  const webglRenderer = String(opts.webglRenderer || 'ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0, D3D11)')
  const cores = Number(opts.hardwareConcurrency) || 8
  const memory = Number(opts.deviceMemory) || 8
  /* UA：只在拿到「浏览器真实 UA」时才补丁。以前这里写了一个假版本号当兜底，
     结果缓存里躺的是编造的版本号，而真实内核是 156.0.8078.4——版本对不上比
     带着 Headless 更容易被服务端判定异常。现在没拿到真值就完全不改，交给启动参数。
     注意：UA 字符串里的版本号被 Chrome 削减成 major.0.0.0 是正常行为（UA Reduction），
     完整版本只出现在 UA-CH 的高熵字段里，所以完整版本由 opts.uaFull 单独传入。 */
  const ua = String(opts.ua || '')
  const uaParts = /(?:Chrome|HeadlessChrome)\/(\d+)\.(\d+)\.(\d+)\.(\d+)/.exec(ua)
  const uaMajor = uaParts ? uaParts[1] : ''
  const uaFull = String(opts.uaFull || '') || (uaParts ? `${uaParts[1]}.${uaParts[2]}.${uaParts[3]}.${uaParts[4]}` : '')
  /* 屏幕口径：无头默认 screen=视口（1280×800 的「显示器」很假）。给常见桌面分辨率，
     availHeight 扣掉任务栏。与 launch 的 screen 选项保持一致。 */
  const screenW = Number(opts.screen && opts.screen.width) || 1920
  const screenH = Number(opts.screen && opts.screen.height) || 1080
  const hints = uaClientHints(ua, uaFull, platform)
  const payload = {
    platform,
    languages,
    webglVendor,
    webglRenderer,
    cores,
    memory,
    ua,
    uaMajor,
    uaFull,
    screenW,
    screenH,
    availH: screenH - 40,
    brands: hints.brands,
    fullVersionList: hints.fullVersionList,
    uaPlatform: hints.platform,
    platformVersion: hints.platformVersion,
  }
  return `(() => {
  const cfg = ${JSON.stringify(payload)};
  const nativeToString = Function.prototype.toString;
  const patched = new WeakMap();
  const hidePatch = (fn, name) => {
    try {
      patched.set(fn, 'function ' + name + '() { [native code] }');
      Object.defineProperty(fn, 'name', { value: name, configurable: true });
    } catch (e) {}
    return fn;
  };
  try {
    Object.defineProperty(Function.prototype, 'toString', {
      configurable: true,
      writable: true,
      value: hidePatch(function toString() {
        if (patched.has(this)) return patched.get(this);
        return nativeToString.call(this);
      }, 'toString'),
    });
  } catch (e) {}

  const defineGetter = (proto, prop, getter) => {
    try {
      Object.defineProperty(proto, prop, { configurable: true, get: hidePatch(getter, 'get ' + prop) });
    } catch (e) {}
  };

  try {
    defineGetter(Navigator.prototype, 'webdriver', function webdriver() { return false; });
  } catch (e) {}

  /* UA：JS 侧与 HTTP 头必须一致（引擎在 launch 时也会带上同一个串）。
     只有拿到真实 UA 才改写；否则保持浏览器自己的值，绝不编一个版本号。 */
  try {
    if (cfg.ua) defineGetter(Navigator.prototype, 'userAgent', function userAgent() { return cfg.ua; });
  } catch (e) {}

  /* UA-CH：HeadlessChrome 在 userAgentData.brands 里同样露馅。 */
  try {
    if (cfg.uaMajor) {
    /* 品牌清单来自 uaClientHints（与网络头同一真源），不在这里另写一份。 */
    const brands = cfg.brands;
    const fullVersionList = cfg.fullVersionList;
    /* 高熵取值在下方统一定义（要合并原生真值），这里只准备 brands / fullVersionList。 */
    /* 新无头模式自带 userAgentData，且 brands 里带 HeadlessChrome——只补「没有」的情况
       等于没补。这里无论有没有原生对象都覆盖：brands/fullVersionList 换成干净值，
       其余高熵字段尽量保留原生真值（platformVersion 等原生报的才是对的）。 */
    const nativeUAD = navigator.userAgentData;
    const fillEntropy = (out, hints) => {
      out.brands = brands;
      out.mobile = false;
      out.platform = cfg.uaPlatform;
      for (const h of (hints || [])) {
        if (h === 'platformVersion') out.platformVersion = out.platformVersion || cfg.platformVersion;
        else if (h === 'architecture') out.architecture = out.architecture || 'x86';
        else if (h === 'bitness') out.bitness = out.bitness || '64';
        else if (h === 'model') out.model = out.model || '';
        else if (h === 'uaFullVersion') out.uaFullVersion = cfg.uaFull;
        else if (h === 'fullVersionList') out.fullVersionList = fullVersionList;
        else if (h === 'wow64') out.wow64 = false;
        else if (h === 'formFactors') out.formFactors = ['Desktop'];
      }
      return out;
    };
    const highEntropy = (hints) => {
      if (nativeUAD && typeof nativeUAD.getHighEntropyValues === 'function') {
        return nativeUAD.getHighEntropyValues(hints).then((v) => fillEntropy(v || {}, hints)).catch(() => fillEntropy({}, hints));
      }
      return Promise.resolve(fillEntropy({}, hints));
    };
    Object.defineProperty(Navigator.prototype, 'userAgentData', {
      configurable: true,
      get: hidePatch(function userAgentData() {
        return {
          brands,
          mobile: false,
          platform: cfg.uaPlatform,
          getHighEntropyValues: hidePatch(highEntropy, 'getHighEntropyValues'),
          toJSON: hidePatch(function toJSON() { return { brands, mobile: false, platform: cfg.uaPlatform } }, 'toJSON'),
        };
      }, 'get userAgentData'),
    });
    }
  } catch (e) {}

  /* 通知权限：真人浏览器默认是 default，headless 里常被报成 denied。 */
  try {
    if (typeof Notification !== 'undefined') {
      Object.defineProperty(Notification, 'permission', { configurable: true, get: hidePatch(function permission() { return 'default'; }, 'get permission') });
    }
  } catch (e) {}

  try {
    if (!window.chrome) window.chrome = {};
    if (!window.chrome.runtime) {
      window.chrome.runtime = {
        id: undefined,
        connect: hidePatch(function connect() {}, 'connect'),
        sendMessage: hidePatch(function sendMessage() {}, 'sendMessage'),
      };
    }
    if (!window.chrome.app) {
      window.chrome.app = { isInstalled: false, InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' }, RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' } };
    }
    /* 真 Chrome 有 csi()/loadTimes()；headless 缺失会被指纹脚本记一笔。补上合理返回值。 */
    if (!window.chrome.csi) {
      window.chrome.csi = hidePatch(function csi() {
        return { onloadT: Date.now(), startE: Date.now(), pageT: Math.round(performance.now()), tran: 15 };
      }, 'csi');
    }
    if (!window.chrome.loadTimes) {
      window.chrome.loadTimes = hidePatch(function loadTimes() {
        const t = Date.now() / 1000;
        return {
          requestTime: t - 0.5, startLoadTime: t - 0.4, commitLoadTime: t - 0.3,
          finishDocumentLoadTime: t - 0.2, finishLoadTime: t - 0.1, firstPaintTime: t - 0.15,
          firstPaintAfterLoadTime: 0, navigationType: 'Other', wasFetchedViaSpdy: true,
          wasNpnNegotiated: true, npnNegotiatedProtocol: 'h2', wasAlternateProtocolAvailable: false,
          connectionInfo: 'h2',
        };
      }, 'loadTimes');
    }
  } catch (e) {}

  try {
    /* 真桌面 Chrome 报 5 个 PDF 插件、每个 length=1（application/pdf）。以前只给 3 个且
       length=0，和真机对不上。mimeTypes 同样要有两条且 enabledPlugin 指回插件。 */
    const pluginDefs = [
      { name: 'PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
      { name: 'Chrome PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
      { name: 'Chromium PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
      { name: 'Microsoft Edge PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
      { name: 'WebKit built-in PDF', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
    ];
    /* 不用 Plugin 实例：其原型上的 name/filename/description 是只读 getter，
       Object.assign 会抛 TypeError；普通对象足够骗过指纹探测。
       列表只建一次：原生 navigator.plugins 每次返回同一对象，稳定身份更像真的。 */
    const list = pluginDefs.map((p) => ({
      name: p.name,
      filename: p.filename,
      description: p.description,
      length: 1,
    }));
    for (const pl of list) {
      const mime = { type: 'application/pdf', suffixes: 'pdf', description: 'Portable Document Format', enabledPlugin: pl };
      pl[0] = mime;
      pl.item = hidePatch(function item(i) { return i === 0 ? mime : null; }, 'item');
      pl.namedItem = hidePatch(function namedItem(n) { return n === 'application/pdf' ? mime : null; }, 'namedItem');
    }
    list.item = hidePatch(function item(i) { return list[i] || null; }, 'item');
    list.namedItem = hidePatch(function namedItem(n) { return list.find((p) => p.name === n) || null; }, 'namedItem');
    list.refresh = hidePatch(function refresh() { return undefined; }, 'refresh');
    const mimes = [
      { type: 'application/pdf', suffixes: 'pdf', description: 'Portable Document Format', enabledPlugin: list[0] },
      { type: 'text/pdf', suffixes: 'pdf', description: 'Portable Document Format', enabledPlugin: list[0] },
    ];
    mimes.item = hidePatch(function item(i) { return mimes[i] || null; }, 'item');
    mimes.namedItem = hidePatch(function namedItem(n) { return mimes.find((m) => m.type === n) || null; }, 'namedItem');
    const nativeDescriptor = Object.getOwnPropertyDescriptor(Navigator.prototype, 'plugins');
    const nativeGet = nativeDescriptor && nativeDescriptor.get;
    Object.defineProperty(Navigator.prototype, 'plugins', {
      configurable: true,
      get: hidePatch(function plugins() {
        /* 任何异常都必须降级成原生值：getter 抛错会让页面自己的指纹脚本崩掉，比不伪装更可疑。 */
        try { return list } catch (e) { return nativeGet ? nativeGet.call(this) : list }
      }, 'get plugins'),
    });
    defineGetter(Navigator.prototype, 'mimeTypes', function mimeTypes() { return mimes; });
    defineGetter(Navigator.prototype, 'pdfViewerEnabled', function pdfViewerEnabled() { return true; });
  } catch (e) {}

  try {
    defineGetter(Navigator.prototype, 'languages', function languages() { return cfg.languages.slice(); });
    defineGetter(Navigator.prototype, 'platform', function platform() { return cfg.platform; });
    defineGetter(Navigator.prototype, 'hardwareConcurrency', function hardwareConcurrency() { return cfg.cores; });
    defineGetter(Navigator.prototype, 'deviceMemory', function deviceMemory() { return cfg.memory; });
  } catch (e) {}

  try {
    const origQuery = navigator.permissions && navigator.permissions.query;
    if (origQuery) {
      navigator.permissions.query = hidePatch(function query(params) {
        if (params && params.name === 'notifications') {
          return Promise.resolve({ state: Notification.permission, onchange: null });
        }
        return origQuery.call(navigator.permissions, params);
      }, 'query');
    }
  } catch (e) {}

  try {
    const patchGL = (proto) => {
      if (!proto) return;
      const orig = proto.getParameter;
      proto.getParameter = hidePatch(function getParameter(param) {
        if (param === 37445) return cfg.webglVendor;   // UNMASKED_VENDOR_WEBGL
        if (param === 37446) return cfg.webglRenderer; // UNMASKED_RENDERER_WEBGL
        return orig.call(this, param);
      }, 'getParameter');
    };
    patchGL(window.WebGLRenderingContext && WebGLRenderingContext.prototype);
    patchGL(window.WebGL2RenderingContext && WebGL2RenderingContext.prototype);
  } catch (e) {}

  try {
    if (!navigator.connection) {
      Object.defineProperty(Navigator.prototype, 'connection', {
        configurable: true,
        get: hidePatch(function connection() { return { effectiveType: '4g', rtt: 50, downlink: 10, saveData: false }; }, 'get connection'),
      });
    }
  } catch (e) {}

  try {
    /* 无头里 window.outerWidth/outerHeight 常是 0 或等于视口（真人窗口有边框/工具栏）。
       outerHeight 必须 > innerHeight 才像真窗口；outerWidth 与视口同宽即可。 */
    const w = window;
    const fallbackW = (w.innerWidth && w.innerWidth > 0) ? w.innerWidth : 1280;
    const fallbackH = (w.innerHeight && w.innerHeight > 0) ? w.innerHeight : 800;
    if (!w.outerWidth) {
      Object.defineProperty(w, 'outerWidth', { configurable: true, get: hidePatch(function outerWidth() { return fallbackW; }, 'get outerWidth') });
    }
    if (!w.outerHeight || w.outerHeight <= fallbackH) {
      Object.defineProperty(w, 'outerHeight', { configurable: true, get: hidePatch(function outerHeight() { return fallbackH + 88; }, 'get outerHeight') });
    }
    /* 屏幕口径：无头默认 screen=视口，真桌面显示器恒 >= 窗口。与 launch 的 screen 选项一致。 */
    if (typeof Screen !== 'undefined') {
      defineGetter(Screen.prototype, 'width', function width() { return cfg.screenW; });
      defineGetter(Screen.prototype, 'height', function height() { return cfg.screenH; });
      defineGetter(Screen.prototype, 'availWidth', function availWidth() { return cfg.screenW; });
      defineGetter(Screen.prototype, 'availHeight', function availHeight() { return cfg.availH; });
      defineGetter(Screen.prototype, 'colorDepth', function colorDepth() { return 24; });
      defineGetter(Screen.prototype, 'pixelDepth', function pixelDepth() { return 24; });
    }
  } catch (e) {}
})();`
}
