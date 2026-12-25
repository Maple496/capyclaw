/**
 * DSH CLI 诊断分类器：把 `dsh plugin` 的 stdout/stderr 原文归类为稳定的错误码 + 可执行的 remedy。
 *
 * 为什么需要：DSH 对安装失败只给一段文字（"installation rejected: … is incompatible with dsh …" /
 * "to accept the risk, run: dsh plugin … allow-version … --accept-risk" / "restored package.json …" /
 * "process N … still running" / Windows EPERM: … package.json.lock）。商店以前把它们一律包成
 * DSH_CLI_FAILED 502，用户只看到一截 toast，AI 也拿不到「能不能重试、该怎么修」。
 *
 * 规则（按优先级匹配，第一条命中即返回）：
 *   INCOMPATIBLE_DSH   DSH 拒绝：engines.dsh 不满足（不可重试；remedy = allow-version 命令）
 *   BUNDLE_REJECTED    DSH 拒绝启用 bundle（平台/其它 activation 拒绝；不可重试）
 *   PROFILE_BUSY       另一个操作仍在运行（process N … still running；可稍后重试）
 *   PROFILE_LOCKED     package.json 锁争用 / EPERM / EBUSY（可稍后重试；Windows 常见于 DSH 正在写 profile）
 *   TARBALL_UNREACHABLE 404 / ENOTFOUND / ECONNRESET / ETIMEDOUT / ERR_PNPM_FETCH_*（网络类；可重试一次）
 *   INTEGRITY_MISMATCH ERR_PNPM_TARBALL_INTEGRITY / integrity check failed（包坏了或被替换；不可重试）
 *   PNPM_FAILED        pnpm 其它错误（ERR_PNPM_* / exit 非 0 但无法归类；不可自动重试）
 *   DSH_CLI_FAILED     兜底
 *
 * 每条结果都带：kind（incompatible / busy / network / package / unknown）、retryable、remedy（给用户看的下一步）、
 * restored（DSH 是否已自动回滚 profile）、diagnosticsLog（.plugin-manager 下日志路径，若原文里有）。
 *
 * 纯函数、不抛错；正则只依赖 DSH 0.3.0-rc.x 的文案（见 test/cli-diagnostics.test.mjs 的快照样本）。
 */

/** DSH 的 allow-version 建议命令：原文形如 "dsh: to accept the risk, run: dsh plugin --profile desktop allow-version X@Y --dsh-version Z --accept-risk"。 */
const ALLOW_VERSION = /to accept the risk, run:\s*(dsh plugin [^\r\n]*?allow-version[^\r\n]*?--accept-risk)/i
/** 版本不兼容：Plugin X@Y is incompatible with dsh Z: requirements {...} */
const INCOMPATIBLE = /installation rejected:[^\n]*incompatible with dsh|is incompatible with dsh|requirements \{"engines\.dsh"/i
/** bundle 激活被拒（非版本原因）：bundle activation rejected / requires capability … not available */
const BUNDLE_REJECTED = /bundle activation rejected|activation rejected|E_CAP_MISSING|需要的能力不可用|capabilities? (is|are) not available/i
/** 另一个操作仍在运行 */
const BUSY = /still running|another (operation|install|plugin command) (is|already) (in progress|running)|run\.json/i
/** 文件锁 / 权限争用（Windows 常见：EPERM: operation not permitted, open '…\package.json.lock'；EBUSY: resource busy or locked） */
const LOCKED = /EPERM|EACCES|EBUSY|resource busy or locked|operation not permitted|package\.json\.lock|being used by another process/i
/** 网络 / 包不可达 */
const NETWORK = /\b404\b|ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ERR_PNPM_FETCH(_\w+)?|ERR_PNPM_(META|TARBALL)_FETCH|Request timed out|fetch (failed|error)|getaddrinfo/i
/** 完整性 */
const INTEGRITY = /ERR_PNPM_TARBALL_INTEGRITY|integrity (check )?failed|sha512 (mismatch|不符)|Content of the tarball does not match/i
/** DSH 已自动回滚 */
const RESTORED = /restored package\.json[^\n]*/i
/** 诊断日志路径 */
const LOG_PATH = /diagnostics:\s*([^\s\r\n]+[\/\\]\.plugin-manager[\/\\]logs[\/\\][^\s\r\n]+)/i
const EXIT_LINE = /exit code (\d+)|exit (\d+)/i

const tail = (text, n = 1200) => String(text || '').trim().slice(-n)

/**
 * @param {{ stdout?: string, stderr?: string, exitCode?: number|null, signal?: string|null }} result
 * @returns {{ code: string, kind: string, retryable: boolean, remedy: string|null, restored: boolean, diagnosticsLog: string|null, detail: string, exitCode: number|null }}
 */
export function classifyCliFailure(result = {}) {
  const stdout = String(result.stdout || '')
  const stderr = String(result.stderr || '')
  const text = `${stderr}\n${stdout}`
  const exitCode = typeof result.exitCode === 'number' ? result.exitCode : (EXIT_LINE.exec(text) ? Number((EXIT_LINE.exec(text)[1] || EXIT_LINE.exec(text)[2])) : null)
  const restored = RESTORED.test(text)
  const diagnosticsLog = (LOG_PATH.exec(text) || [])[1] || null
  const detail = tail(stderr || stdout)

  let hit
  if ((hit = ALLOW_VERSION.exec(text))) {
    return { code: 'INCOMPATIBLE_DSH', kind: 'incompatible', retryable: false, remedy: `该插件要求的 DSH 版本与当前运行版本不匹配。若确认要承担风险，可在终端执行：${hit[1].trim()}`, restored, diagnosticsLog, detail, exitCode }
  }
  if (INCOMPATIBLE.test(text)) {
    return { code: 'INCOMPATIBLE_DSH', kind: 'incompatible', retryable: false, remedy: '该插件要求的 DSH 版本与当前运行版本不匹配；请升级 DSH 或换一个兼容版本。', restored, diagnosticsLog, detail, exitCode }
  }
  if (BUNDLE_REJECTED.test(text)) {
    return { code: 'BUNDLE_REJECTED', kind: 'incompatible', retryable: false, remedy: 'DSH 拒绝启用该插件（所需能力/平台不满足）。看详情里的原因；通常是缺少前置插件或平台不支持。', restored, diagnosticsLog, detail, exitCode }
  }
  if (BUSY.test(text)) {
    return { code: 'PROFILE_BUSY', kind: 'busy', retryable: true, remedy: '同一 profile 上已有一次插件操作正在进行；等它结束后再试。', restored, diagnosticsLog, detail, exitCode }
  }
  if (LOCKED.test(text)) {
    return { code: 'PROFILE_LOCKED', kind: 'busy', retryable: true, remedy: 'DSH 正在写 profile（package.json 被占用/锁定）；稍等几秒再试，若反复出现请重启 DSH 后再装。', restored, diagnosticsLog, detail, exitCode }
  }
  if (INTEGRITY.test(text)) {
    return { code: 'INTEGRITY_MISMATCH', kind: 'package', retryable: false, remedy: '下载到的包与目录登记的校验值不一致（包被替换或发布不完整）；不要重试，请联系发布方。', restored, diagnosticsLog, detail, exitCode }
  }
  if (NETWORK.test(text)) {
    return { code: 'TARBALL_UNREACHABLE', kind: 'network', retryable: true, remedy: '下载插件包失败（网络/registry 不可达或包地址 404）；检查网络后可重试一次，404 说明该包尚未发布。', restored, diagnosticsLog, detail, exitCode }
  }
  return { code: 'PNPM_FAILED', kind: 'unknown', retryable: false, remedy: 'DSH/pnpm 执行失败；看详情末尾的原因。若反复出现，可重启 DSH 后再试。', restored, diagnosticsLog, detail, exitCode }
}

/** 把 Error 上的 exitCode/stdout/stderr + 分类结果整理成可下发字段（不含整段 stdout）。 */
export function describeCliFailure(error, extra = {}) {
  const result = {
    stdout: error?.stdout, stderr: error?.stderr, exitCode: error?.exitCode,
  }
  const c = classifyCliFailure(result)
  return { ...c, ...extra }
}
