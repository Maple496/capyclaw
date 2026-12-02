/**
 * 编辑器「在场租约」心跳节奏常量单一真源（P2-13b）。
 *
 * 背景：心跳节奏曾在两处手工对齐而漂移——plugin-kit 的 heartbeat-worker.js 写死
 * 4000ms（还留着「避免 5 秒判过期」的过期注释），document-workbench 客户端却是
 * 3000ms。两者必须同拍，否则编辑器判活与文档 owner 判活快慢不一。这里把节奏收敛
 * 成一个常量，客户端直接 import；worker 是原样拷贝的经典 Web Worker（运行时不能
 * import npm 模块），其 setInterval 字面量由 test/heartbeat-constants.test.mjs 钉死
 * 等于本常量，防止再次漂移。统一取架构审查建议的 3s。
 *
 * 两层租约语义不同，都要保留（本常量只统一「心跳节奏」，不合并两层租约）：
 *   1. 在场租约（presence）——@capyclaw/plugin-kit/editor/lease.mjs 的 createEditorLease，
 *      由 editor-host 的 /claim 消费，「显示即连接」：新窗口强制抢占、旧窗口静默待命；
 *      TTL 10s、无 epoch，靠客户端每 HEARTBEAT_INTERVAL_MS 心跳续租。
 *   2. 所有权租约（owner）——@capyclaw/document-workbench/session 的 claimOwner/OWNER_TTL，
 *      deck/文档级所有权，带 epoch fencing（换人 +1、旧 owner 回执被丢弃）。PPT 的
 *      layers/l3-suites/ppt/src/server/store/lease.mjs 只是它的兼容再导出。此为套件领域件，
 *      不在本次改造范围，仅在此说清两层，避免误把在场租约当成所有权租约。
 * 两条租约线共用「心跳 3s、TTL 10s」的并发协议；TTL 的运行时真源仍是 lease.mjs 的
 * DEFAULT_TTL 与 document-workbench 的 OWNER_TTL（均已为 10s，未漂移，不在本次改动范围）。
 *
 * 本文件零依赖、browser-safe（无 node:*），可被编辑器客户端 bundle 直接 import。
 */

/** 心跳间隔（毫秒）：在场租约与文档 owner 租约共用的续租节奏，单一真源。 */
export const HEARTBEAT_INTERVAL_MS = 3000
