/**
 * ink-capture 宿主半生命周期回归（node --test）。
 *
 * 覆盖本次审计修复（C 类）：own-server 在 Cordis 热重载/禁用→启用时会以同一 config
 * 对象再次 start()。stop() 把 holder.service/starting 置 null 后，ensure() 必须重建
 * holder，否则 stop→start 之后服务永久死亡（handler 503 / 工具报「未就绪」）。
 *
 * 直接驱动 own-server@1 描述符的 start/stop（与 foundation 调用路径一致），
 * 用 tool-provider 的 ink_status 作就绪探针；attach 模式不绑端口，全程本地无网络。
 */
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { spec } from "../plugin.mjs"

const own = spec.implements.find((impl) => impl.kind === "own-server@1")
const provider = spec.implements.find((impl) => impl.kind === "tool-provider@1")

function makeApi(home) {
  return {
    config: { port: 0, hostDir: home },
    embedded: true,
    info: { url: "http://127.0.0.1:9/plugins/ink-capture-board/" },
    log: { log() {}, error() {}, warn() {} },
  }
}

test("C 回归：stop→start（同一 config 重挂）后服务必须恢复就绪", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ink-capture-lifecycle-"))
  const { TOOL_IMPL } = provider.provide({})
  const api = makeApi(home)
  try {
    await own.start(api)
    const first = await TOOL_IMPL.ink_status({})
    assert.ok(Array.isArray(first.content), "首次 start 后 ink_status 应就绪")

    await own.stop(api)

    // 重挂：foundation 以同一 config 对象再次 start
    await own.start(api)
    const second = await TOOL_IMPL.ink_status({})
    assert.ok(
      Array.isArray(second.content),
      "回归：stop→start 后 ink_status 必须恢复（旧实现 ensure 复用已置空的 holder 导致永久未就绪）",
    )
  } finally {
    await own.stop(api)
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("C 回归：重复 start 幂等，复用同一服务实例", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ink-capture-idempotent-"))
  const { TOOL_IMPL } = provider.provide({})
  const api = makeApi(home)
  try {
    const a = await own.start(api)
    const b = await own.start(api)
    assert.equal(a, b, "同一 config 重复 start 应复用同一服务实例")
    assert.ok(Array.isArray((await TOOL_IMPL.ink_status({})).content))
  } finally {
    await own.stop(api)
    fs.rmSync(home, { recursive: true, force: true })
  }
})
