(() => {
  // C/packages/capyclaw-document-workbench/src/client/index.mjs
  var DEFAULTS = {
    pollTimeoutSec: 3,
    claimRetryMs: 800,
    activeClaimRetryMs: 1500,
    heartbeatMs: 3e3,
    stateDebounceMs: 800,
    errorRetryMs: 500,
    shotIdleMs: 3e3,
    /* 待命 claim 连续失败时的退避上限：前几次保持快节奏（服务重启后尽快回连），
     * 持续失败才指数退避到该上限，避免对宕机服务高频空转。 */
    claimRetryMaxMs: 3e3
  };
  var sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  function guardAdapter(adapter, isStopped) {
    return {
      ...adapter,
      load: (value, opts) => isStopped() ? void 0 : adapter.load(value, opts),
      apply: (cmds) => isStopped() ? void 0 : adapter.apply(cmds),
      applyUi: (cmds) => isStopped() ? void 0 : adapter.applyUi?.(cmds),
      renderScreenshot: (opts) => isStopped() ? Promise.resolve("") : adapter.renderScreenshot?.(opts)
    };
  }
  function createEditorClient({
    api,
    apiBase = "",
    clientId,
    sessionId = "",
    shadow = false,
    adapter,
    authority = "server",
    documentKey = "document",
    documentPath = "/document",
    storage = typeof localStorage !== "undefined" ? localStorage : null,
    workerFactory = null,
    heartbeatWorkerUrl = "./heartbeat-worker.js",
    singletonKey = "document-workbench-singleton",
    intervals = {},
    onStatus = () => {
    },
    onNote = () => {
    }
  } = {}) {
    if (typeof api !== "function") throw new Error("createEditorClient 需要 api(path, init)");
    if (!adapter || typeof adapter.load !== "function" || typeof adapter.dump !== "function") {
      throw new Error("createEditorClient 需要 adapter.load / adapter.dump");
    }
    if (authority !== "server" && authority !== "editor") {
      throw new Error("authority 只能是 server 或 editor");
    }
    const timing = { ...DEFAULTS, ...intervals };
    const st = {
      clientId,
      active: false,
      stopped: false,
      heartbeat: null,
      heartbeatWorker: null,
      lastSeq: 0,
      lastShotReq: 0,
      lastUiSeq: 0,
      busy: false,
      shooting: false,
      pumping: false,
      watching: false,
      onchange: null,
      unsubscribe: null,
      stateTimer: null,
      shotCache: null,
      singletonKey,
      pendingShotReq: null,
      pendingShotOpts: null,
      lastClaimError: "",
      restoreError: "",
      claimFailures: 0,
      /* 唤醒机制：online/focus/visibilitychange 到来时立即打断退避睡眠重试 claim，
       * 不必等满退避间隔——网络恢复/回到前台时尽快回连。 */
      wakeFlag: false,
      wakeResolve: null,
      wakeListeners: [],
      /* A：结构化取消——stop 即 abort，在飞请求立刻 reject。 */
      abort: new AbortController(),
      /* D：可 await 停机排水——记录在飞 pump/shoot 任务，stop 等它们 settle。 */
      pumpTask: null,
      shootTask: null,
      stopTask: null
    };
    adapter = guardAdapter(adapter, () => st.stopped);
    const note = (message, kind = "") => onNote(message, kind);
    const badge = (text, kind = "") => onStatus(text, kind);
    const describeError = (caught) => {
      const text = String(caught && caught.message || caught || "").trim();
      return text || "原因不明";
    };
    function wake() {
      st.wakeFlag = true;
      const resolve = st.wakeResolve;
      st.wakeResolve = null;
      if (resolve) resolve();
    }
    function sleepOrWake(ms) {
      if (st.stopped) return Promise.resolve();
      if (st.wakeFlag) {
        st.wakeFlag = false;
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          st.wakeResolve = null;
          resolve();
        }, ms);
        st.wakeResolve = () => {
          clearTimeout(timer);
          st.wakeResolve = null;
          resolve();
        };
      });
    }
    function claimDelay(failures) {
      const base = timing.claimRetryMs;
      if (failures <= 3) return base;
      const exp = Math.min(timing.claimRetryMaxMs, base * Math.pow(1.6, failures - 3));
      return Math.round(exp * (0.75 + Math.random() * 0.5));
    }
    function request(path, init) {
      return api(path, { ...init || {}, signal: st.abort.signal });
    }
    function post(path, body) {
      return request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body)
      });
    }
    async function claim(force) {
      try {
        const meta = typeof adapter.meta === "function" ? adapter.meta() : null;
        const claimMeta = shadow ? { ...meta && typeof meta === "object" ? meta : {}, shadow: true } : meta;
        const result = await post("/claim", {
          id: st.clientId,
          force: !!force,
          ...claimMeta && typeof claimMeta === "object" ? { meta: claimMeta } : {}
        });
        if (result && result.ok) {
          st.lastClaimError = "";
          return true;
        }
        st.lastClaimError = String(result && (result.error || result.reason) || "服务端拒绝了 claim");
        return false;
      } catch (caught) {
        st.lastClaimError = describeError(caught);
        return false;
      }
    }
    async function ensureLinked() {
      for (let attempt = 1; ; attempt += 1) {
        if (st.stopped) return;
        if (await claim(!shadow)) return;
        if (attempt === 1 || attempt % 10 === 0) {
          const reason = st.lastClaimError || "原因不明";
          note(`链接编辑器失败（第 ${attempt} 次）：${reason}`, "error");
          badge("离线", "warn");
        }
        await sleepOrWake(claimDelay(attempt));
        if (st.stopped) return;
      }
    }
    async function restore() {
      try {
        const doc = await request("");
        const value = doc && doc[documentKey];
        if (value !== void 0 && value !== null) await adapter.load(value, { origin: "server" });
        st.lastSeq = Number(doc && doc.seq) || 0;
        st.lastUiSeq = Number(doc && doc.ui_seq) || 0;
        st.restoreError = "";
        return doc;
      } catch (caught) {
        st.restoreError = describeError(caught);
        note(`读取服务端文档失败：${st.restoreError}（当前显示的是编辑器自带的示例文档）`, "warn");
        return null;
      }
    }
    async function activate() {
      if (st.stopped) return;
      if (st.active) return;
      st.active = true;
      if (!shadow) {
        try {
          storage?.setItem(st.singletonKey, st.clientId);
        } catch {
        }
      }
      badge("", "ok");
      if (!st.restoreError) note("");
      watch();
      pump();
      startHeartbeatWorker();
      try {
        const status = await request("/status");
        if (status && status.shot_req > 0 && (!status.shot || (status.shot.req | 0) < status.shot_req)) {
          st.lastShotReq = status.shot_req;
          shoot(status.shot_req, status.shot_opts);
        }
      } catch {
      }
    }
    async function claimLoop() {
      if (!shadow && storage && typeof window !== "undefined" && window.addEventListener) {
        const onSingleton = (event) => {
          if (event.key === st.singletonKey && event.newValue && event.newValue !== st.clientId) {
            if (st.active) {
              st.active = false;
              stopHeartbeatWorker();
              badge("", "standby");
              note("");
            }
          }
        };
        window.addEventListener("storage", onSingleton);
        st.wakeListeners.push([window, "storage", onSingleton]);
      }
      const onWake = () => wake();
      if (typeof window !== "undefined" && window.addEventListener) {
        window.addEventListener("online", onWake);
        window.addEventListener("focus", onWake);
        st.wakeListeners.push([window, "online", onWake], [window, "focus", onWake]);
      }
      if (typeof document !== "undefined" && document.addEventListener) {
        const onVisible = () => {
          if (!document.hidden) wake();
        };
        document.addEventListener("visibilitychange", onVisible);
        st.wakeListeners.push([document, "visibilitychange", onVisible]);
      }
      pump();
      let firstClaim = !shadow;
      for (; ; ) {
        if (st.stopped) break;
        if (!st.active) {
          if (await claim(firstClaim)) {
            firstClaim = false;
            st.claimFailures = 0;
            await activate();
          } else {
            firstClaim = false;
            st.claimFailures += 1;
            badge("", "standby");
            if (st.claimFailures === 1 || st.claimFailures % 10 === 0) {
              note(`链接编辑器失败（第 ${st.claimFailures} 次）：${st.lastClaimError || "原因不明"}`, "warn");
            }
          }
        }
        if (st.active) await sleepOrWake(timing.activeClaimRetryMs);
        else await sleepOrWake(claimDelay(st.claimFailures));
      }
    }
    async function apply(doc) {
      if (st.stopped) return;
      st.busy = true;
      let applied = 0;
      let error = "";
      try {
        applied = await adapter.apply(doc.cmds || []);
        if (!Number.isFinite(applied)) applied = (doc.cmds || []).length;
      } catch (caught) {
        error = String(caught && caught.message || caught);
        if (!adapter.isMounted?.()) st.lastSeq = 0;
      }
      try {
        await post("/ack", { seq: doc.seq, applied, error });
      } catch {
      }
      st.busy = false;
      note(error ? `第 ${doc.seq} 队应用失败：${error}` : `第 ${doc.seq} 队已应用（${applied} 条）`, error ? "error" : "ok");
      Promise.resolve().then(() => pushState(doc.seq)).catch(() => {
      });
    }
    async function applyLocal(commands) {
      if (st.stopped) return;
      st.busy = true;
      try {
        await adapter.apply(commands || []);
        await pushState();
      } finally {
        st.busy = false;
      }
    }
    async function pushCommands(commands, title) {
      return post("", { cmds: commands || [], ...title ? { title } : {} });
    }
    async function pumpOnce() {
      if (st.stopped) return false;
      const doc = await request(`/watch?seq=${st.lastSeq}&shot=${st.lastShotReq}&ui=${st.lastUiSeq}&timeout=${timing.pollTimeoutSec}`);
      if (st.stopped || !doc) return false;
      if ((doc.shot_req | 0) < (st.lastShotReq | 0)) st.lastShotReq = doc.shot_req | 0;
      if (st.active && doc.shot_req && doc.shot_req > st.lastShotReq) {
        st.lastShotReq = doc.shot_req;
        shoot(doc.shot_req, doc.shot_opts);
      }
      if ((doc.seq | 0) !== (st.lastSeq | 0)) {
        st.lastSeq = doc.seq | 0;
        if (authority === "editor") {
          if (st.active && doc.cmds && doc.cmds.length) await apply(doc);
        } else if (st.lastSeq > 0) {
          st.busy = true;
          try {
            const mirror = await request(documentPath);
            if (st.stopped) return false;
            const value = mirror && mirror[documentKey];
            if (value !== void 0) await adapter.load(value, { origin: "server" });
          } catch {
          } finally {
            st.busy = false;
          }
        }
      }
      if ((doc.ui_seq | 0) > (st.lastUiSeq | 0)) {
        st.lastUiSeq = doc.ui_seq | 0;
        st.busy = true;
        try {
          const uiDoc = await request("/ui");
          if (st.stopped) return false;
          await adapter.applyUi?.(uiDoc.ui || []);
        } catch {
        } finally {
          st.busy = false;
        }
      }
      return true;
    }
    function pump() {
      if (st.pumping) return st.pumpTask;
      st.pumping = true;
      st.pumpTask = (async () => {
        try {
          for (; ; ) {
            if (st.stopped) break;
            try {
              await pumpOnce();
            } catch {
              if (!st.stopped) await sleep(timing.errorRetryMs);
            }
          }
        } finally {
          st.pumping = false;
        }
      })();
      return st.pumpTask;
    }
    function shoot(req, opts = null) {
      if (st.shooting) {
        st.pendingShotReq = req;
        st.pendingShotOpts = opts;
        return st.shootTask;
      }
      if (st.stopped) return Promise.resolve();
      st.shooting = true;
      st.shootTask = (async () => {
        try {
          const idleDeadline = Date.now() + timing.shotIdleMs;
          while (st.busy && !st.stopped && Date.now() < idleDeadline) await sleep(100);
          let current = req;
          let currentOpts = opts;
          for (; ; ) {
            let data = "";
            for (let attempt = 0; attempt < 2 && !data; attempt++) {
              try {
                data = await adapter.renderScreenshot(currentOpts || void 0);
              } catch {
                await sleep(400);
              }
            }
            if (!data) {
              try {
                await post("/shot-result", { req: current, data: "" });
              } catch {
              }
              throw new Error("画面渲染为空");
            }
            st.shotCache = data;
            if (st.stopped) break;
            await post("/shot-result", { req: current, data });
            if (st.pendingShotReq && st.pendingShotReq !== current) {
              current = st.pendingShotReq;
              currentOpts = st.pendingShotOpts;
              st.pendingShotReq = null;
              st.pendingShotOpts = null;
              continue;
            }
            break;
          }
        } catch (caught) {
          badge("", "error");
          note("截图失败：" + String(caught && caught.message || caught));
        } finally {
          st.shooting = false;
          st.pendingShotReq = null;
          st.pendingShotOpts = null;
        }
      })();
      return st.shootTask;
    }
    function watch() {
      if (st.watching || typeof adapter.onChange !== "function") return;
      st.watching = true;
      st.onchange = () => {
        clearTimeout(st.stateTimer);
        st.stateTimer = setTimeout(() => {
          pushState().catch(() => {
          });
        }, timing.stateDebounceMs);
      };
      st.unsubscribe = adapter.onChange(st.onchange) || null;
    }
    async function pushState(seq) {
      if (!st.active) return;
      if (adapter.isMounted && !adapter.isMounted()) return;
      try {
        const body = { [documentKey]: adapter.dump(), clientId: st.clientId };
        if (sessionId) body.sessionId = sessionId;
        if (seq != null) body.seq = Number(seq);
        else if (st.lastSeq) body.seq = Number(st.lastSeq);
        await post("/state", body);
      } catch {
      }
    }
    function release() {
      try {
        if (typeof navigator !== "undefined" && navigator.sendBeacon) {
          const body = new Blob([JSON.stringify({ id: st.clientId })], { type: "application/json" });
          navigator.sendBeacon(apiBase + "/release", body);
          return;
        }
        api("/release", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: st.clientId })
        }).catch(() => {
        });
      } catch {
      }
    }
    function startHeartbeatWorker() {
      if (st.heartbeatWorker) return;
      try {
        const worker = workerFactory ? workerFactory() : typeof Worker !== "undefined" ? new Worker(heartbeatWorkerUrl) : null;
        if (!worker) {
          startFallbackHeartbeat();
          return;
        }
        st.heartbeatWorker = worker;
        if (st.heartbeat) {
          clearInterval(st.heartbeat);
          st.heartbeat = null;
        }
        worker.onmessage = (event) => {
          const msg = event.data || {};
          if (msg.type === "fatal") {
            stopHeartbeatWorker();
            startFallbackHeartbeat();
          } else if (msg.type === "lost") {
            stopHeartbeatWorker();
            if (st.active) {
              st.active = false;
              badge("", "standby");
              note("编辑器所有权已转移到其他窗口，正在重新链接", "warn");
            }
          } else if (msg.type === "recovered") {
            if (st.active) badge("", "ok");
          }
        };
        worker.onerror = () => {
          stopHeartbeatWorker();
          startFallbackHeartbeat();
        };
        worker.postMessage({ type: "start", data: { clientId: st.clientId, apiBase } });
      } catch {
        startFallbackHeartbeat();
      }
    }
    function stopHeartbeatWorker() {
      if (st.heartbeatWorker) {
        try {
          st.heartbeatWorker.postMessage({ type: "stop" });
        } catch {
        }
        try {
          st.heartbeatWorker.terminate();
        } catch {
        }
        st.heartbeatWorker = null;
      }
      if (st.heartbeat) {
        clearInterval(st.heartbeat);
        st.heartbeat = null;
      }
    }
    function startFallbackHeartbeat() {
      if (st.heartbeat) return;
      st.heartbeat = setInterval(async () => {
        if (!st.active) return;
        const ok = await claim();
        if (!ok) {
          st.active = false;
          badge("", "standby");
          note(`心跳丢失：${st.lastClaimError || "原因不明"}（正在重连）`, "warn");
        }
      }, timing.heartbeatMs);
    }
    async function stop() {
      if (st.stopped) return st.stopTask;
      st.stopped = true;
      st.active = false;
      clearTimeout(st.stateTimer);
      st.stateTimer = null;
      stopHeartbeatWorker();
      for (const [target, type, handler] of st.wakeListeners) {
        try {
          target.removeEventListener(type, handler);
        } catch {
        }
      }
      st.wakeListeners = [];
      if (!shadow && storage) {
        try {
          if (storage.getItem(st.singletonKey) === st.clientId) storage.removeItem(st.singletonKey);
        } catch {
        }
      }
      wake();
      try {
        st.unsubscribe?.();
      } catch {
      }
      st.unsubscribe = null;
      st.watching = false;
      try {
        st.abort.abort();
      } catch {
      }
      st.stopTask = Promise.allSettled([st.pumpTask, st.shootTask].filter(Boolean)).then(() => {
      });
      return st.stopTask;
    }
    return {
      state: st,
      claim,
      ensureLinked,
      restore,
      activate,
      claimLoop,
      apply,
      applyLocal,
      pushCommands,
      pumpOnce,
      pump,
      shoot,
      watch,
      pushState,
      release,
      startHeartbeatWorker,
      stopHeartbeatWorker,
      startFallbackHeartbeat,
      stop,
      note,
      badge
    };
  }

  // A/projects/canvas/src/editor/screenshot.js
  var MAX_PAGES = 12;
  var MAX_HEIGHT = 16e3;
  function renderSheet(getRoot = () => document) {
    const root = getRoot();
    if (!root) return "";
    const canvases = [...root.querySelectorAll("canvas")].filter((c) => c.width > 0 && c.height > 0);
    if (!canvases.length) return "";
    const pages = canvases.slice(0, MAX_PAGES);
    const width = Math.max(...pages.map((c) => c.width));
    let height = pages.reduce((n, c) => n + c.height, 0);
    let scale = 1;
    if (height > MAX_HEIGHT) {
      scale = MAX_HEIGHT / height;
      height = MAX_HEIGHT;
    }
    const out = document.createElement("canvas");
    out.width = Math.max(1, Math.floor(width * scale));
    out.height = Math.max(1, Math.floor(height));
    const g = out.getContext("2d");
    g.fillStyle = "#ffffff";
    g.fillRect(0, 0, out.width, out.height);
    let y = 0;
    for (const c of pages) {
      g.drawImage(c, 0, Math.floor(y), Math.floor(c.width * scale), Math.floor(c.height * scale));
      y += c.height * scale;
    }
    return out.toDataURL("image/jpeg", 0.85);
  }

  // A/projects/canvas/src/editor/session.js
  var API_BASE = new URL("api/desktop/works/canvas-bridge", document.baseURI).pathname.replace(/\/$/, "");
  var BRIDGE_HANDLERS = {
    setValue(app, args) {
      app.load(args[0]);
    },
    clear(app) {
      app.load({ header: [], main: [], footer: [] });
    },
    appendElementList(app, args) {
      const doc = app.dump().data;
      doc.main = (doc.main || []).concat(args[0] || []);
      app.load(doc);
    }
  };
  function createEditorSession({
    api,
    ui: ui2,
    clientId,
    sessionId = "",
    shadow = false,
    getApp = () => window.CanvasApp,
    apiBase = API_BASE,
    editorRoot = () => document
  }) {
    let echoBracket = false;
    let lastLoadedSnapshot = null;
    const adapter = {
      isMounted() {
        const app = getApp();
        return !!(app && app.isMounted && app.isMounted());
      },
      meta() {
        return { app: "canvas-editor", capabilities: ["block-write", "exec-commands", "table", "image"] };
      },
      async load(doc, opts) {
        const fromServer = !!(opts && opts.origin === "server");
        if (fromServer) echoBracket = true;
        try {
          await getApp().load(doc);
          if (fromServer) {
            try {
              lastLoadedSnapshot = JSON.stringify(adapter.dump());
            } catch {
              lastLoadedSnapshot = null;
            }
          }
        } finally {
          if (fromServer) echoBracket = false;
        }
      },
      dump() {
        return getApp().dump().data;
      },
      async apply(commands) {
        const app = getApp();
        let applied = 0;
        for (const command of commands || []) {
          const { cmd, args = [] } = command;
          const bridge = BRIDGE_HANDLERS[cmd];
          if (bridge) {
            bridge(app, args);
          } else {
            await app.exec(cmd, ...args);
          }
          applied += 1;
        }
        return applied;
      },
      async applyUi(commands) {
        return adapter.apply(commands);
      },
      onChange(handler) {
        const app = getApp();
        if (!app || typeof app.on !== "function") return null;
        const wrapped = (...args) => {
          if (echoBracket) return;
          if (lastLoadedSnapshot !== null) {
            let same = false;
            try {
              same = JSON.stringify(adapter.dump()) === lastLoadedSnapshot;
            } catch {
              same = false;
            }
            if (same) return;
            lastLoadedSnapshot = null;
          }
          handler(...args);
        };
        const offs = [];
        app.on("change", wrapped);
        offs.push(() => {
          try {
            app.off?.("change", wrapped);
          } catch {
          }
        });
        const hookKernel = () => {
          const bus = typeof window !== "undefined" && window.editor && window.editor.eventBus || null;
          if (!bus || typeof bus.on !== "function") return false;
          bus.on("contentChange", wrapped);
          offs.push(() => {
            try {
              bus.off?.("contentChange", wrapped);
            } catch {
            }
          });
          return true;
        };
        if (!hookKernel()) {
          const onReady = () => {
            hookKernel();
          };
          app.on("ready", onReady);
          offs.push(() => {
            try {
              app.off?.("ready", onReady);
            } catch {
            }
          });
        }
        return () => {
          for (const off of offs) {
            try {
              off();
            } catch {
            }
          }
        };
      },
      renderScreenshot() {
        return renderSheet(editorRoot);
      }
    };
    const client = createEditorClient({
      api,
      apiBase,
      clientId,
      sessionId,
      shadow,
      adapter,
      authority: "editor",
      documentKey: "doc",
      documentPath: "/doc",
      storage: shadow ? null : typeof localStorage !== "undefined" ? localStorage : null,
      heartbeatWorkerUrl: "./heartbeat-worker.js",
      singletonKey: "canvas-workbench-singleton",
      onStatus: ui2.badge,
      onNote: ui2.note
    });
    return client;
  }

  // A/projects/canvas/src/editor/transport.js
  function createTransport(basePath, fetchImpl = (...args) => fetch(...args)) {
    const api = (path, options) => fetchImpl(basePath + path, options).then((response) => response.json());
    return {
      api,
      get: (path) => api(path),
      post: (path, body) => api(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body)
      })
    };
  }

  // A/projects/canvas/src/editor/ui.js
  function createUi({ root = document } = {}) {
    let timer = null;
    const find = (selector) => root.querySelector(selector);
    return {
      note(message) {
        const element = find("[data-note]");
        if (!element) return;
        element.textContent = message || "";
        clearTimeout(timer);
        if (message && !/失败|错误|未连接|未就绪|不能/.test(message)) {
          timer = setTimeout(() => {
            if (element.textContent === message) element.textContent = "";
          }, 4e3);
        }
      },
      badge(text, kind) {
        const element = find("[data-badge]");
        if (!element) return;
        element.textContent = text || "";
        element.dataset.kind = kind || "";
      }
    };
  }

  // A/projects/canvas/src/editor/main.js
  var API_BASE2 = new URL("api/desktop/works/canvas-bridge", document.baseURI).pathname.replace(/\/$/, "");
  var SESSION_PATH = /\/s\/([A-Za-z0-9][A-Za-z0-9._~-]{0,127})(?=\/|$)/;
  var sessionFromPath = (pathname) => {
    const m = SESSION_PATH.exec(pathname || "");
    return m ? m[1] : "";
  };
  var sid = sessionFromPath(location.pathname);
  var SHADOW = new URLSearchParams(location.search).get("shadow") === "1";
  var $ = (sel) => document.querySelector(sel);
  var transport = createTransport(API_BASE2);
  var ui = createUi();
  var session = createEditorSession({
    api: transport.api,
    ui,
    clientId: "cw_" + Date.now() + "_" + Math.floor(Math.random() * 1e6),
    sessionId: sid,
    shadow: SHADOW
  });
  var Studio = {
    async bootEditor() {
      const box = $("[data-editor]");
      try {
        if (typeof window.CanvasApp === "undefined") throw new Error("canvas-full-app.js 未加载");
        if (typeof window.onload !== "function") window.onload = function() {
        };
        await window.CanvasApp.mount(box, { width: 794, height: 1123, mode: "edit", pageMode: "paging" });
        await session.restore();
        const veil = $("[data-veil]");
        if (SHADOW) {
          if (veil) {
            veil.style.opacity = "0";
            setTimeout(() => veil.remove(), 260);
          }
          session.claimLoop();
        } else {
          await session.ensureLinked();
          await session.activate();
          if (veil) {
            veil.style.opacity = "0";
            setTimeout(() => veil.remove(), 260);
          }
          session.claimLoop();
        }
      } catch (e) {
        const note = $("[data-editor-note]");
        if (note) note.innerHTML = "编辑器装载失败：" + esc(String(e && e.message || e)) + '<br><button data-act="retry" style="margin-top:8px">重试</button>';
      }
    }
  };
  function esc(s) {
    return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  }
  window.addEventListener("pagehide", (event) => {
    if (event && event.persisted) return;
    session.release();
  });
  document.addEventListener("click", (e) => {
    const t = e.target.closest("[data-act]");
    if (!t) return;
    const act = t.dataset.act;
    const app = window.CanvasApp;
    if (act === "retry") {
      location.reload();
      return;
    }
    if (!app || !app.isMounted || !app.isMounted()) {
      session.note("编辑器未就绪");
      return;
    }
    if (act === "print") app.print();
    if (act === "undo") app.undo();
    if (act === "redo") app.redo();
    if (act === "continuous" || act === "paging") app.setPageMode(act);
  });
  Studio.bootEditor();
})();
