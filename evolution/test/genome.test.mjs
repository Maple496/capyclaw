/**
 * 基因组契约测试。
 *
 * 这些不变量是「搜索结论可信」的前提：
 *   - 基因键不重名、每组都在（三个包扁平合并的前提）；
 *   - 不安全等位基因（trust / direct）永远不进安全集合，否则搜索会拿「放弃完整性」当优化；
 *   - 归一化必须把任意输入夹回合法空间（进化算子会胡乱交叉/变异）；
 *   - 变异必须真的改变基因型，否则搜索会原地打转而不自知。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createRng } from '../rng.mjs'
import {
  GENES, GENE_KEYS, GENE_BY_KEY, DEFAULT_GENOME, GENE_COUNT, describeSpace,
} from '../spec.mjs'
import {
  allelesOf, snapAllele, normalizeGenome, defaultsGenome, randomGenome,
  mutateGenome, crossoverGenomes, genomeSignature, genomeDiff, genomeEnv,
  flatGenome, genomeLabel,
} from '../genome.mjs'

test('基因空间：键不重名、两组俱在、各自数量与来源包一致', () => {
  /* 不再硬编码总数：每加一个包的调优空间就会变。
   * 钉住的是「结构与来源」，而不是一个会腐烂的数字。 */
  assert.equal(GENES.length, GENE_COUNT)
  assert.equal(new Set(GENE_KEYS).size, GENE_COUNT)
  const groups = new Set(GENES.map((g) => g.group))
  assert.deepEqual([...groups].sort(), ['asset', 'host'])
  /* 两个包各贡献 8 + 6（asset-service / service-host）；work-store 的 6 个存储基因
   * 随该包在 2026-12-01 删除一并移除。 */
  assert.equal(GENES.filter((g) => g.group === 'asset').length, 8)
  assert.equal(GENES.filter((g) => g.group === 'host').length, 6)
  assert.equal(GENE_COUNT, 14)
})

test('基因空间：每个基因的默认值都在自己的合法集合内', () => {
  for (const g of GENES) {
    const value = DEFAULT_GENOME[g.key]
    assert.notEqual(value, undefined, `${g.key} 缺默认值`)
    const options = g.choices || []
    assert.ok(options.includes(value), `${g.key}=${value} 不在合法集合 ${JSON.stringify(options)}`)
  }
})

test('不安全等位基因永远不进安全集合', () => {
  const unsafe = GENES.filter((g) => g.unsafeChoices && g.unsafeChoices.length > 0)
  assert.ok(unsafe.length >= 2, '至少要有 verify=trust 与 writeMode=direct 两类不安全等位基因')
  for (const g of unsafe) {
    for (const bad of g.unsafeChoices) {
      assert.ok(!g.safeChoices.includes(bad), `${g.key}=${bad} 不应在安全集合里`)
    }
    /* 安全集合必须非空，否则搜索里这个基因没有可探索维度 */
    assert.ok(g.safeChoices.length > 0, `${g.key} 的安全集合为空`)
  }
  const verify = GENE_BY_KEY.verify
  assert.deepEqual(verify.unsafeChoices, ['trust'])
  const writeMode = GENE_BY_KEY.writeMode
  assert.deepEqual(writeMode.unsafeChoices, ['direct'])
})

test('describeSpace 返回每个基因的对象描述，不是字符串', () => {
  const space = describeSpace()
  assert.ok(Array.isArray(space))
  assert.equal(space.length, GENE_COUNT)
  for (const item of space) {
    assert.equal(typeof item, 'object')
    assert.equal(typeof item.key, 'string')
  }
})

test('normalizeGenome：空输入 = 默认值；非法值回落；连续型夹到档位', () => {
  assert.deepEqual(normalizeGenome({}), defaultsGenome())
  assert.deepEqual(normalizeGenome({}), DEFAULT_GENOME)
  assert.equal(normalizeGenome({ verify: '这不是合法值' }).verify, DEFAULT_GENOME.verify)
  /* 连续型基因是档位阶梯，任意整数必须吸附到某个合法档位 */
  const snapped = normalizeGenome({ verifiedCacheMax: 123456789 }).verifiedCacheMax
  assert.ok(GENE_BY_KEY.verifiedCacheMax.choices.includes(snapped))
  assert.ok(snapped <= 65536)
  /* 档位吸附取最近的，不是无脑夹到上限 */
  assert.equal(normalizeGenome({ verifiedCacheMax: 5000 }).verifiedCacheMax, 4096)
})

test('allelesOf 默认只给安全等位基因', () => {
  for (const key of GENE_KEYS) {
    const safe = allelesOf(key)
    assert.ok(safe.length > 0)
    assert.deepEqual(safe, GENE_BY_KEY[key].safeChoices)
    const withUnsafe = allelesOf(key, { allowUnsafe: true })
    assert.ok(withUnsafe.length >= safe.length)
  }
})

test('随机基因组：每个基因都在安全集合内', () => {
  const rng = createRng(12345)
  for (let i = 0; i < 200; i += 1) {
    const g = randomGenome(rng)
    for (const key of GENE_KEYS) {
      assert.ok(allelesOf(key).includes(g[key]), `${key}=${g[key]} 不合法`)
    }
    assert.equal(Object.keys(g).length, GENE_COUNT)
  }
})

test('变异必须真的改变基因型（否则搜索原地打转）', () => {
  const rng = createRng(999)
  let changed = 0
  for (let i = 0; i < 100; i += 1) {
    const base = randomGenome(rng)
    const next = mutateGenome(base, rng)
    if (genomeSignature(next) !== genomeSignature(base)) changed += 1
  }
  assert.equal(changed, 100)
})

test('交叉：每个基因都来自两个父本之一', () => {
  const rng = createRng(4242)
  for (let i = 0; i < 50; i += 1) {
    const a = randomGenome(rng)
    const b = randomGenome(rng)
    const child = crossoverGenomes(a, b, rng)
    for (const key of GENE_KEYS) {
      assert.ok(child[key] === a[key] || child[key] === b[key], `${key} 不是来自父本`)
    }
  }
})

test('genomeSignature：同值同签，异值异签；1 与 "1" 不混淆', () => {
  const a = normalizeGenome({ staticCacheMaxEntries: 64 })
  const b = normalizeGenome({ staticCacheMaxEntries: 64 })
  assert.equal(genomeSignature(a), genomeSignature(b))
  const c = normalizeGenome({ staticCacheMaxEntries: 8 })
  assert.notEqual(genomeSignature(a), genomeSignature(c))
  /* 类型前缀：即使值字符串化相同，类型不同也不能同签 */
  assert.notEqual(genomeSignature({ deliveryBufferMaxBytes: 1 }), genomeSignature({ deliveryBufferMaxBytes: '1' }))
})

test('genomeDiff 只列与默认值不同的基因', () => {
  assert.deepEqual(genomeDiff(DEFAULT_GENOME), {})
  /* 不要硬编码「某个基因取某个值」，因为默认值本身是进化实验的产物、会随结论改动：
   * staticCacheMode 的默认值就从 validate 被改成了 ttl，硬编码 ttl 会让这条测试在实验
   * 成功之后反而失败。改为动态挑一个「存在其它安全等位基因」的基因来制造差异。 */
  const probe = GENE_KEYS.find((key) => allelesOf(key).some((v) => v !== DEFAULT_GENOME[key]))
  assert.ok(probe, '至少应存在一个可变的基因')
  const alt = allelesOf(probe).find((v) => v !== DEFAULT_GENOME[probe])
  const d = genomeDiff(normalizeGenome({ [probe]: alt }))
  assert.deepEqual(Object.keys(d), [probe])
  /* genomeDiff 的值是 { from, to }：断言 to 才是新值、from 是旧默认值。 */
  assert.equal(String(d[probe].to), String(alt))
  assert.equal(String(d[probe].from), String(DEFAULT_GENOME[probe]))
})

test('genomeEnv 按包分组，两个包各自一个键', () => {
  const env = genomeEnv(normalizeGenome({ staticCacheMode: 'ttl', verify: 'hash-always' }))
  assert.ok(env.DSH_ASSET_STRATEGY_JSON)
  assert.ok(env.DSH_TUNING_JSON)
  const asset = JSON.parse(env.DSH_ASSET_STRATEGY_JSON)
  const host = JSON.parse(env.DSH_TUNING_JSON)
  assert.equal(asset['dsh-asset-service'].verify, 'hash-always')
  assert.equal(host['dsh-service-host'].staticCacheMode, 'ttl')
  /* 交叉污染检查：资产侧不能出现宿主基因，反之亦然 */
  assert.equal(asset['dsh-asset-service'].staticCacheMode, undefined)
  assert.equal(host['dsh-service-host'].verify, undefined)
})

test('flatGenome / genomeLabel 覆盖全部基因且不留内部结构', () => {
  const flat = flatGenome(normalizeGenome({ verify: 'hash-always' }))
  assert.equal(Object.keys(flat).length, GENE_COUNT)
  assert.equal(typeof flat.verify, 'string')
  assert.ok(genomeLabel(normalizeGenome({ verify: 'hash-always' })).includes('hash-always'))
  assert.equal(genomeLabel(DEFAULT_GENOME), 'default')
})