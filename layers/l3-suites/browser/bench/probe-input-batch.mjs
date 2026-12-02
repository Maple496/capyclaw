// 探针：无头 Chromium 里指针事件到底能不能「批量下发」而不等每一帧。
// 目标：给 clickTarget 的实现找到每步最省的派发方式（顺序 vs 并发 vs CDP 直发）。
// 跑法：node bench/probe-input-batch.mjs
import http from 'node:http';
import { chromium } from 'playwright';

const PAGE = `<!doctype html><meta charset="utf-8"><title>probe</title>
<style>body{margin:0;font:16px/1.6 system-ui}button{position:absolute;left:120px;top:120px;width:160px;height:48px}</style>
<button id="btn">target</button>
<script>
  window.__hits = 0;
  document.getElementById('btn').addEventListener('click', () => { window.__hits += 1; });
</script>`;

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(PAGE);
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const base = `http://127.0.0.1:${server.address().port}/`;

const stats = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return { n: s.length, p50: +s[Math.floor(s.length * 0.5)].toFixed(2), min: +s[0].toFixed(2), max: +s[s.length - 1].toFixed(2) };
};

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
await page.goto(base);

const cdp = await page.context().newCDPSession(page);
const pts = [];
for (let i = 0; i < 4; i += 1) {
  pts.push({ x: 140 + i * 24, y: 140 + i * 8 });
}

const seqMoves = [];
const parMoves = [];
const cdpSeq = [];
const cdpPar = [];
const clickMachine = [];
const clickForce = [];
const hitTest = [];
const rounds = 12;

for (let r = 0; r < rounds; r += 1) {
  let t = performance.now();
  for (const p of pts) await page.mouse.move(p.x, p.y);
  seqMoves.push(performance.now() - t);

  await page.waitForTimeout(40);
  t = performance.now();
  await Promise.all(pts.map((p) => page.mouse.move(p.x, p.y).catch(() => {})));
  parMoves.push(performance.now() - t);

  await page.waitForTimeout(40);
  t = performance.now();
  for (const p of pts) await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, button: 'none' });
  cdpSeq.push(performance.now() - t);

  await page.waitForTimeout(40);
  t = performance.now();
  await Promise.all(pts.map((p) => cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, button: 'none' })));
  cdpPar.push(performance.now() - t);

  await page.waitForTimeout(40);
  t = performance.now();
  await page.locator('#btn').click({ timeout: 8000 });
  clickMachine.push(performance.now() - t);

  await page.waitForTimeout(40);
  t = performance.now();
  await page.locator('#btn').click({ timeout: 8000, force: true });
  clickForce.push(performance.now() - t);

  await page.waitForTimeout(40);
  t = performance.now();
  await page.locator('#btn').evaluate((el, pt) => {
    const hit = document.elementFromPoint(pt.x, pt.y);
    return el === hit || el.contains(hit) || (hit && hit.contains(el));
  }, { x: 200, y: 144 });
  hitTest.push(performance.now() - t);
}

const hits = await page.evaluate(() => window.__hits);

console.log('== 指针派发（4 个点，单位 ms）==');
console.log('page.mouse.move 顺序  ', stats(seqMoves));
console.log('page.mouse.move 并发  ', stats(parMoves));
console.log('CDP mouseMoved 顺序   ', stats(cdpSeq));
console.log('CDP mouseMoved 并发   ', stats(cdpPar));
console.log('== 点击 ==');
console.log('locator.click()        ', stats(clickMachine));
console.log('locator.click(force)   ', stats(clickForce));
console.log('elementFromPoint 校验  ', stats(hitTest));
console.log('实际命中次数', hits);

// CDP 并发点击：mousePressed + mouseReleased 一次发两个
const cdpClick = [];
for (let r = 0; r < rounds; r += 1) {
  const t = performance.now();
  await Promise.all([
    cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 200, y: 144, button: 'left', clickCount: 1 }),
    cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 200, y: 144, button: 'left', clickCount: 1 }),
  ]);
  cdpClick.push(performance.now() - t);
  await page.waitForTimeout(40);
}
console.log('CDP 并发 press+release', stats(cdpClick), '命中累计', await page.evaluate(() => window.__hits));

await browser.close();
server.close();
