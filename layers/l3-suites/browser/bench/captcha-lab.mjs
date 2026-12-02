/**
 * 验证力学练手台（本地自有 fixture，非第三方站点）。
 * 目的：QA 通用输入原语（drag/click）在「滑块容差 + 轨迹拟真 / 按序点击 / 旋转 / 拖放排序」
 * 这类交互力学上的成功率，把改进固化回引擎。不做任何第三方验证码破解或图像对抗。
 *
 * 跑法：node bench/captcha-lab.mjs --n=20
 */
import http from 'node:http'
import { createBrowserEngine } from '../src/mcp/engine.mjs'

const N = Number((process.argv.find(a => a.startsWith('--n=')) || '--n=20').slice(4)) || 20

const SLIDER = (mode) => `<!doctype html><html><body style="margin:0">
<div id="track" style="position:relative;width:340px;height:44px;margin:60px;background:#eee;border-radius:22px">
  <div id="gap" style="position:absolute;top:0;height:44px;width:44px;background:#cfc;border-radius:22px"></div>
  <div id="handle" style="position:absolute;left:0;top:0;height:44px;width:44px;background:#888;border-radius:22px;cursor:grab"></div>
</div>
<script>
const mode=${JSON.stringify(mode)};
const track=document.getElementById('track'),handle=document.getElementById('handle'),gap=document.getElementById('gap');
const target=60+Math.floor(Math.random()*220);
gap.style.left=target+'px';
window.__lab={pass:false,tgt:mode==='rotate'?Math.round(target/296*360):target,moves:0,dur:0,maxJump:0,varok:false,trajOk:false,val:0};
let downX=null,base=0,moves=[],downT=0;
handle.addEventListener('mousedown',e=>{downX=e.clientX;base=parseFloat(handle.style.left)||0;moves=[];downT=performance.now();});
window.addEventListener('mousemove',e=>{if(downX==null)return;moves.push({x:e.clientX,t:performance.now()});
  let l=Math.max(0,Math.min(296,base+e.clientX-downX));handle.style.left=l+'px';});
window.addEventListener('mouseup',e=>{if(downX==null)return;const l=parseFloat(handle.style.left)||0;
  const dur=performance.now()-downT;
  let maxJump=0,varok=false;const vs=[];
  for(let i=1;i<moves.length;i++){maxJump=Math.max(maxJump,Math.abs(moves[i].x-moves[i-1].x));vs.push(Math.abs(moves[i].x-moves[i-1].x)/Math.max(1,moves[i].t-moves[i-1].t));}
  if(vs.length>2){const m=vs.reduce((a,b)=>a+b,0)/vs.length;varok=vs.some(v=>Math.abs(v-m)>0.05);}
  const tol=mode==='rotate'?6:4;
  const val=mode==='rotate'?Math.round(l/296*360):l;
  const tgt=mode==='rotate'?Math.round(target/296*360):target;
  window.__lab={pass:Math.abs(val-tgt)<=tol, moves:moves.length, dur:Math.round(dur), maxJump:Math.round(maxJump), varok,
    trajOk:moves.length>=8&&dur>=120&&dur<=5000&&maxJump<=90&&varok, val, tgt};
  downX=null;});
</script></body></html>`

const CLICKORDER = `<!doctype html><html><body style="margin:0">
<div id="box" style="position:relative;width:600px;height:300px;margin:40px;background:#f5f5f5"></div>
<script>
const box=document.getElementById('box');const order=[];const want=['a','b','c','d'];
const pos=[[60,40],[300,120],[150,200],[450,60]];
want.forEach((ch,i)=>{const b=document.createElement('button');b.id='k'+ch;b.textContent=ch;
 b.style.cssText='position:absolute;left:'+pos[i][0]+'px;top:'+pos[i][1]+'px;width:44px;height:44px;font-size:20px';
 b.onclick=()=>{order.push(ch);window.__lab={pass:order.join('')===want.join(''),order:order.join('')};};
 box.appendChild(b);});
window.__lab={pass:false,order:''};
</script></body></html>`

const SORT = `<!doctype html><html><body style="margin:0">
<div id="src" style="position:absolute;left:60px;top:80px;width:80px;height:80px;background:#8af">item</div>
<div id="dst" style="position:absolute;left:400px;top:80px;width:120px;height:120px;background:#eee;border:2px dashed #999"></div>
<script>
const s=document.getElementById('src'),d=document.getElementById('dst');
window.addEventListener('mouseup',e=>{const r=d.getBoundingClientRect();
 const inDst=e.clientX>=r.left&&e.clientX<=r.right&&e.clientY>=r.top&&e.clientY<=r.bottom;
 if(inDst){d.appendChild(s);s.style.position='static';}
 window.__lab={pass:d.contains(s)};});
window.__lab={pass:false};
</script></body></html>`

const server = http.createServer((req, res) => {
  const u = req.url.split('?')[0]
  res.setHeader('content-type', 'text/html; charset=utf-8')
  if (u === '/slider') return res.end(SLIDER('slide'))
  if (u === '/rotate') return res.end(SLIDER('rotate'))
  if (u === '/clickorder') return res.end(CLICKORDER)
  if (u === '/sort') return res.end(SORT)
  res.end('<html><body>lab</body></html>')
})
await new Promise(r => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${server.address().port}`

const engine = await createBrowserEngine({
  hostDir: new URL('./tmp/captcha-lab/', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'),
  config: { headless: true, humanize: true, humanizeProfile: 'fast', stealth: false, restoreTabs: false, reapOrphans: false, loginVault: false, allowEvaluate: true },
})

const results = { slider: [], rotate: [], clickorder: [], sort: [] }
async function read() { const r = await engine.evaluate({ script: 'window.__lab' }); return r.result }

for (let i = 0; i < N; i++) {
  for (const kind of ['slider', 'rotate']) {
    await engine.navigate({ url: `${base}/${kind}` })
    const tgt = (await read()).tgt
    const dx = kind === 'rotate' ? Math.round(tgt / 360 * 296) : tgt
    await engine.drag({ selector: '#handle', dx })
    results[kind].push(await read())
  }
  await engine.navigate({ url: `${base}/clickorder` })
  for (const ch of ['a', 'b', 'c', 'd']) await engine.click({ selector: '#k' + ch })
  results.clickorder.push(await read())
  await engine.navigate({ url: `${base}/sort` })
  await engine.drag({ selector: '#src', toSelector: '#dst' })
  results.sort.push(await read())
}

const pct = a => Math.round(100 * a.filter(x => x.pass).length / a.length)
const traj = a => Math.round(100 * a.filter(x => x.trajOk).length / a.length)
console.log(`\n== 验证力学练手台（本地 fixture，n=${N}）==`)
console.log(`slider  通过率 ${pct(results.slider)}%  轨迹拟真 ${traj(results.slider)}%`)
console.log(`rotate  通过率 ${pct(results.rotate)}%  轨迹拟真 ${traj(results.rotate)}%`)
console.log(`clickorder 通过率 ${pct(results.clickorder)}%`)
console.log(`sort    通过率 ${pct(results.sort)}%`)
const s = results.slider
console.log(`slider 轨迹样本: moves p50=${s.map(x=>x.moves).sort((a,b)=>a-b)[Math.floor(N/2)]}, dur p50=${s.map(x=>x.dur).sort((a,b)=>a-b)[Math.floor(N/2)]}ms`)
await engine.close()
server.close()
