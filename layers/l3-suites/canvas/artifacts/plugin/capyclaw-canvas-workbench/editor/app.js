(() => {
  // layers/l0-foundation/capyclaw-foundation/abi/control-mode.mjs
  var CONTROL_MODES = Object.freeze(["interface", "browser"]);

  // layers/l0-foundation/capyclaw-foundation/abi/kinds.mjs
  var nonEmpty = { type: "string", minLength: 1 };
  var kebab = { type: "string", pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$" };
  var controlModeSchema = { type: "string", enum: [...CONTROL_MODES] };
  var INTERFACE_KINDS = Object.freeze({
    "skill-provider@1": Object.freeze({
      kind: "skill-provider@1",
      major: 1,
      title: "技能提供者",
      summary: "把一个 SKILL.md 目录注册进 dsh skills 服务，可选附带契约快照与契约注记。",
      unique: false,
      schema: Object.freeze({
        type: "object",
        required: ["skill"],
        additionalProperties: false,
        properties: {
          name: kebab,
          skill: nonEmpty,
          contract: nonEmpty,
          rank: { type: "number", min: 0, max: 1e3 },
          note: { type: "function" }
        }
      })
    }),
    "tool-provider@1": Object.freeze({
      kind: "tool-provider@1",
      major: 1,
      title: "工具提供者",
      summary: "声明一组工具并注册到工具面（注册表 / MCP 壳 / 能力报告）。",
      unique: false,
      schema: Object.freeze({
        type: "object",
        required: ["provide"],
        additionalProperties: false,
        properties: {
          namespace: kebab,
          prefixNamespace: { type: "boolean" },
          provide: { type: "function" },
          instructions: nonEmpty,
          capabilities: { type: "object" }
        }
      }),
      /* namespace 是「注册时给工具名加的前缀」，prefixNamespace:false 表示工具名已自带前缀、
       * 适配器不会再套命名空间（见 lib/adapters/tool-provider.mjs 的
       * `namespace = prefixNamespace === false ? '' : impl.namespace`）——此时 namespace 无意义。
       * schema 表达不了这种条件依赖，放在 extra 里校验，避免逼插件写一个用不到的字段。 */
      extra(impl, errors) {
        if (impl.prefixNamespace !== false && !impl.namespace) {
          errors.push("$.namespace 必填（除非 prefixNamespace:false）");
        }
      }
    }),
    "native-tools@1": Object.freeze({
      kind: "native-tools@1",
      major: 1,
      title: "原生工具提供者",
      summary: "把一组 DSH 原生工具（ctx.tools.register）注册进宿主；tool-provider@1 面向 MCP/工具面注册表，二者不要混用。",
      unique: false,
      schema: Object.freeze({
        type: "object",
        required: ["provide"],
        additionalProperties: false,
        properties: {
          /* 返回工具数组或 { tools }；每项必须是 DSH 原生工具定义（name/description/parameters/handler 等）。 */
          provide: { type: "function" },
          start: { type: "function" },
          stop: { type: "function" }
        }
      })
    }),
    "runtime-driver@1": Object.freeze({
      kind: "runtime-driver@1",
      major: 1,
      title: "运行时驱动",
      summary: "一个长驻进程的启动、就绪、健康与回收；端口由内核分配，应用不自己 spawn。",
      unique: true,
      uniqueBy: "id",
      schema: Object.freeze({
        type: "object",
        required: ["id", "entry"],
        additionalProperties: false,
        properties: {
          id: kebab,
          entry: nonEmpty,
          when: { type: "function" },
          args: { type: "array", items: { type: "string" } },
          port: { type: ["number", "string", "function"] },
          portArg: nonEmpty,
          dir: nonEmpty,
          env: { type: "function" },
          health: {
            type: "object",
            required: ["path"],
            additionalProperties: false,
            properties: {
              path: nonEmpty,
              expect: { type: "object" },
              timeoutMs: { type: "number", min: 1 }
            }
          },
          restart: {
            type: "object",
            additionalProperties: false,
            properties: {
              max: { type: "integer", min: 0 },
              backoffMs: { type: "number", min: 0 }
            }
          }
        }
      })
    }),
    "http-router@1": Object.freeze({
      kind: "http-router@1",
      major: 1,
      title: "路由挂载者",
      summary: "把一组 HTTP 路由挂到内核的共享宿主上，前缀冲突由内核检测。",
      unique: false,
      schema: Object.freeze({
        type: "object",
        required: ["mount", "routes"],
        additionalProperties: false,
        properties: {
          mount: { type: "string", pattern: "^/" },
          routes: { type: "function" },
          host: { type: "string", enum: ["shared", "own"] }
        }
      })
    }),
    "ui-panel@1": Object.freeze({
      kind: "ui-panel@1",
      major: 1,
      title: "界面面板",
      summary: "把静态资源目录挂到挂载点，缓存头与 404 兜底由内核处理。",
      unique: false,
      schema: Object.freeze({
        type: "object",
        required: ["mount", "root"],
        additionalProperties: false,
        properties: {
          mount: { type: "string", pattern: "^/" },
          root: nonEmpty,
          index: nonEmpty,
          cache: { type: "string", enum: ["no-store", "revalidate", "immutable"] }
        }
      })
    }),
    "lifecycle-hook@1": Object.freeze({
      kind: "lifecycle-hook@1",
      major: 1,
      title: "生命周期钩子",
      summary: "在安装 / 启动 / 停止 / 升级四个时点插入行为，时序与幂等由内核保证。",
      unique: false,
      schema: Object.freeze({
        type: "object",
        additionalProperties: false,
        properties: {
          onInstall: { type: "function" },
          onStart: { type: "function" },
          onStop: { type: "function" },
          onUpgrade: { type: "function" }
        }
      }),
      /** schema 表达不了「至少一个钩子」，用额外校验补。 */
      extra(impl, errors) {
        const hooks = ["onInstall", "onStart", "onStop", "onUpgrade"].filter((key) => typeof impl[key] === "function");
        if (!hooks.length) errors.push("$ 至少需要实现一个钩子（onInstall/onStart/onStop/onUpgrade）");
      }
    }),
    "host-event@1": Object.freeze({
      kind: "host-event@1",
      major: 1,
      title: "宿主事件订阅",
      summary: "订阅宿主生命周期/界面注入事件；适配器负责在插件自己的 ctx 上注册与注销。",
      unique: false,
      schema: Object.freeze({
        type: "object",
        required: ["event", "handler"],
        additionalProperties: false,
        properties: {
          event: nonEmpty,
          handler: { type: "function" }
        }
      })
    }),
    "client-panel@1": Object.freeze({
      kind: "client-panel@1",
      major: 1,
      title: "客户端面板",
      summary: "声明页面开机全局变量与可选静态目录；适配器负责 webserver/index-inject 注入与静态挂载。",
      unique: false,
      schema: Object.freeze({
        type: "object",
        additionalProperties: false,
        properties: {
          mount: { type: "string", pattern: "^/" },
          root: nonEmpty,
          index: nonEmpty,
          prepare: { type: "function" },
          bootGlobals: { type: "function" }
        }
      }),
      extra(impl, errors) {
        if (!impl.root && !impl.prepare && !impl.bootGlobals) {
          errors.push("$ 至少需要 root / prepare / bootGlobals 之一");
        }
        if (impl.root && !impl.mount) errors.push("$ 提供 root 时必须同时提供 mount");
      }
    }),
    "own-server@1": Object.freeze({
      kind: "own-server@1",
      major: 1,
      title: "自有 HTTP 面",
      summary: "宿主有网页端口时挂到该端口的前缀下（不新起端口），否则由 service-host 托管独立 loopback origin；需要多条宿主顶层前缀时用 mounts。",
      unique: true,
      uniqueBy: "id",
      schema: Object.freeze({
        type: "object",
        required: ["id"],
        additionalProperties: false,
        properties: {
          id: kebab,
          mount: { type: "string", pattern: "^/" },
          port: { type: ["number", "string", "function"] },
          host: nonEmpty,
          handler: { type: "function" },
          /** 多前缀形态：每条前缀一条 handler，只能嵌入宿主网页端口（无独立 origin）。 */
          mounts: {
            type: "array",
            items: {
              type: "object",
              required: ["path", "handler"],
              additionalProperties: false,
              properties: {
                path: { type: "string", pattern: "^/" },
                handler: { type: "function" }
              }
            }
          },
          start: { type: "function" },
          stop: { type: "function" }
        }
      }),
      /* 单挂载与多前缀二选一：handler 或非空 mounts 恰好一个，且前缀不许重复——
       * 这两条是 schema 表达不了的交叉约束，放在 extra 里一次报清。 */
      extra(impl, errors) {
        const mounts = Array.isArray(impl.mounts) ? impl.mounts : [];
        const hasSingle = typeof impl.handler === "function";
        if (!mounts.length && !hasSingle) {
          errors.push("$ 需要 handler（单挂载）或非空 mounts（多前缀）之一");
          return;
        }
        if (mounts.length && hasSingle) errors.push("$ handler 与 mounts 只能二选一");
        const seen = /* @__PURE__ */ new Set();
        mounts.forEach((mount, index) => {
          const path = mount && typeof mount.path === "string" ? mount.path : null;
          if (path === null) return;
          if (seen.has(path)) errors.push(`mounts[${index}].path 重复：${path}`);
          seen.add(path);
        });
      }
    }),
    "service-provider@1": Object.freeze({
      kind: "service-provider@1",
      major: 1,
      title: "宿主服务提供者",
      summary: "向宿主 ctx 提供一个具名服务；服务工厂必须同步，异步启动放在 start 钩子里。",
      unique: true,
      uniqueBy: "service",
      schema: Object.freeze({
        type: "object",
        required: ["service", "provide"],
        additionalProperties: false,
        properties: {
          service: nonEmpty,
          provide: { type: "function" },
          when: { type: "function" },
          start: { type: "function" },
          stop: { type: "function" }
        }
      })
    }),
    "workbench@1": Object.freeze({
      kind: "workbench@1",
      major: 1,
      title: "工作台宿主",
      summary: "一次声明装配工作台的多面（工具面/描述符面/自检/表面握手/活动台账），装配细节与宿主服务由内核适配器统一完成。",
      unique: true,
      uniqueBy: "id",
      schema: Object.freeze({
        type: "object",
        required: ["id", "mountPath", "domain", "setup"],
        additionalProperties: false,
        properties: {
          id: kebab,
          mountPath: { type: "string", pattern: "^/" },
          domain: kebab,
          title: nonEmpty,
          suite: nonEmpty,
          controlMode: controlModeSchema,
          setup: { type: "function" }
        }
      })
    }),
    "raw@1": Object.freeze({
      kind: "raw@1",
      major: 1,
      title: "原生插件（逃生舱）",
      summary: "极少数需要自定义装配的插件；必须在 meta/foundation.allowlist.json 登记，且不得与其他接口混用。",
      unique: false,
      exclusive: true,
      schema: Object.freeze({
        type: "object",
        required: ["apply"],
        additionalProperties: false,
        properties: {
          apply: { type: "function" }
        }
      })
    })
  });
  var INTERFACE_KIND_NAMES = Object.freeze(Object.keys(INTERFACE_KINDS));

  // layers/l0-foundation/capyclaw-foundation/abi/errors.mjs
  var ERROR_CODES = Object.freeze({
    /** 插件入口形状不对：缺 name / 没有 implements / 导出了 apply 等。 */
    E_PLUGIN_SHAPE: "E_PLUGIN_SHAPE",
    /** 插件声明的 ABI 主版本与内核不兼容。 */
    E_ABI_MISMATCH: "E_ABI_MISMATCH",
    /** 描述符的 kind 不在内核认识的接口表里。 */
    E_KIND_UNKNOWN: "E_KIND_UNKNOWN",
    /** 描述符字段不满足接口 schema。 */
    E_SCHEMA: "E_SCHEMA",
    /** 内核没有提供该能力（通常是 os.* 子系统缺失）。 */
    E_CAP_MISSING: "E_CAP_MISSING",
    /** 唯一性接口被第二个插件实现（例如同 id 的 runtime-driver）。 */
    E_DUP_INTERFACE: "E_DUP_INTERFACE",
    /** 同名插件被重复挂载。 */
    E_DUP_PLUGIN: "E_DUP_PLUGIN",
    /** 内核没有为这个 kind 注册适配器（接口定义存在但实现未就绪）。 */
    E_KIND_UNAVAILABLE: "E_KIND_UNAVAILABLE",
    /** 适配器在编译期抛错。 */
    E_ADAPTER_THREW: "E_ADAPTER_THREW",
    /** 插件入口没有拿到 baseUrl，相对路径无法解析。 */
    E_BASE_URL_MISSING: "E_BASE_URL_MISSING",
    /** 运行时没有 ctx.os：foundation 未安装或未启用。 */
    E_KERNEL_MISSING: "E_KERNEL_MISSING",
    E_KERNEL_CLOSED: "E_KERNEL_CLOSED",
    E_NOT_READY: "E_NOT_READY",
    E_CAP_RESERVED: "E_CAP_RESERVED",
    E_CAP_CONFLICT: "E_CAP_CONFLICT"
  });

  // layers/l0-foundation/capyclaw-foundation/abi/spec.mjs
  var KINDS = Object.freeze({
    "skill-provider": "skill-provider@1",
    "tool-provider": "tool-provider@1",
    "native-tools": "native-tools@1",
    "runtime-driver": "runtime-driver@1",
    "http-router": "http-router@1",
    "ui-panel": "ui-panel@1",
    "lifecycle-hook": "lifecycle-hook@1",
    "host-event": "host-event@1",
    "client-panel": "client-panel@1",
    "own-server": "own-server@1",
    "service-provider": "service-provider@1",
    workbench: "workbench@1",
    raw: "raw@1"
  });

  // layers/l0-foundation/capyclaw-foundation/abi/visibility.mjs
  var VISIBILITY_MESSAGE = "capyclaw:workbench:visibility";
  var VISIBILITY_ACK_MESSAGE = "capyclaw:workbench:visibility-ack";
  var VISIBILITY_STATES = Object.freeze(["foreground", "background", "hidden", "detached"]);
  var VISIBILITY_DEFAULTS = Object.freeze({
    detachAfterMs: 12e4,
    visibilityAckTimeoutMs: 1500,
    hiddenGraceMs: 250
  });
  var STATE_SET = new Set(VISIBILITY_STATES);
  function isVisibilityState(value) {
    return typeof value === "string" && STATE_SET.has(value);
  }
  function normalizeVisibilityState(value) {
    return isVisibilityState(value) ? value : "foreground";
  }

  // layers/l0-foundation/capyclaw-foundation/abi/app-manifest.mjs
  var APP_KINDS = Object.freeze(["direct", "bridge"]);
  var APP_DATA_SCOPES = Object.freeze(["home", "profile"]);
  var APP_DECLARATION_FIELDS = Object.freeze([
    "$schema",
    "id",
    "kind",
    "title",
    "surface",
    "suite",
    "requiredPublicPackages",
    "hasTools",
    "order",
    "description",
    "categories",
    "homepage",
    "publisher",
    "license",
    "icon",
    "lifecycle",
    "supersedes"
  ]);
  var APP_RUNTIME_FIELDS = Object.freeze([
    "schemaVersion",
    "id",
    "kind",
    "title",
    "surface",
    "version",
    "hasTools",
    "description",
    "categories",
    "homepage",
    "publisher",
    "license",
    "icon",
    "lifecycle",
    "supersedes",
    "runtime"
  ]);

  // layers/l0-foundation/capyclaw-foundation/abi/platform-tools.mjs
  var PLATFORM_TOOLS = Object.freeze([
    { name: "file_put", owner: "@capyclaw/file-center", purpose: "把文件收进文件中心，返回 @file/<id>", substrate: true },
    { name: "file_list", owner: "@capyclaw/file-center", purpose: "列出文件中心条目（按归属/标签过滤）", substrate: true },
    { name: "file_stat", owner: "@capyclaw/file-center", purpose: "查看条目元数据，不取字节", substrate: true },
    { name: "file_path", owner: "@capyclaw/file-center", purpose: "把中心文件物化成宿主机路径", substrate: true },
    { name: "file_update", owner: "@capyclaw/file-center", purpose: "改条目属性（名字/标签/可见范围）", substrate: true },
    { name: "file_delete", owner: "@capyclaw/file-center", purpose: "删除条目（默认软删）", substrate: true },
    { name: "file_gc", owner: "@capyclaw/file-center", purpose: "清理派生物与无引用字节", substrate: false },
    { name: "capyclaw_setup", owner: "@capyclaw/capyclaw", purpose: "对比便携清单，给出安装计划（只读）", substrate: false },
    { name: "capyclaw_manifest", owner: "@capyclaw/capyclaw", purpose: "展示便携启动环境清单（只读）", substrate: false },
    { name: "capyclaw_health", owner: "@capyclaw/capyclaw", purpose: "报告已启用与已禁用的 bundle", substrate: false },
    { name: "capyclaw_plugin_log", owner: "@capyclaw/capyclaw", purpose: "查询插件日志（本地只读）", substrate: false },
    { name: "capyclaw_status", owner: "@capyclaw/capyclaw", purpose: "检测系统并与清单对比（只读）", substrate: false },
    { name: "capyclaw_export_environment", owner: "@capyclaw/capyclaw", purpose: "导出当前 profile 的环境清单", substrate: false },
    { name: "capyclaw_sync", owner: "@capyclaw/capyclaw", purpose: "预览或应用跨平台 profile 装配", substrate: false },
    { name: "capyclaw_apps", owner: "@capyclaw/capyclaw", purpose: "列出已安装 app 与随包清单（只读）", substrate: false },
    { name: "capyclaw_app_install", owner: "@capyclaw/capyclaw", purpose: "按 registry spec 安装 app 套件（默认 dry-run）", substrate: false },
    { name: "capyclaw_app_uninstall", owner: "@capyclaw/capyclaw", purpose: "卸载 app，可选清理其声明的数据目录（默认 dry-run）", substrate: false }
  ]);
  var PLATFORM_TOOL_NAMES = Object.freeze(PLATFORM_TOOLS.map((tool) => tool.name));
  var PLATFORM_SUBSTRATE_NAMES = Object.freeze(
    PLATFORM_TOOLS.filter((tool) => tool.substrate).map((tool) => tool.name)
  );
  var PLATFORM_TOOL_PREFIXES = Object.freeze(["file_", "capyclaw_"]);

  // layers/l2-libraries/capyclaw-document-workbench/src/client/visibility.mjs
  function createVisibilitySubscriber({ onState = () => {
  }, win = globalThis.window, sendAck = true } = {}) {
    let state = "foreground";
    let started = false;
    const listeners = [];
    const transition = (next, data) => {
      if (next === state) return;
      state = next;
      onState(state, data);
    };
    const onMessage = (event) => {
      const origin = win && win.location && win.location.origin;
      if (event.origin !== origin) return;
      const data = event.data;
      if (!data || data.type !== VISIBILITY_MESSAGE) return;
      const next = normalizeVisibilityState(data.state);
      transition(next, data);
      if (sendAck && event.source) {
        event.source.postMessage({ type: VISIBILITY_ACK_MESSAGE, state, sid: data.sid }, event.origin);
      }
    };
    const onDocVisibility = () => {
      const doc = win && win.document;
      transition(doc && doc.hidden ? "hidden" : "foreground");
    };
    function start() {
      if (started || !win || typeof win.addEventListener !== "function") return;
      started = true;
      win.addEventListener("message", onMessage);
      listeners.push([win, "message", onMessage]);
      if (win.parent === win) {
        const doc = win.document;
        if (doc && typeof doc.addEventListener === "function") {
          doc.addEventListener("visibilitychange", onDocVisibility);
          listeners.push([doc, "visibilitychange", onDocVisibility]);
        }
      }
    }
    function stop() {
      if (!started) return;
      started = false;
      for (const [target, type, handler] of listeners) {
        try {
          target.removeEventListener(type, handler);
        } catch {
        }
      }
      listeners.length = 0;
    }
    return {
      start,
      stop,
      get state() {
        return state;
      }
    };
  }

  // layers/l0-foundation/capyclaw-plugin-kit/src/editor/heartbeat.mjs
  var HEARTBEAT_INTERVAL_MS = 3e3;

  // layers/l2-libraries/capyclaw-document-workbench/src/client/index.mjs
  var DEFAULTS = {
    pollTimeoutSec: 3,
    claimRetryMs: 800,
    activeClaimRetryMs: 1500,
    /* 心跳间隔取 plugin-kit 单一真源 HEARTBEAT_INTERVAL_MS（3s），与 heartbeat-worker.js
     * 的 setInterval 字面量同拍（worker 侧由 plugin-kit drift 测试钉死，防再次漂移）。 */
    heartbeatMs: HEARTBEAT_INTERVAL_MS,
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
    apiBase: apiBase2 = "",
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
    },
    /* 渲染面可见性回调（标准 §4）：宿主信号 → 适配器挂起/恢复渲染。
     * 只影响渲染面；桥接面节奏不受它驱动（P2/P3）。 */
    onVisibility = () => {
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
      /* 渲染面可见性（标准 §3/§4）：初始 foreground，宿主信号驱动迁移。
       * 订阅器在 claimLoop 注册唤醒监听处创建并 start，stop() 一并摘除。 */
      visibilityState: "foreground",
      visibilitySubscriber: null,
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
      if (!st.visibilitySubscriber) {
        st.visibilitySubscriber = createVisibilitySubscriber({
          onState: (state) => {
            st.visibilityState = state;
            onVisibility(state);
          }
        });
        st.visibilitySubscriber.start();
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
          navigator.sendBeacon(apiBase2 + "/release", body);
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
        worker.postMessage({ type: "start", data: { clientId: st.clientId, apiBase: apiBase2 } });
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
      try {
        st.visibilitySubscriber?.stop();
      } catch {
      }
      st.visibilitySubscriber = null;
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
      /* 渲染面当前可见性（标准 §3）：foreground/background/hidden/detached。
       * 只读投影；迁移由宿主信号驱动，桥接面不读它来节流。 */
      get visibilityState() {
        return st.visibilityState;
      },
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

  // layers/l3-suites/canvas/src/editor/screenshot.js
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

  // layers/l3-suites/canvas/src/editor/session.js
  var API_BASE = new URL("api/desktop/works/canvas-bridge", document.baseURI).pathname.replace(/\/$/, "");
  function applyRenderVisibility(state, win = window) {
    const suspended = state === "hidden" || state === "detached";
    win.__CAPYCLAW_RENDER_SUSPENDED__ = suspended;
    if (typeof win.CustomEvent === "function" && typeof win.dispatchEvent === "function") {
      win.dispatchEvent(new win.CustomEvent("capyclaw:render-visibility", { detail: { state } }));
    }
    return suspended;
  }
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
    apiBase: apiBase2 = API_BASE,
    editorRoot = () => document
  }) {
    const sid = String(sessionId || "").trim();
    let echoBracket = false;
    let lastLoadedSnapshot = null;
    const adapter = {
      isMounted() {
        const app = getApp();
        return !!(app && app.isMounted && app.isMounted());
      },
      meta() {
        const meta = { app: "canvas-editor", capabilities: ["block-write", "exec-commands", "table", "image"] };
        if (sid) meta.sessionId = sid;
        return meta;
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
      apiBase: apiBase2,
      clientId,
      sessionId: sid,
      shadow,
      adapter,
      authority: "editor",
      documentKey: "doc",
      documentPath: "/doc",
      storage: shadow ? null : typeof localStorage !== "undefined" ? localStorage : null,
      heartbeatWorkerUrl: "./heartbeat-worker.js",
      singletonKey: sid ? "canvas-workbench-singleton@" + sid : "canvas-workbench-singleton",
      /* 表面可见性回调（共享 client 订阅宿主 visibility 消息后调用）：只挂起渲染面。 */
      onVisibility: (state) => applyRenderVisibility(state),
      onStatus: ui2.badge,
      onNote: ui2.note
    });
    return client;
  }

  // layers/l3-suites/canvas/src/editor/transport.js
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

  // layers/l3-suites/canvas/src/editor/ui.js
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

  // layers/l3-suites/canvas/src/editor/main.js
  var SESSION_PATH = /\/s\/([A-Za-z0-9][A-Za-z0-9._~-]{0,127})(?=\/|$)/;
  var sessionFromPath = (pathname) => {
    const m = SESSION_PATH.exec(pathname || "");
    return m ? m[1] : "";
  };
  var MOUNT_BASE = (() => {
    const stripped = String(location.pathname).replace(/\/s\/[A-Za-z0-9][A-Za-z0-9._~-]{0,127}(?=\/|$)/, "");
    return stripped.endsWith("/") ? stripped : stripped + "/";
  })();
  var SHADOW = new URLSearchParams(location.search).get("shadow") === "1";
  var $ = (sel) => document.querySelector(sel);
  function computeApiBase(sid) {
    if (sid) return MOUNT_BASE + "s/" + sid + "/api/desktop/works/canvas-bridge";
    return new URL("api/desktop/works/canvas-bridge", document.baseURI).pathname.replace(/\/$/, "");
  }
  function sessionUrl(sid) {
    const params = new URLSearchParams(location.search);
    params.delete("session");
    const query = params.toString();
    return MOUNT_BASE + "s/" + sid + "/" + (query ? "?" + query : "") + location.hash;
  }
  var currentSid = sessionFromPath(location.pathname);
  var apiBase = computeApiBase(currentSid);
  var transport = createTransport(apiBase);
  var session = null;
  var ui = createUi();
  function initSession(sid) {
    currentSid = String(sid || "").trim();
    apiBase = computeApiBase(currentSid);
    transport = createTransport(apiBase);
    session = createEditorSession({
      api: transport.api,
      ui,
      clientId: "cw_" + Date.now() + "_" + Math.floor(Math.random() * 1e6),
      sessionId: currentSid,
      apiBase,
      shadow: SHADOW
    });
    return session;
  }
  function announceSession() {
    if (!currentSid) return;
    fetch(apiBase + "/activate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: currentSid }),
      keepalive: true
    }).catch(() => {
    });
  }
  window.addEventListener("focus", announceSession);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) announceSession();
  });
  window.addEventListener("capyclaw:render-visibility", (e) => {
    if (e && e.detail && e.detail.state === "foreground") announceSession();
  });
  initSession(currentSid);
  announceSession();
  function removeVeil() {
    const veil = $("[data-veil]");
    if (veil) {
      veil.style.opacity = "0";
      setTimeout(() => veil.remove(), 260);
    }
  }
  var Studio = {
    async bootEditor() {
      const box = $("[data-editor]");
      try {
        if (typeof window.CanvasApp === "undefined") throw new Error("canvas-full-app.js 未加载");
        if (typeof window.onload !== "function") window.onload = function() {
        };
        await window.CanvasApp.mount(box, { width: 794, height: 1123, mode: "edit", pageMode: "paging" });
        await session.restore();
        if (SHADOW) {
          removeVeil();
          session.claimLoop();
        } else {
          await session.ensureLinked();
          await session.activate();
          removeVeil();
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
  var SWITCH_TIMEOUT_MS = 15e3;
  function withTimeout(promise, ms) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("切换会话超时（" + ms + "ms）")), ms);
      promise.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        }
      );
    });
  }
  var switchChain = Promise.resolve();
  async function doSwitch(sid, ack) {
    if (sid === currentSid) {
      ack();
      return;
    }
    const url = sessionUrl(sid);
    try {
      const old = session;
      if (old) {
        try {
          await old.stop();
        } catch {
        }
        try {
          old.release();
        } catch {
        }
      }
      initSession(sid);
      await withTimeout((async () => {
        if (typeof window.CanvasApp === "undefined") throw new Error("canvas-full-app.js 未加载");
        if (typeof window.onload !== "function") window.onload = function() {
        };
        if (!window.CanvasApp.isMounted || !window.CanvasApp.isMounted()) {
          await window.CanvasApp.mount($("[data-editor]"), { width: 794, height: 1123, mode: "edit", pageMode: "paging" });
        }
        await session.restore();
        await session.ensureLinked();
        await session.activate();
      })(), SWITCH_TIMEOUT_MS);
      session.claimLoop();
      history.replaceState(null, "", url);
      removeVeil();
      announceSession();
      ack();
    } catch (error) {
      ack();
      location.replace(url);
    }
  }
  function requestSwitch(sid, ack) {
    const target = String(sid || "").trim();
    if (!target) return Promise.resolve();
    switchChain = switchChain.then(() => doSwitch(target, ack || (() => {
    })));
    return switchChain;
  }
  window.addEventListener("message", (ev) => {
    if (ev.origin !== location.origin) return;
    const data = ev.data;
    if (!data || data.type !== "capyclaw:workbench:session") return;
    const sid = String(data.sid || "").trim();
    if (!sid) return;
    const source = ev.source;
    const origin = ev.origin;
    requestSwitch(sid, () => {
      try {
        if (source) source.postMessage({ type: "capyclaw:workbench:session-ack", sid }, origin);
      } catch {
      }
    });
  });
  window.addEventListener("pagehide", (event) => {
    if (event && event.persisted) return;
    if (session) session.release();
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
