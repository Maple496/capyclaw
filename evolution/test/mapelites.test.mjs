// mapelites 单元测试：node:test + node:assert/strict。
// 归档本身是确定性结构，这里不需要随机源。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createArchive } from '../mapelites.mjs';

function gridArchive() {
  return createArchive({
    dims: [
      { min: 0, max: 10, bins: 5 },
      { min: 0, max: 10, bins: 5 },
    ],
  });
}

test('insert：新格写入，同格只有严格更小 score 才替换', () => {
  const archive = gridArchive();
  let r = archive.insert({ genome: 'a', descriptor: [1, 1], score: 5, meta: { gen: 1 } });
  assert.deepEqual(r, { replaced: true, cell: '0,0', score: 5 });
  assert.equal(archive.size(), 1);

  // 同格更大 score：拒绝，返回该格当前最优
  r = archive.insert({ genome: 'b', descriptor: [1.5, 1.5], score: 6 });
  assert.deepEqual(r, { replaced: false, cell: '0,0', score: 5 });
  assert.equal(archive.get('0,0').genome, 'a');

  // 同分也不替换（确定性优先）
  r = archive.insert({ genome: 'c', descriptor: [1, 1], score: 5 });
  assert.equal(r.replaced, false);
  assert.equal(archive.get('0,0').genome, 'a');

  // 更小 score：替换
  r = archive.insert({ genome: 'd', descriptor: [1, 1], score: 3 });
  assert.deepEqual(r, { replaced: true, cell: '0,0', score: 3 });
  assert.equal(archive.get('0,0').genome, 'd');
  assert.equal(archive.size(), 1);
  assert.deepEqual(archive.get('0,0').meta, undefined);
});

test('insert：越界描述符夹紧到边界格而不是抛异常', () => {
  const archive = gridArchive();
  archive.insert({ genome: 'lo', descriptor: [-100, -100], score: 1 });
  archive.insert({ genome: 'hi', descriptor: [100, 100], score: 1 });
  archive.insert({ genome: 'edge', descriptor: [10, 0], score: 1 });
  // 一维超上界、另一维超下界：分别夹到各自边界格，得到 0,4
  archive.insert({ genome: 'mix', descriptor: [-100, 100], score: 1 });
  // NaN / undefined 也安全落到第 0 格；同分不替换，先到的 'lo' 留在 0,0
  const nanResult = archive.insert({ genome: 'nan', descriptor: [NaN, undefined], score: 1 });
  assert.deepEqual(nanResult, { replaced: false, cell: '0,0', score: 1 });

  assert.equal(archive.get('0,0').genome, 'lo');
  assert.deepEqual(archive.get('0,0').bin, [0, 0]);
  assert.deepEqual(archive.get('0,4').bin, [0, 4]);
  assert.deepEqual(archive.get('0,4').descriptor, [-100, 100]);
  assert.deepEqual(archive.get('4,0').bin, [4, 0]);
  assert.equal(archive.get('4,4').genome, 'hi');
  assert.equal(archive.size(), 4);
});

test('insert：bins 允许 1，所有描述符归到同一格', () => {
  const archive = createArchive({ dims: [{ min: 0, max: 1, bins: 1 }] });
  let r = archive.insert({ genome: 'x', descriptor: [0.2], score: 2 });
  assert.deepEqual(r, { replaced: true, cell: '0', score: 2 });
  r = archive.insert({ genome: 'y', descriptor: [0.9], score: 1 });
  assert.equal(r.replaced, true);
  assert.equal(archive.size(), 1);
  assert.equal(archive.get('0').genome, 'y');
  assert.equal(archive.coverage(), 1);
});

test('coverage：已填充格数 / 总格数', () => {
  const archive = gridArchive();
  assert.equal(archive.coverage(), 0);
  for (const [x, y] of [[1, 1], [3, 3], [5, 5], [9, 9]]) {
    archive.insert({ genome: 'g', descriptor: [x, y], score: 1 });
  }
  assert.equal(archive.size(), 4);
  assert.equal(archive.coverage(), 4 / 25);
  // 同一格重复插入不会改变覆盖
  archive.insert({ genome: 'g2', descriptor: [1, 1], score: 0 });
  assert.equal(archive.size(), 4);
  assert.equal(archive.coverage(), 4 / 25);
});

test('best：按 score 升序取前 n 条', () => {
  const archive = createArchive({ dims: [{ min: 0, max: 4, bins: 4 }] });
  const scores = [9, 3, 7, 1];
  scores.forEach((score, i) => {
    archive.insert({ genome: i, descriptor: [i], score });
  });
  assert.deepEqual(archive.best().map((e) => e.score), [1]);
  assert.deepEqual(archive.best(2).map((e) => e.score), [1, 3]);
  assert.deepEqual(archive.best(10).map((e) => e.score), [1, 3, 7, 9]);
  assert.deepEqual(archive.best(0), []);
  assert.equal(archive.entries().length, 4);
  assert.equal(archive.get('99'), null);
});

test('toJSON：快照能被 JSON.stringify → parse 往返', () => {
  const archive = gridArchive();
  archive.insert({ genome: { w: 1 }, descriptor: [1, 1], score: 4, meta: { tag: 'x' } });
  archive.insert({ genome: [2], descriptor: [9, 9], score: 2 });

  const snap = JSON.parse(JSON.stringify(archive.toJSON()));
  assert.equal(snap.version, 1);
  assert.deepEqual(snap.dims, [
    { min: 0, max: 10, bins: 5 },
    { min: 0, max: 10, bins: 5 },
  ]);
  assert.equal(snap.totalCells, 25);
  assert.equal(snap.filled, 2);
  assert.equal(snap.entries.length, 2);

  const first = snap.entries.find((e) => e.cell === '0,0');
  assert.deepEqual(first.genome, { w: 1 });
  assert.deepEqual(first.bin, [0, 0]);
  assert.deepEqual(first.descriptor, [1, 1]);
  assert.equal(first.score, 4);
  assert.deepEqual(first.meta, { tag: 'x' });
});

test('空维度 / 缺省 dims：整个空间只有一格', () => {
  const emptyDims = createArchive({ dims: [] });
  assert.equal(emptyDims.size(), 0);
  assert.equal(emptyDims.coverage(), 0);
  const r = emptyDims.insert({ genome: 'g', descriptor: [], score: 1 });
  assert.deepEqual(r, { replaced: true, cell: '', score: 1 });
  assert.equal(emptyDims.coverage(), 1);

  const noDims = createArchive();
  noDims.insert({ genome: 'h', score: 2 });
  assert.equal(noDims.size(), 1);
  assert.equal(noDims.get('').score, 2);
  assert.equal(noDims.best().length, 1);
});

test('初始状态与空归档查询安全', () => {
  const archive = gridArchive();
  assert.equal(archive.size(), 0);
  assert.equal(archive.get('0,0'), null);
  assert.deepEqual(archive.entries(), []);
  assert.deepEqual(archive.best(), []);
  assert.deepEqual(archive.best(3), []);
});