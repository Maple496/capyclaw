/**
 * 资产引用契约的单一真源（公共 ABI 常量）。
 *
 * 互操作标准里资产有两副面孔，前缀在这里定义一次，内核门面与资产服务都引用它，
 * 避免「路由实现」与「URL 门面」各写一份 '/assets/' 而漂移：
 *   - 字节仓 HTTP 路由前缀  ASSET_URL_PREFIX = '/assets/'   （asset-service 挂 GET/HEAD）
 *   - 结构化正文里的引用前缀 ASSET_REF_PREFIX = '@asset/'    （work-store 信封/正文只存引用）
 *
 * 这是契约常量，不是宿主服务名——放 ABI 层，应用与驱动都可 import。
 */

/** 资产字节仓的 HTTP 路由前缀（asset-service 实现，内核 os.assets.url 复用）。 */
export const ASSET_URL_PREFIX = '/assets/'

/** 结构化正文/产物信封里的内容寻址引用前缀（@asset/<sha256>）。 */
export const ASSET_REF_PREFIX = '@asset/'

/** 由资产 id 生成可加载 URL：/assets/<id>（id 做 URI 编码）。 */
export function assetUrl(id) {
  return `${ASSET_URL_PREFIX}${encodeURIComponent(String(id))}`
}

/** 由资产 id 生成规范引用：@asset/<id>。 */
export function assetRef(id) {
  return `${ASSET_REF_PREFIX}${String(id)}`
}
