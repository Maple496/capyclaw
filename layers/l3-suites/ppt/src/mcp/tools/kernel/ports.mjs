/**
 * 内核端口：能力模块唯一允许接触的 I/O 面。
 * 每个端口对应一类职责，能力按 requires 声明，registry 负责注入。
 */
import {
  baseUrl, editorUrl, get, getDeckOnly, getImportResult, getManuscript, getShot, getStatus, post,
  postManuscript, push, putAsset, requireEditor, summarize, uploadImport,
} from '../../bridge-client.mjs'

export function createKernelPorts({ exec = null } = {}) {
  /* 进程执行端口（宿主 os.exec）：LibreOffice 渲染与 TLS 兜底下载唯一出口。
     缺端口时 spawn 为 null，能力模块据此给出可行动错误而不是裸 spawn。 */
  const spawn = exec && typeof exec.spawn === 'function' ? exec.spawn : null
  return {

    deck: {
      read: getDeckOnly,
      write: push,
      summarize,
    },
    status: {
      get: getStatus,
      /* 取的时候现算：端口/挂载前缀在 relay listen 之后才知道。 */
      get baseUrl() { return baseUrl() },
      /* 编辑器公开地址（含基建给的挂载前缀），capabilities 报给用户的就是它。 */
      get editorUrl() { return editorUrl() },
    },
    editor: {
      require: requireEditor,
      getShot,
      /* 截图请求带渲染选项（indices/width）：单页大图与整份拼图走同一条协议，
         选项随请求一起送达编辑器，不需要「先设视图再截图」的两步握手。 */
      requestShot: (opts) => post('/shot-request', opts || {}),
    },
    assets: {
      put: putAsset,
    },
    task: {
      status: () => get('/task/status'),
      list: () => get('/task/checkpoints'),
      checkpoint: (name, meta) => post('/task/checkpoint', { name, meta: meta || {} }),
      read: (name) => get('/task/checkpoint?name=' + encodeURIComponent(name)),
    },
    importer: {
      upload: uploadImport,
      result: getImportResult,
    },
    /* 稿件端口：唯一真源的读/写。deck 是它的编译产物，不是并列的一份数据。 */
    ms: {
      read: getManuscript,
      write: postManuscript,
    },
    /* 一次性子进程：LibreOffice 离线渲染、TLS 失败时的系统 curl 兜底。 */
    process: {
      spawn,
      get available() { return typeof spawn === 'function' },
    },
  }
}

export const KERNEL_PORT_NAMES = Object.freeze(['deck', 'status', 'editor', 'assets', 'task', 'importer', 'ms', 'process', 'contract'])
