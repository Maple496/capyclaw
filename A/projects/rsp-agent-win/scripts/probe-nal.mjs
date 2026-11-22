// Probe: NAL type histogram + slices-per-frame estimate from live h264 channel.
import WebSocket from 'ws';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const tok = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.dsh-rsp-agent', 'agent.json'), 'utf8')).token;
const url = (process.argv[2] || 'http://127.0.0.1:8765').replace(/^http/, 'ws') + '/screen.h264.ws?token=' + tok;
const ws = new WebSocket(url);
const hist = {};
let nals = 0, bytes = 0, firstAt = 0, lastAt = 0;
const seq = []; // recent nal types to eyeball AU grouping
ws.on('message', (d, bin) => {
  if (!bin) return;
  const b = Buffer.from(d);
  let i = 0;
  if (b[0] === 0 && b[1] === 0 && b[2] === 0 && b[3] === 1) i = 4;
  else if (b[0] === 0 && b[1] === 0 && b[2] === 1) i = 3;
  const t = b[i] & 0x1f;
  hist[t] = (hist[t] || 0) + 1;
  nals++; bytes += b.length;
  const now = Date.now();
  if (!firstAt) firstAt = now;
  lastAt = now;
  seq.push(t);
  if (seq.length > 40) seq.shift();
});
setTimeout(() => {
  const secs = (lastAt - firstAt) / 1000 || 1;
  console.log(JSON.stringify({
    secs: +secs.toFixed(2), nals, nalsPerSec: +(nals / secs).toFixed(1),
    kbps: Math.round(bytes * 8 / secs / 1000),
    hist, recentTypes: seq.join('')
  }, null, 1));
  ws.close(); process.exit(0);
}, 4000);