// Generates static benchmark fixtures under bench/www/ (deterministic, ≥500 snapshot-able elements).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const www = path.join(here, 'www');
fs.mkdirSync(www, { recursive: true });

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Heavy page: big table (checkbox+button+link per row) + form + button grid + headings/imgs.
const ROWS = 150;
let tableRows = '';
for (let i = 0; i < ROWS; i++) {
  tableRows += `<tr data-row="${i}">`
    + `<td><input type="checkbox" id="ck-${i}" aria-label="select row ${i}"></td>`
    + `<td>Row ${i} — ${esc('产品 ' + i)}</td>`
    + `<td><input type="text" id="qty-${i}" value="${i}" aria-label="quantity ${i}"></td>`
    + `<td><button id="edit-${i}" class="btn">编辑 ${i}</button></td>`
    + `<td><a href="#row-${i}" id="ln-${i}">详情 ${i}</a></td>`
    + `</tr>\n`;
}
let formFields = '';
for (let i = 0; i < 30; i++) formFields += `<label>字段 ${i}<input type="text" id="f-${i}" name="f${i}" placeholder="value ${i}"></label>\n`;
for (let i = 0; i < 10; i++) {
  formFields += `<select id="sel-${i}" aria-label="select ${i}"><option value="a">A${i}</option><option value="b">B${i}</option><option value="c">C${i}</option></select>\n`;
}
for (let i = 0; i < 5; i++) formFields += `<textarea id="ta-${i}" aria-label="note ${i}">note ${i}</textarea>\n`;
let buttonGrid = '';
for (let i = 0; i < 60; i++) buttonGrid += `<button id="act-${i}" class="btn act">动作 ${i}</button>\n`;

const heavy = `<!doctype html>
<html lang="zh"><head><meta charset="utf-8"><title>Bench Heavy Fixture</title>
<style>body{font-family:sans-serif;margin:16px}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:2px 6px}.btn{margin:1px}</style>
</head><body>
<h1>基准重页 · Heavy Fixture</h1>
<h2>数据表格</h2>
<table id="grid"><thead><tr><th>选</th><th>名称</th><th>数量</th><th>操作</th><th>链接</th></tr></thead>
<tbody>${tableRows}</tbody></table>
<h2>表单</h2>
<form id="bigform">${formFields}<button type="submit" id="submit">提交</button></form>
<h3>按钮组</h3>
<div id="actions">${buttonGrid}</div>
<h4>附注</h4><h5>小节</h5><h6>尾注</h6>
<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="px1" width="8" height="8">
<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="px2" width="8" height="8">
<p id="status-line">ready</p>
<script>
// click handlers mutate a status line (gives settle something to observe)
document.addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (b) document.getElementById('status-line').textContent = 'clicked ' + b.id;
});
</script>
</body></html>`;
fs.writeFileSync(path.join(www, 'index.html'), heavy);

// Simple page: few controls, for low-cost snapshot / action baseline.
const simple = `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>Bench Simple</title></head>
<body><h1>简单页</h1><button id="go">前进</button><button id="back">后退</button>
<input id="name" placeholder="name"><p id="out">idle</p>
<script>document.getElementById('go').addEventListener('click',()=>{document.getElementById('out').textContent='went'});</script>
</body></html>`;
fs.writeFileSync(path.join(www, 'simple.html'), simple);

// Count snapshot-able elements roughly (interactive + headings + img) for the heavy page.
const interactive = (heavy.match(/<(button|input|select|textarea|a)\b/g) || []).length;
const headings = (heavy.match(/<h[1-6]\b/g) || []).length;
const imgs = (heavy.match(/<img\b/g) || []).length;
console.log(`fixtures written: ${www}`);
console.log(`heavy approx snapshot entries: interactive=${interactive} headings=${headings} imgs=${imgs} total=${interactive + headings + imgs}`);