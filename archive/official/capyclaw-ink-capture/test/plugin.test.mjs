import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { inject, name, spec } from "../plugin.mjs"
import { startInkService } from "../lib/server.mjs"

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test("宿主半：foundation ABI 形状（own-server@1 + tool-provider@1）", () => {
  assert.equal(name, "ink-capture")
  assert.ok(inject.includes("os"), "createPlugin 必须 inject os")
  assert.equal(spec.kind, "plugin")
  assert.ok(
    spec.requires.some((entry) => entry.name === "os.net"),
    "必须声明 os.net 能力（own-server 由 service-host 托管）",
  )
  assert.ok(
    spec.requires.some((entry) => entry.name === "os.tools"),
    "必须声明 os.tools 能力（工具直接注册进 DSH 工具表，不靠固定端口的 MCP row）",
  )
  const own = spec.implements.find((impl) => impl.kind === "own-server@1")
  assert.ok(own, "必须有 own-server@1 描述符")
  assert.equal(own.id, "ink-capture-board")
  assert.equal(typeof own.handler, "function")
  /* 宿主有网页端口时挂在这个前缀下，不新起端口。 */
  assert.equal(own.mount, "/plugins/ink-capture-board")
  /* 端口只在退回独立 origin 时才用到：config.port 优先，非法值回落默认端口。 */
  assert.equal(own.port({ config: { port: 39317 } }), 39317)
  assert.equal(own.port({ config: {} }), 39317)
})

test("工具面：tool-provider@1 给出三个 ink_ 工具，且不叠命名空间", () => {
  const provider = spec.implements.find((impl) => impl.kind === "tool-provider@1")
  assert.ok(provider, "必须有 tool-provider@1 描述符")
  /* 工具名已经自带 ink_ 前缀，再加命名空间会变成 ink-capture_ink_screenshot。 */
  assert.equal(provider.prefixNamespace, false)
  assert.equal(provider.namespace, "ink-capture")
  const registry = provider.provide({ spec, config: {}, log: console })
  assert.deepEqual(
    registry.TOOLS.map((tool) => tool.name),
    ["ink_screenshot", "ink_transcribe", "ink_status"],
  )
  for (const name of ["ink_screenshot", "ink_transcribe", "ink_status"]) {
    assert.equal(typeof registry.TOOL_IMPL[name], "function", `${name} 必须实现`)
  }
})

test("独立模式：起端口、healthz 可用、close 后不可连", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ink-capture-plugin-"))
  const service = await startInkService({ port: 0, home, quiet: true })
  try {
    assert.ok(service.port > 0)
    const health = await (await fetch(service.url + "healthz")).json()
    assert.equal(health.service, "ink-capture")
    assert.equal(health.ok, true)
  } finally {
    await service.close()
  }
  await sleep(250)
  await assert.rejects(fetch(service.url + "healthz"), /fetch failed|ECONNREFUSED/)
  fs.rmSync(home, { recursive: true, force: true })
})
