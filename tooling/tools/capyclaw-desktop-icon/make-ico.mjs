#!/usr/bin/env node
// 由皮肤 logo 生成 Windows 窗口/任务栏/托盘图标所用的 .ico（PNG-in-ICO）。
// 用法：node make-ico.mjs [logo.svg 路径] [--sizes=16,24,...] [--out=assets/xxx.ico]
//   默认窗口图标：16/24/32/48/64/128/256 → assets/capyclaw.ico
//   托盘图标：node make-ico.mjs --sizes=16,20,24,32,40,48,64 --out=assets/tray.ico
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..', '..', '..');
const argv = process.argv.slice(2);
const flag = (name) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const positional = argv.filter((a) => !a.startsWith('--'));
const logoPath = resolve(positional[0] ?? join(repo, 'layers/l4-shell/capyclaw-skin-clean/logo.svg'));
const outPath = resolve(here, flag('out') ?? 'assets/capyclaw.ico');
const SIZES = (flag('sizes') ?? '16,24,32,48,64,128,256').split(',').map(Number);
const TILE = '#FFFFFF';

if (!existsSync(logoPath)) {
  console.error(`找不到 logo：${logoPath}`);
  process.exit(1);
}

const candidates = [
  process.env.EDGE_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean);
const edge = candidates.find((p) => existsSync(p));
if (!edge) {
  console.error('找不到 Microsoft Edge，无法渲染 PNG。可用 EDGE_PATH 指定。');
  process.exit(1);
}

const svg = readFileSync(logoPath, 'utf8');
const dataUri = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg.replace(/\r\n/g, '\n').replace(/\n\s*/g, ' ').trim())}`;
const work = mkdtempSync(join(tmpdir(), 'capyclaw-ico-'));

const pngs = [];
for (const size of SIZES) {
  const radius = Math.round(size * 0.22);
  const inset = Math.round(size * 0.13);
  const inner = size - inset * 2;
  const html = `<!doctype html><meta charset="utf-8"><style>
html,body{margin:0;padding:0;background:transparent;overflow:hidden}
.tile{width:${size}px;height:${size}px;border-radius:${radius}px;background:${TILE};position:relative}
.tile img{position:absolute;left:${inset}px;top:${inset}px;width:${inner}px;height:${inner}px}
</style><div class="tile"><img src="${dataUri}"></div>`;
  const htmlPath = join(work, `tile-${size}.html`);
  const pngPath = join(work, `tile-${size}.png`);
  writeFileSync(htmlPath, html);
  execFileSync(
    edge,
    [
      '--headless=new',
      '--disable-gpu',
      '--hide-scrollbars',
      '--force-device-scale-factor=1',
      '--default-background-color=00000000',
      `--user-data-dir=${join(work, 'profile')}`,
      `--window-size=${size},${size}`,
      `--screenshot=${pngPath}`,
      `file:///${htmlPath.replace(/\\/g, '/')}`,
    ],
    { stdio: 'ignore' },
  );
  pngs.push({ size, bytes: readFileSync(pngPath) });
}

const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(pngs.length, 4);
const directory = Buffer.alloc(16 * pngs.length);
let offset = 6 + directory.length;
pngs.forEach(({ size, bytes }, i) => {
  const at = i * 16;
  directory.writeUInt8(size === 256 ? 0 : size, at);
  directory.writeUInt8(size === 256 ? 0 : size, at + 1);
  directory.writeUInt8(0, at + 2);
  directory.writeUInt8(0, at + 3);
  directory.writeUInt16LE(1, at + 4);
  directory.writeUInt16LE(32, at + 6);
  directory.writeUInt32LE(bytes.length, at + 8);
  directory.writeUInt32LE(offset, at + 12);
  offset += bytes.length;
});

const ico = Buffer.concat([header, directory, ...pngs.map((p) => p.bytes)]);
writeFileSync(outPath, ico);
console.log(`已生成 ${outPath}`);
console.log(`  ${SIZES.join(' / ')} px，共 ${ico.length} B，源 ${logoPath}`);

