/**
 * @capyclaw/publisher 的浏览器半边：插件页里的「拖拽发布」标签页。
 *
 * 把打包好的插件包（.zip / .tgz / .tar.gz）拖进来 → 宿主解包并规划版本
 * → 确认后 npm publish → 可选地把本机安装更新到刚发布的版本。
 *
 * 发布是不可撤销动作，所以这里固定两段：拖入只做预检（不碰 registry），
 * 点「发布」才真的调 /publisher-drop/publish。发布成功后用插件页自带的
 * install({ spec: 'name@version' }) 把本机升级交给官方安装器。
 */
window.__ModuleLoader__.load({
  id: '@capyclaw/publisher',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'publisherDrop'

    const DICT = {
      en: {
        tab: 'Drop to publish',
        heading: 'Drop a package to publish',
        hint: 'Accepts .zip / .tgz / .tar.gz. The archive is unpacked locally, version-checked against npm, and published only after you confirm.',
        choose: 'Choose a file…',
        once: 'One archive at a time.',
        unsupported: 'Unsupported file type. Use .zip, .tgz or .tar.gz.',
        tooLarge: 'That archive is larger than 32 MB.',
        reading: 'Reading the package…',
        analysing: 'Checking npm versions and publish gates…',
        unavailable: 'The Host route is not reachable. Drag-and-drop publishing only works in the Web GUI.',
        failed: 'Could not prepare the package:',
        npmUser: 'npm as',
        npmMissing: 'npm is not logged in on the Host — run npm login first.',
        review: 'Ready to publish',
        fromVersion: 'in package',
        latestVersion: 'on npm',
        targetVersion: 'will publish',
        modeFirst: 'first release',
        modeAhead: 'newer than npm',
        modeBump: 'patch +1',
        files: 'files',
        selfContained: 'self-contained',
        thin: 'dependencies resolved at install time',
        blocking: 'Blocked',
        warnings: 'Heads-up',
        publishAndUpdate: 'Publish and update this machine',
        publishOnly: 'Publish only',
        repick: 'Pick another',
        publishing: 'Publishing to npm… this can take a few seconds',
        dryRunning: 'Dry run: npm will validate the package without publishing…',
        done: 'Published',
        doneHint: 'The package is live on npm.',
    unverified: 'npm accepted the publish, but the registry does not list this version yet — it usually shows up within a minute.',
        openNpm: 'Open on npm',
        updateNow: 'Update this machine to',
        updating: 'Handing it to the plugin installer…',
        updated: 'Handed to the installer — confirm the install dialog.',
        again: 'Publish another',
        recent: 'Recently published here',
        discardFailed: 'Could not drop the staged package; it will be cleaned up later.',
        dryRun: 'Dry run first',
        dryRunTitle: 'Dry run passed',
        dryRunHint: 'npm accepted this package. Nothing was published — publish again to make it real.',
        errBusy: 'The previous publish is still running. Try again in a moment.',
        errStageMissing: 'This preview expired. Drop the package again.',
        errGate: 'The package did not pass the publish gates.',
        errPublish: 'npm rejected the publish.',
        errDryRun: 'Dry run failed — npm would reject this package.',
        errUnpack: 'Could not unpack the archive.',
        errEmpty: 'The archive is empty.',
        errBadRequest: 'Malformed request.',
        errInternal: 'The Host route crashed while handling this.',
        errRegistry: 'Could not read this package from npm.',
        errCorrupted: 'npm accepted the publish but the version is not readable yet. Verify with npm view.',
    errVersionExists: 'That version is already on npm. Bump the version in package.json, or drop the package again to auto-increment.',
    errOtp: 'npm wants a two-factor code. Publish from a terminal with OTP, or turn off 2FA for this package.',
    errNoAuth: 'npm does not accept the current identity. Run npm login on the host, or set NODE_AUTH_TOKEN.',
        retryPublish: 'Retry the publish',
        timeout: 'The Host did not answer within 120s. The npm call may still be running — check with npm view before retrying.',
      },
      zh: {
        tab: '拖拽发布',
        heading: '把插件包拖到这里发布',
        hint: '支持 .zip / .tgz / .tar.gz。压缩包会解到本机，先和 npm 上的版本比对、过发布闸；确认后才会真的发布。',
        choose: '选择文件…',
        once: '一次只能拖一个压缩包。',
        unsupported: '不支持的文件类型，请用 .zip、.tgz 或 .tar.gz。',
        tooLarge: '压缩包超过 32 MB 上限。',
        reading: '正在读取插件包…',
        analysing: '正在比对 npm 版本、跑发布闸…',
        unavailable: '没有连上宿主路由，拖拽发布只在 Web 版可用。',
        failed: '准备发布失败：',
        npmUser: 'npm 身份',
        npmMissing: '宿主还没登录 npm——先在终端里 npm login。',
        review: '准备就绪',
        fromVersion: '包内版本',
        latestVersion: 'npm 最新',
        targetVersion: '本次发布',
        modeFirst: '首次发布',
        modeAhead: '比 npm 新',
        modeBump: '补丁 +1',
        files: '个文件',
        selfContained: '自包含产物',
        thin: '依赖在安装时解析',
        blocking: '不能发布',
        warnings: '注意',
        publishAndUpdate: '发布并更新本机',
        publishOnly: '只发布',
        repick: '换一个包',
        publishing: '正在 npm publish…通常几秒',
        dryRunning: '预演：npm 只校验、不写 registry…',
        done: '发布成功',
        doneHint: '这个版本已经在 npm 上了。',
    unverified: 'npm 已经收下这次发布，但 registry 还没同步出这个版本——通常一分钟内就能查到。',
        openNpm: '在 npm 打开',
        updateNow: '把本机更新到',
        updating: '正在交给插件安装器…',
        updated: '已交给安装器，请在安装对话框里确认。',
        again: '再发一个',
        recent: '本次会话发布记录',
        discardFailed: '没能放弃这次预检，稍后会自动清理。',
        dryRun: '先预演一遍',
        dryRunTitle: '预演通过',
        dryRunHint: 'npm 接受这个包，但还没有真的发布——再点一次「只发布」才会写进 registry。',
        errBusy: '上一次发布还没结束，请稍等一下。',
        errStageMissing: '这次预检已经过期，重新把包拖进来吧。',
        errGate: '这个包没通过发布闸。',
        errPublish: 'npm 拒绝了这次发布。',
        errDryRun: '预演失败——npm 会拒绝这个包。',
        errUnpack: '压缩包解不开。',
        errEmpty: '压缩包是空的。',
        errBadRequest: '请求格式不对。',
        errInternal: '宿主路由处理时崩了，可以重试一次。',
        errRegistry: '读不到 npm 上这个包的信息。',
        errCorrupted: '发布已经提交，但 registry 还读不到这个版本；稍后用 npm view 核对。',
    errVersionExists: '这个版本号已经在 npm 上了。把包里的 version 改高一点，或重新拖进来让发布器自动 +1。',
    errOtp: 'npm 要求两步验证码。先在终端带 OTP 发布一次，或关掉这个包的 2FA 要求。',
    errNoAuth: 'npm 不认当前身份。在宿主机执行 npm login，或设置 NODE_AUTH_TOKEN 后重启 DSH。',
        retryPublish: '重新发布',
        timeout: '宿主 120 秒没有响应。npm 那一侧可能还在跑，先用 npm view 确认再重试。',
      },
    }

    /** 服务端的 error 码 → 本地文案（服务端消息是中文的，英文界面不能直接显示）。 */
    const ERROR_KEYS = {
      busy: 'errBusy',
      'stage-missing': 'errStageMissing',
      'gate-failed': 'errGate',
      'publish-failed': 'errPublish',
      'dry-run-failed': 'errDryRun',
      'unpack-failed': 'errUnpack',
      'too-large': 'tooLarge',
      empty: 'errEmpty',
      'bad-request': 'errBadRequest',
      internal: 'errInternal',
      'registry-unreachable': 'errRegistry',
      'publish-corrupted': 'errCorrupted',
      'version-exists': 'errVersionExists',
      'otp-required': 'errOtp',
      'not-authenticated': 'errNoAuth',
    }

    function failText(payload, t, fallback) {
      const key = payload && ERROR_KEYS[payload.error]
      if (key) return t(key)
      return (payload && (payload.message || payload.error)) || fallback
    }

    function useLocaleRevision(locale) {
      const [revision, setRevision] = React.useState(() => locale.getSnapshot().revision)
      React.useEffect(() => locale.subscribe(() => setRevision(locale.getSnapshot().revision)), [locale])
      return revision
    }

    const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
    const small = { fontSize: 12, lineHeight: 1.6, color: 'var(--dsw-alias-label-secondary)' }
    const labelStyle = {
      fontSize: 11.5,
      letterSpacing: 0.3,
      textTransform: 'uppercase',
      color: 'var(--dsw-alias-label-secondary)',
    }

    function icon(paths, size) {
      return h(
        'svg',
        { viewBox: '0 0 48 48', width: size, height: size, fill: 'none', 'aria-hidden': true },
        ...paths.map((props, index) => h('path', { key: index, ...props })),
      )
    }

    const Stroke = {
      stroke: 'var(--dsw-alias-brand-primary)',
      strokeWidth: 2.4,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    }

    const CloudArrow = () => icon([
      { d: 'M24 15v14m0-14 6 6m-6-6-6 6', ...Stroke },
      { d: 'M12 31a7 7 0 0 1 .6-13.9A10 10 0 0 1 32 15.4 6.5 6.5 0 0 1 36.4 28', ...Stroke },
      { d: 'M13 38h22', ...Stroke },
    ], 44)

    const Check = () => icon([{ d: 'M12 25.5 20.5 34 36 16', ...Stroke }], 44)

    function Badge(props) {
      return h(
        'span',
        {
          style: {
            padding: '2px 8px',
            borderRadius: 999,
            fontSize: 11.5,
            fontFamily: MONO,
            color: 'var(--dsw-alias-brand-primary)',
            background: 'color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent)',
          },
        },
        props.children,
      )
    }

    function button(kind, text, onClick, disabled) {
      const primary = kind === 'primary'
      const ghost = kind === 'ghost'
      return h(
        'button',
        {
          type: 'button',
          disabled: disabled === true,
          onClick,
          style: {
            padding: primary ? '9px 18px' : '7px 14px',
            borderRadius: 10,
            border: ghost ? '1px solid transparent' : '1px solid var(--dsw-alias-border-l1)',
            background: primary
              ? 'var(--dsw-alias-brand-primary)'
              : ghost
                ? 'transparent'
                : 'var(--dsw-alias-bg-layer-2)',
            color: primary ? '#fff' : 'var(--dsw-alias-label-primary)',
            fontSize: primary ? 14 : 13,
            fontWeight: primary ? 600 : 500,
            cursor: disabled === true ? 'not-allowed' : 'pointer',
            opacity: disabled === true ? 0.5 : 1,
          },
        },
        text,
      )
    }

    function DropTab(props) {
      const install = props.install
      const locale = props.locale
      useLocaleRevision(locale)
      const t = locale.bind(NS)

      const [health, setHealth] = React.useState(null)
      const [phase, setPhase] = React.useState({ kind: 'idle' })
      const [over, setOver] = React.useState(false)
      const [recent, setRecent] = React.useState([])
      const input = React.useRef(null)
      const inFlight = React.useRef(null)

      const loadHealth = React.useCallback(async () => {
        try {
          const response = await fetch('/publisher-drop/health', { headers: { accept: 'application/json' } })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          const payload = await response.json()
          setHealth(payload)
          if (Array.isArray(payload.recent)) setRecent(payload.recent)
        } catch {
          setHealth({ ok: false, unavailable: true })
        }
      }, [])

      React.useEffect(() => { loadHealth() }, [loadHealth])

      /* 卸载时把还在飞的请求掐掉，避免 setPhase 打到已卸载组件上。 */
      React.useEffect(() => () => {
        if (inFlight.current) inFlight.current.abort()
      }, [])

      const post = async (route, body, headers) => {
        if (inFlight.current) {
          /* 被新请求顶掉：不是超时，调用方静默忽略即可。 */
          inFlight.current.superseded = true
          inFlight.current.abort()
        }
        const controller = new AbortController()
        inFlight.current = controller
        /* npm 偶尔会卡在网络上：请求 120 秒还没回就主动收手，别让按钮永远转圈。 */
        const timer = setTimeout(() => controller.abort(), 120000)
        try {
          const response = await fetch(`/publisher-drop/${route}`, {
            method: 'POST',
            headers: { accept: 'application/json', ...(headers || {}) },
            body,
            signal: controller.signal,
          })
          if (response.status === 404 || response.status === 405) throw new Error(t('unavailable'))
          const payload = await response.json().catch(() => null)
          if (!response.ok || !payload) throw new Error(`HTTP ${response.status}`)
          return payload
        } catch (error) {
          if (error && error.name === 'AbortError') {
            if (controller.superseded) throw error
            const timeout = new Error(t('timeout'))
            timeout.name = 'TimeoutError'
            throw timeout
          }
          throw error
        } finally {
          clearTimeout(timer)
        }
      }

      const take = React.useCallback(async (file) => {
        if (!file) return
        if (!/\.(zip|tgz|tar\.gz|tar)$/i.test(file.name)) {
          setPhase({ kind: 'error', message: t('unsupported') })
          return
        }
        if (file.size > 32 * 1024 * 1024) {
          setPhase({ kind: 'error', message: t('tooLarge') })
          return
        }
        setPhase({ kind: 'reading', name: file.name })
        try {
          const payload = await post('prepare', file, {
            'content-type': 'application/octet-stream',
            'x-dsh-filename': encodeURIComponent(file.name),
          })
          if (!payload.ok) throw new Error(failText(payload, t, 'prepare failed'))
          setPhase({ kind: 'preview', data: payload })
        } catch (error) {
          if (error && error.name === 'AbortError') return
          const message = error && error.message ? error.message : String(error)
          setPhase({ kind: 'error', message: message === t('unavailable') ? message : `${t('failed')} ${message}` })
        }
      }, [t])

      const onDrop = (event) => {
        event.preventDefault()
        event.stopPropagation()
        setOver(false)
        const files = event.dataTransfer && event.dataTransfer.files
        if (!files || files.length === 0) return
        if (files.length > 1) setPhase({ kind: 'error', message: t('once') })
        take(files[0])
      }

      const discard = () => {
        const data = phase.kind === 'preview' ? phase.data : null
        if (data && data.token) {
          post('discard', JSON.stringify({ token: data.token }), { 'content-type': 'application/json' }).catch(() => {})
        }
        setPhase({ kind: 'idle' })
      }

      const handToInstaller = (payload) => {
        if (typeof install !== 'function') return
        const spec = `${payload.name}@${payload.version}`
        try {
          install({ spec, title: payload.name, version: payload.version })
          setPhase((current) => (current.kind === 'done' ? { ...current, updated: true } : current))
        } catch (error) {
          setPhase((current) => (current.kind === 'done'
            ? { ...current, updated: false, installError: error && error.message ? error.message : String(error) }
            : current))
        }
      }

      const publish = async (updateLocal, dryRun = false) => {
        const data = phase.data
        setPhase({ kind: dryRun ? 'dryRunning' : 'publishing', data, updateLocal })
        try {
          const payload = await post('publish', JSON.stringify({
            token: data.token,
            version: data.plan.version,
            dryRun: dryRun === true,
          }), { 'content-type': 'application/json' })
          if (!payload.ok) throw new Error(failText(payload, t, 'publish failed'))
          setPhase({ kind: 'done', data: payload, updateLocal, dryRun: payload.dryRun === true, updated: false })
          loadHealth()
          if (dryRun !== true && updateLocal && typeof install === 'function') handToInstaller(payload)
        } catch (error) {
          if (error && error.name === 'AbortError') return
          const message = error && error.message ? error.message : String(error)
          setPhase({ kind: 'error', message, data })
        }
      }

      const busy = phase.kind === 'reading' || phase.kind === 'publishing' || phase.kind === 'dryRunning'

      /*
       * 页面可能比宿主新（刷新了浏览器但没重启 DSH）。宿主没在 health 里声明 dry-run 时
       * 不显示「先预演一遍」——旧宿主会把它当成真发布。
       */
      const canDryRun = Boolean(health && Array.isArray(health.features) && health.features.includes('dry-run'))

      const npmLine = health && health.npm
        ? health.npm.ok
          ? h('span', null, `${t('npmUser')} ${health.npm.user}`)
          : h('span', { style: { color: 'var(--dsw-alias-state-error-primary)' } }, t('npmMissing'))
        : null

      const zoneStyle = {
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: 8,
        padding: '34px 24px',
        borderRadius: 14,
        border: `1px dashed ${over ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-border-l2)'}`,
        background: over
          ? 'color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, var(--dsw-alias-bg-layer-1))'
          : 'var(--dsw-alias-bg-layer-1)',
        textAlign: 'center',
        cursor: 'pointer',
        transition: 'border-color 120ms ease, background 120ms ease',
      }

      const idleBody = h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 } },
        h(CloudArrow),
        h('div', { style: { fontSize: 16, fontWeight: 600 } }, t('heading')),
        h('div', { style: { ...small, maxWidth: 480 } }, t('hint')),
        h('div', { style: { ...small, fontFamily: MONO } }, t('choose')),
        h('div', { style: { ...small, opacity: 0.7 } }, t('once')),
      )

      const busyBody = h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10 } },
        h(CloudArrow),
        h('div', { style: { fontSize: 15, fontWeight: 600 } },
          phase.kind === 'reading'
            ? t('reading')
            : phase.kind === 'dryRunning'
              ? t('dryRunning')
              : t('publishing')),
        h('div', { style: small }, phase.kind === 'reading' ? t('analysing') : (phase.data ? phase.data.name : '')),
      )

      const renderPreview = (data) => {
        const modeLabel = data.plan.mode === 'first'
          ? t('modeFirst')
          : data.plan.mode === 'ahead'
            ? t('modeAhead')
            : t('modeBump')
        const rows = [
          [t('fromVersion'), data.version || '—'],
          [t('latestVersion'), data.latest || '—'],
          [t('targetVersion'), data.plan.version],
        ]
        const blocked = Array.isArray(data.blocking) && data.blocking.length > 0

        return h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
            h('div', { style: { fontSize: 16, fontWeight: 650, fontFamily: MONO, wordBreak: 'break-all' } }, data.name),
            h(Badge, null, modeLabel),
            h('span', { style: small }, t('review')),
          ),
          data.description ? h('div', { style: small }, data.description) : null,
          h(
            'div',
            { style: { display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 10 } },
            ...rows.map(([label, value], index) => h(
              'div',
              {
                key: label,
                style: {
                  padding: '10px 12px',
                  borderRadius: 10,
                  border: '1px solid var(--dsw-alias-border-l1)',
                  background: index === 2 ? 'var(--dsw-alias-bg-layer-2)' : 'var(--dsw-alias-bg-layer-1)',
                },
              },
              h('div', { style: labelStyle }, label),
              h('div', {
                style: {
                  marginTop: 4,
                  fontSize: index === 2 ? 15 : 13.5,
                  fontWeight: index === 2 ? 650 : 500,
                  fontFamily: MONO,
                  color: index === 2 ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-label-primary)',
                },
              }, value),
            )),
          ),
          h(
            'div',
            { style: { display: 'flex', gap: 14, flexWrap: 'wrap', ...small } },
            h('span', null, `${data.files} ${t('files')}`),
            h('span', null, data.hasNodeModules ? t('selfContained') : t('thin')),
          ),
          data.warnings && data.warnings.length
            ? h(
                'div',
                { style: { padding: '10px 12px', borderRadius: 10, background: 'rgba(250, 176, 5, 0.10)' } },
                h('div', { style: { ...labelStyle, marginBottom: 4, color: '#b8860b' } }, t('warnings')),
                ...data.warnings.map((item) => h('div', { key: item, style: { ...small, color: 'var(--dsw-alias-label-primary)' } }, `· ${item}`)),
              )
            : null,
          blocked
            ? h(
                'div',
                { style: { padding: '10px 12px', borderRadius: 10, background: 'rgba(240, 62, 62, 0.10)' } },
                h('div', { style: { ...labelStyle, marginBottom: 4, color: 'var(--dsw-alias-state-error-primary)' } }, t('blocking')),
                ...data.blocking.map((item) => h('div', { key: item, style: { ...small, color: 'var(--dsw-alias-label-primary)' } }, `· ${item}`)),
              )
            : null,
          h(
            'div',
            { style: { display: 'flex', gap: 10, flexWrap: 'wrap' } },
            button('primary', t('publishAndUpdate'), () => publish(true), blocked),
            button('secondary', t('publishOnly'), () => publish(false), blocked),
            canDryRun ? button('ghost', t('dryRun'), () => publish(false, true), blocked) : null,
            button('ghost', t('repick'), discard),
          ),
        )
      }

      const doneBody = phase.kind === 'done' ? h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 14 } },
        h('div', { style: { display: 'flex', justifyContent: 'center' } }, h(Check)),
        h('div', { style: { textAlign: 'center', fontSize: 16, fontWeight: 650 } },
          t(phase.dryRun ? 'dryRunTitle' : 'done')),
        h('div', { style: { ...small, textAlign: 'center' } },
          t(phase.dryRun ? 'dryRunHint' : 'doneHint')),
        h(
          'div',
          {
            style: {
              alignSelf: 'center',
              padding: '8px 14px',
              borderRadius: 10,
              border: '1px solid var(--dsw-alias-border-l1)',
              background: 'var(--dsw-alias-bg-layer-2)',
              fontFamily: MONO,
              fontSize: 14,
            },
          },
          `${phase.data.name}@${phase.data.version}`,
        ),
        !phase.dryRun && phase.data.verified === false
          ? h(
              'div',
              {
                style: {
                  ...small,
                  textAlign: 'center',
                  padding: '8px 12px',
                  borderRadius: 8,
                  background: 'var(--dsw-alias-bg-layer-2)',
                  color: 'var(--dsw-alias-label-secondary)',
                },
              },
              t('unverified'),
            )
          : null,
        h(
          'div',
          { style: { display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap' } },
          !phase.dryRun && phase.data.url
            ? h('a', {
                href: phase.data.url,
                target: '_blank',
                rel: 'noreferrer',
                style: { ...small, color: 'var(--dsw-alias-brand-primary)', alignSelf: 'center' },
              }, t('openNpm'))
            : null,
          phase.dryRun
            ? button('primary', t('publishOnly'), () => publish(phase.updateLocal === true))
            : null,
          phase.dryRun
            ? null
            : phase.updated
              ? h('span', { style: { ...small, alignSelf: 'center' } }, t('updated'))
              : button('secondary', `${t('updateNow')} ${phase.data.version}`, () => handToInstaller(phase.data), typeof install !== 'function'),
          button('primary', t('again'), () => setPhase({ kind: 'idle' })),
        ),
        phase.installError
          ? h('div', { style: { ...small, color: 'var(--dsw-alias-state-error-primary)', textAlign: 'center' } }, phase.installError)
          : null,      ) : null

      const recentList = recent.length
        ? h(
            'div',
            { style: { marginTop: 18 } },
            h('div', { style: { ...labelStyle, marginBottom: 6 } }, t('recent')),
            ...recent.map((item) => h(
              'div',
              {
                key: `${item.name}@${item.version}@${item.at}`,
                style: { display: 'flex', gap: 8, alignItems: 'baseline', padding: '3px 0', fontSize: 12.5, fontFamily: MONO },
              },
              h('span', { style: { color: item.ok ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-state-error-primary)' } }, `${item.name}@${item.version}`),
              h('span', { style: { color: 'var(--dsw-alias-label-secondary)', fontFamily: 'inherit' } },
                item.dryRun ? t('dryRun') : item.ok ? item.tag : (item.message || 'failed')),
            )),
          )
        : null

      return h(
        'div',
        { style: { margin: '8px 0 32px', maxWidth: 720 } },
        health && health.unavailable
          ? h('div', {
              style: { padding: '12px 14px', borderRadius: 10, background: 'rgba(240, 62, 62, 0.10)', fontSize: 13 },
            }, t('unavailable'))
          : h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 14 } },
              phase.kind === 'idle'
                ? h(
                    'div',
                    {
                      onDragOver: (event) => {
                        event.preventDefault()
                        if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
                        setOver(true)
                      },
                      onDragEnter: (event) => {
                        event.preventDefault()
                        setOver(true)
                      },
                      onDragLeave: () => setOver(false),
                      onDrop,
                      onClick: () => {
                        if (!busy && input.current) input.current.click()
                      },
                      style: zoneStyle,
                    },
                    idleBody,
                  )
                : null,
              busy ? h('div', { style: { ...zoneStyle, cursor: 'default' } }, busyBody) : null,
              phase.kind === 'preview'
                ? h('div', { style: { ...zoneStyle, textAlign: 'left', cursor: 'default', padding: '20px 20px' } }, renderPreview(phase.data))
                : null,
              phase.kind === 'done'
                ? h('div', { style: { ...zoneStyle, textAlign: 'center', cursor: 'default', padding: '28px 20px' } }, doneBody)
                : null,
              phase.kind === 'error'
                ? h(
                    'div',
                    {
                      role: 'alert',
                      style: {
                        padding: '12px 14px',
                        borderRadius: 10,
                        background: 'rgba(240, 62, 62, 0.10)',
                        fontSize: 12.5,
                        lineHeight: 1.6,
                        color: 'var(--dsw-alias-label-primary)',
                      },
                    },
                    h('div', { style: { fontWeight: 600, marginBottom: 4, color: 'var(--dsw-alias-state-error-primary)' } }, '×'),
                    phase.message,
                    h(
                      'div',
                      { style: { marginTop: 10, display: 'flex', gap: 8, flexWrap: 'wrap' } },
                      phase.data && phase.data.token
                        ? button('secondary', t('retryPublish'), () => publish(phase.updateLocal === true))
                        : null,
                      button('secondary', t('repick'), () => setPhase({ kind: 'idle' })),
                    ),
                  )
                : null,
              h(
                'div',
                { style: { ...small, display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' } },
                npmLine,
                health && health.packageVersion
                  ? h('span', { style: { fontFamily: MONO } }, `publisher ${health.packageVersion}`)
                  : null,
              ),
              recentList,
              h('input', {
                type: 'file',
                accept: '.zip,.tgz,.tar.gz,.tar,application/zip',
                ref: input,
                style: { display: 'none' },
                onChange: (event) => {
                  const chosen = event.target.files && event.target.files[0]
                  take(chosen)
                  event.target.value = ''
                },
              }),
            ),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, 'en', DICT.en), 'publisher: en dictionary')
        ctx.effect(() => ctx.locale.register(NS, 'zh', DICT.zh), 'publisher: zh dictionary')
        const label = ctx.locale.bind(NS)
        ctx.slots.inject('plugins.tab', () =>
          ctx.slots.register(
            { name: 'plugins.tab', id: 'publisher-drop', order: 45, label: () => label('tab') },
            (props) => h(DropTab, { install: props.install, locale: ctx.locale }),
          ),
        )
      },
    }
  },
})
