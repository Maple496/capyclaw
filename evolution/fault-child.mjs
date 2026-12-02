/**
 * 崩溃一致性实验的子进程：连续 put 对象，供父进程在随机时刻 SIGKILL。
 *
 * 只做一件事：往给定目录里不断写固定大小的确定性对象，每写完一个就往 stdout
 * 打一行 `PUT <id>`（父进程据此知道「写到第几个被杀」）。
 * 进程被杀时不会执行任何清理逻辑，磁盘上的状态就是真实崩溃现场。
 *
 * 注意 API 形状：createFileAssetStore().put() 是 async，**解析结果是对象**
 * （{ id, key, url, size, contentType }），不是 id 字符串；get() 返回
 * { data, contentType } | null。写成同步调用会拿到 Promise —— 这正是本脚本
 * 第一版把目录扫成空、把 `[object Promise]` 当 id 的原因。
 */

import { createFileAssetStore } from '@capyclaw/asset-service/src'

const dir = process.env.FAULT_DIR
const objects = Number(process.env.FAULT_OBJECTS || 400)
const sizeKB = Number(process.env.FAULT_SIZE_KB || 2048)

if (!dir) {
  console.error('[fault-child] 缺少 FAULT_DIR')
  process.exit(2)
}

const store = createFileAssetStore({ dir })
const size = sizeKB * 1024

/* 对象内容必须彼此不同，否则内容寻址会去重成一个文件，测不到写入过程 */
for (let i = 0; i < objects; i += 1) {
  const buf = Buffer.alloc(size, i & 0xff)
  /* 在尾部写入序号，保证每个对象哈希唯一 */
  buf.writeUInt32LE(i, 0)
  buf.writeUInt32LE(i ^ 0x5a5a5a5a, size - 4)
  const asset = await store.put(buf, 'application/octet-stream')
  /* 先 await 再打印：打印即代表「该对象的 put 已返回」，父进程据此统计进度 */
  process.stdout.write(`PUT ${asset.id}\n`)
}
process.stdout.write('DONE\n')