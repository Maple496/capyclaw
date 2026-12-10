import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('DSH bundle metadata points at a package-root apply plugin entry', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  assert.equal(pkg.dsh.platform, 'both')
  assert.equal(pkg.main, './index.js')
  assert.equal(pkg.exports['.'], './index.js')
  assert.equal(fs.existsSync(path.join(root, pkg.main)), true)
})

test('starter manifest contains no host-specific paths and only exact registry pins', async () => {
  const { MANIFEST } = await import('../manifest.js')
  assert.equal(JSON.stringify(MANIFEST).includes('C:\\Users\\'), false)
  for (const item of MANIFEST.packages) {
    assert.match(item.spec, new RegExp(`^${item.name.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&')}@\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?$`))
    assert.equal(item.required, false)
  }
})

test('starter manifest is exactly the user-authoritative bundle scope', async () => {
  const { MANIFEST } = await import('../manifest.js')
  const byName = Object.fromEntries(MANIFEST.packages.map((p) => [p.name, p]))
  // The authoritative installable bundles (user-defined groups). Suite members are carried
  // inside their suite; core is the single declaration point for the infra providers.
  const expected = [
    'billion-context', '@capyclaw/core',
    '@capyclaw/browser-suite', '@capyclaw/ppt-suite', '@capyclaw/canvas-suite', '@capyclaw/rsp-suite',
    '@capyclaw/session-keeper', '@capyclaw/session-tabs', '@capyclaw/window-kit', '@capyclaw/portal-hud',
    '@capyclaw/wall-suite', '@capyclaw/caption-map', '@capyclaw/skin-clean', '@capyclaw/framework',
    // 2026-12-09: @capyclaw/capyclaw-suite was retired — its two workbenches (the top-bar tab host
    // and the file center) now ship inside @capyclaw/framework, so no app-suite row remains for them.
    // App suites registered on 2026-12-09. They were installed in real profiles (and one of them
    // published) but missing here, which made the ownership sweep report them as leftovers to
    // delete. They stay optional because they cannot all be auto-installed yet: mail-suite's
    // member @capyclaw/mail-workbench is not published, unkernel/demo are private.
    '@capyclaw/mail-suite', '@capyclaw/unkernel-suite', '@capyclaw/demo-suite',
  ]
  for (const name of expected) assert.ok(byName[name], `manifest must include ${name}`)
  assert.equal(MANIFEST.packages.length, expected.length, 'manifest must contain exactly the authoritative scope')
  // Library packages / suite members shipped inside a parent bundle are NOT standalone install
  // targets (installBundle refuses non-bundles); they arrive nested inside their parent. The
  // top-bar tab host and the file center belong to this list even though they now ship inside
  // @capyclaw/framework: they are members, not apps, so they cannot be installed on their own.
  for (const name of [
    '@capyclaw/browser-workbench', '@capyclaw/canvas-workbench', '@capyclaw/ppt-workbench',
    '@capyclaw/wall-workbench', '@capyclaw/capyclaw-workbench', '@capyclaw/capyclaw-file-center',
    '@capyclaw/rsp-workbench', '@capyclaw/document-workbench', '@capyclaw/portal', '@capyclaw/skills-service',
    '@capyclaw/suite-kit', '@capyclaw/plugin-kit', '@capyclaw/plugin-validator', '@capyclaw/ppt-editor',
  ]) assert.equal(byName[name], undefined, `non-bundle library ${name} must not be a direct install target`)
  // Standalone skill bundles are carried inside their parent suite (redundant + conflict-prone).
  for (const name of [
    '@capyclaw/browser-skill-api', '@capyclaw/browser-skill-browser', '@capyclaw/browser-skill-ops',
    '@capyclaw/canvas-skill-api', '@capyclaw/canvas-skill-authoring', '@capyclaw/canvas-skill-canvas',
    '@capyclaw/canvas-skill-editing', '@capyclaw/ppt-skill-api', '@capyclaw/ppt-skill-proposal',
    '@capyclaw/rsp-skill-remote-screen',
  ]) assert.equal(byName[name], undefined, `suite-carried skill bundle ${name} must not be a direct install target`)
  // The infra providers run because core declares them; pinning them individually would create
  // duplicate cordis rows, so they are NOT separate install targets.
  for (const name of [
    '@capyclaw/foundation', '@capyclaw/tool-host', '@capyclaw/service-host', '@capyclaw/service-broker',
    '@capyclaw/editor-host', '@capyclaw/asset-service', '@capyclaw/gateway',
  ]) assert.equal(byName[name], undefined, `core-declared provider ${name} must not be pinned individually`)
  // Plugins outside the authoritative scope are excluded — they are never checked/enabled/activated.
  for (const name of [
    '@capyclaw/ddr0-account', '@capyclaw/ddr0-client', '@capyclaw/chat-dock', '@capyclaw/my-works',
    '@capyclaw/plugin-drop', '@capyclaw/skin-aurora', '@capyclaw/launchpad', '@capyclaw/launch-engine',
    '@capyclaw/plugin-sync', '@capyclaw/port-sidebar', '@capyclaw/windows-control', '@capyclaw/caption-map-macos',
    '@capyclaw/llm-tempkey', '@capyclaw/offline-ddr0', '@capyclaw/scrapling',
    'dsh-mobile-plugin', 'dsh-univer-office', 'dshmarket',
  ]) assert.equal(byName[name], undefined, `out-of-scope plugin ${name} must be trimmed from the manifest`)
  // Author-only tooling is opt-in: the npm publisher is installed by plugin developers on
  // demand, never pushed onto every user's profile (it would also drag plugin-validator in).
  assert.equal(byName['@capyclaw/publisher'], undefined, 'author-only publisher must not be a starter install target')
  // `optional: true` is the real "do not download this for a new user" switch (required:false
  // is display-only). Four qualify: the standalone empty-state wall (portal-hud already ships a
  // complete built-in one), the CapyClaw brand skin, and the three app suites that cannot be
  // installed from a clean registry yet (mail-suite's member @capyclaw/mail-workbench is not
  // published; unkernel/demo are private). All stay managed once present.
  //
  // 2026-12-10 (user-authorized): @capyclaw/framework is NO LONGER optional. It is the only
  // carrier of capyclaw-workbench (the top-bar tab host) and capyclaw-file-center, and neither
  // can be installed on its own — so an optional framework meant a freshly installed profile had
  // no tab host at all and the top bar sat on "⚠ 宿主标签服务未就绪，请重启宿主". The manifest now
  // installs the framework by default; its member rows stay listed so they keep being managed on
  // older profiles, and the planner uses the generated member snapshot to avoid installing a
  // second top-level copy.
  const optional = MANIFEST.packages.filter((p) => p.optional === true).map((p) => p.name).sort()
  assert.deepEqual(optional, [
    '@capyclaw/demo-suite', '@capyclaw/mail-suite',
    '@capyclaw/skin-clean', '@capyclaw/unkernel-suite', '@capyclaw/wall-suite',
  ])
  // Exactly one provider declares "my members are already inside me". A second provider would
  // make the plan ambiguous (two owners for the same member), so it is a contract, not a habit.
  const providers = MANIFEST.packages.filter((p) => p.provider === true).map((p) => p.name)
  assert.deepEqual(providers, ['@capyclaw/framework'])
  for (const item of MANIFEST.packages) {
    if (item.provider) assert.equal(item.optional, undefined, 'the provider carries the tab host, so a fresh profile must install it')
    else assert.equal(item.provider, undefined, `${item.name} must not claim to provide other listed packages`)
  }
  for (const item of MANIFEST.packages) if (item.optional) assert.equal(item.required, false, `${item.name} is optional, so it cannot also be required`)
  // The installer never lists itself (avoids replacing the running plugin mid-apply).
  assert.equal(byName['capyclaw'], undefined)
  // Every kept pin is cross-platform.
  for (const item of MANIFEST.packages) {
    assert.deepEqual(item.platforms, ['windows', 'macos', 'linux'], `${item.name} should be cross-platform`)
  }
  // No duplicate names.
  assert.equal(new Set(MANIFEST.packages.map((p) => p.name)).size, MANIFEST.packages.length)
})
