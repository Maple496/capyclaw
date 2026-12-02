#!/usr/bin/env node
/**
 * CapyClaw 桌面图标补丁
 *
 * 把 assets/ 下的图标放进桌面端 resources/，并在 app.asar 的 lib/main.js
 * 里给 BrowserWindow 加一条守卫式选项：
 *
 *   existsSync(join(process.resourcesPath, "capyclaw.ico")) ? { icon: ... } : {}
 *
 * 守卫的意义：删掉 resources/capyclaw.ico，窗口图标立刻回退到 exe，
 * 补丁本身不需要回滚。只改 resources/ 下的三个文件，不动 exe、不破坏签名。
 *
 * 放三个文件：
 *   capyclaw.ico → 窗口 / 任务栏按钮 / Alt-Tab 图标（要靠 asar 里那一行才生效）
 *   tray.ico     → 右下角托盘图标（含它的悬浮提示），纯文件替换
 *   （app.asar 本身）
 *
 *   node apply-icon.mjs            试运行（构建 + 校验，不碰已安装的程序）
 *   node apply-icon.mjs --apply    真正写入（必须先完全退出 DeepSeek Harness）
 *   node apply-icon.mjs --restore  用 app.asar.orig / tray.ico.orig 还原
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR =
  process.env.DSH_DESKTOP_DIR ||
  path.join(process.env.LOCALAPPDATA || '', 'Programs', 'DeepSeek Harness');
const RES = path.join(APP_DIR, 'resources');
const ASAR = path.join(RES, 'app.asar');
const ASAR_BAK = path.join(RES, 'app.asar.orig');
const ICO_SRC = path.join(HERE, 'assets', 'capyclaw.ico');
const ICO_DEST = path.join(RES, 'capyclaw.ico');
const TRAY_SRC = path.join(HERE, 'assets', 'tray.ico');
const TRAY_DEST = path.join(RES, 'tray.ico');
const TRAY_BAK = path.join(RES, 'tray.ico.orig');

const MAIN_ENTRY = 'lib/main.js';
const ANCHOR = '\t\tshow,\n\t\t...process.platform === "win32" && primary ? {';
const PATCHED =
  '\t\tshow,\n' +
  '\t\t...process.platform !== "darwin" && existsSync(join(process.resourcesPath, "capyclaw.ico")) ? { icon: join(process.resourcesPath, "capyclaw.ico") } : {},\n' +
  '\t\t...process.platform === "win32" && primary ? {';

const args = new Set(process.argv.slice(2));
const wantApply = args.has('--apply');
const wantRestore = args.has('--restore');
const keep = args.has('--keep');

const log = (message) => console.log(message);
const fail = (message) => {
  console.error(`\n✗ ${message}`);
  process.exit(1);
};

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function integrityFor(buffer, blockSize = 4194304) {
  const blocks = [];
  for (let offset = 0; offset < buffer.length; offset += blockSize) {
    blocks.push(sha256(buffer.subarray(offset, Math.min(offset + blockSize, buffer.length))));
  }
  return { algorithm: 'SHA256', hash: sha256(buffer), blockSize, blocks };
}

function readHeader(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(16);
    fs.readSync(fd, head, 0, 16, 0);
    const headerSize = head.readUInt32LE(4);
    const raw = Buffer.alloc(headerSize);
    fs.readSync(fd, raw, 0, headerSize, 8);
    const text = raw.toString('utf8');
    const json = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);
    return { headerSize, root: JSON.parse(json), base: 8 + headerSize };
  } finally {
    fs.closeSync(fd);
  }
}

function collectEntries(node, prefix = '', out = []) {
  for (const [name, value] of Object.entries(node.files)) {
    const entryPath = prefix ? `${prefix}/${name}` : name;
    if (value.files) collectEntries(value, entryPath, out);
    else out.push({ entryPath, entry: value });
  }
  return out;
}

function isLocked(file) {
  try {
    fs.closeSync(fs.openSync(file, 'r+'));
    return false;
  } catch {
    return true;
  }
}

function buildAsar({ asarFile, workDir }) {
  const { root, base } = readHeader(asarFile);
  const entries = collectEntries(root);
  const main = entries.find((item) => item.entryPath === MAIN_ENTRY);
  if (!main) fail(`asar 里找不到 ${MAIN_ENTRY}`);

  const dataEntry = entries.filter(
    (item) => !item.entry.unpacked && item.entry.offset !== undefined,
  );

  // 真实数据区应当正好是按目录顺序紧凑排列；不成立说明有额外对齐规则，别硬来。
  let cursor = 0;
  for (const { entryPath, entry } of dataEntry) {
    if (Number(entry.offset) !== cursor) {
      fail(`asar 数据区不是紧凑排列（${entryPath}: 原始 ${entry.offset}，应为 ${cursor}），本工具不支持这个版本`);
    }
    cursor += Number(entry.size);
  }

  const srcFd = fs.openSync(asarFile, 'r');
  const readEntry = (entry) => {
    const buffer = Buffer.alloc(Number(entry.size));
    fs.readSync(srcFd, buffer, 0, buffer.length, base + Number(entry.offset));
    return buffer;
  };

  const mainSource = readEntry(main.entry);
  if (mainSource.includes('capyclaw.ico')) {
    fs.closeSync(srcFd);
    return { status: 'already-patched' };
  }
  const hits = mainSource.toString('utf8').split(ANCHOR).length - 1;
  if (hits !== 1) fail(`createWindow 锚点命中 ${hits} 次（期望 1），这个版本结构不同，停止`);

  const dataFile = path.join(workDir, 'data.bin');
  const dataFd = fs.openSync(dataFile, 'w');
  let offset = 0;
  try {
    for (const { entryPath, entry } of dataEntry) {
      const buffer =
        entryPath === MAIN_ENTRY
          ? Buffer.from(mainSource.toString('utf8').replace(ANCHOR, PATCHED))
          : readEntry(entry);
      fs.writeSync(dataFd, buffer, 0, buffer.length, offset);
      entry.offset = String(offset);
      entry.size = buffer.length;
      if (entry.integrity) entry.integrity = integrityFor(buffer, entry.integrity.blockSize);
      offset += buffer.length;
    }
  } finally {
    fs.closeSync(dataFd);
    fs.closeSync(srcFd);
  }

  // asar 头部：4 字节常量 + Pickle 三个长度字（payload / buffer / string）+ JSON。
  const jsonBytes = Buffer.from(JSON.stringify(root), 'utf8');
  const header = Buffer.alloc(16 + jsonBytes.length);
  header.writeUInt32LE(4, 0);
  header.writeUInt32LE(jsonBytes.length + 8, 4);
  header.writeUInt32LE(jsonBytes.length + 4, 8);
  header.writeUInt32LE(jsonBytes.length, 12);
  jsonBytes.copy(header, 16);

  const outFile = path.join(workDir, 'app.asar');
  const outFd = fs.openSync(outFile, 'w');
  try {
    fs.writeSync(outFd, header, 0, header.length, 0);
    const inFd = fs.openSync(dataFile, 'r');
    try {
      const chunk = Buffer.allocUnsafe(4 * 1024 * 1024);
      let soFar = 0;
      for (;;) {
        const read = fs.readSync(inFd, chunk, 0, chunk.length, soFar);
        if (read === 0) break;
        fs.writeSync(outFd, chunk, 0, read, header.length + soFar);
        soFar += read;
      }
      if (soFar !== offset) fail(`写入长度不一致：${soFar} vs ${offset}`);
    } finally {
      fs.closeSync(inFd);
    }
  } finally {
    fs.closeSync(outFd);
  }
  return { status: 'built', outFile, bytes: header.length + offset };
}

function verify({ file }) {
  const { root, base } = readHeader(file);
  const entries = collectEntries(root);
  const main = entries.find((item) => item.entryPath === MAIN_ENTRY);
  if (!main) fail(`验证失败：新 asar 里没有 ${MAIN_ENTRY}`);
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(Number(main.entry.size));
    fs.readSync(fd, buffer, 0, buffer.length, base + Number(main.entry.offset));
    const text = buffer.toString('utf8');
    if (!text.includes('existsSync(join(process.resourcesPath, "capyclaw.ico"))')) {
      fail('验证失败：补丁内容不完整');
    }
    return { entries: entries.length, mainBytes: buffer.length };
  } finally {
    fs.closeSync(fd);
  }
}

function main() {
  if (!fs.existsSync(APP_DIR)) fail(`找不到桌面端目录：${APP_DIR}（可用 DSH_DESKTOP_DIR 指定）`);
  if (!fs.existsSync(ASAR)) fail(`找不到 ${ASAR}`);

  if (wantRestore) {
    if (fs.existsSync(ASAR_BAK)) {
      if (isLocked(ASAR)) fail('DeepSeek Harness 还在运行，先完全退出再还原');
      const scratch = `${ASAR}.patched-${Date.now()}`;
      fs.renameSync(ASAR, scratch);
      fs.renameSync(ASAR_BAK, ASAR);
      fs.rmSync(scratch, { force: true });
      log('✓ 已用 app.asar.orig 还原 app.asar');
    } else {
      log('· 没有 app.asar.orig，跳过 asar 还原');
    }
    if (fs.existsSync(TRAY_BAK)) {
      fs.copyFileSync(TRAY_BAK, TRAY_DEST);
      fs.rmSync(TRAY_BAK, { force: true });
      log('✓ 已用 tray.ico.orig 还原 resources/tray.ico');
    } else {
      log('· 没有 tray.ico.orig，跳过托盘图标还原');
    }
    fs.rmSync(ICO_DEST, { force: true });
    log('✓ 已删除 resources/capyclaw.ico，窗口图标回退到 exe');
    return;
  }

  if (!fs.existsSync(ICO_SRC)) fail(`缺少图标资产：${ICO_SRC}`);
  if (!fs.existsSync(TRAY_SRC)) fail(`缺少托盘图标资产：${TRAY_SRC}（先跑 make-ico.mjs --sizes=... --out=assets/tray.ico）`);
  if (wantApply && isLocked(ASAR)) {
    fail('DeepSeek Harness 正在运行，请先完全退出（含托盘图标）再执行 --apply');
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'capyclaw-asar-'));
  try {
    const result = buildAsar({ asarFile: ASAR, workDir });
    if (result.status === 'already-patched') {
      log('· app.asar 已打过补丁，跳过构建');
    } else {
      const checked = verify({ file: result.outFile });
      log(`✓ 新 asar 构建并校验通过：${result.bytes} 字节 / ${checked.entries} 个条目`);
    }

    if (!wantApply) {
      if (keep && result.outFile) log(`· 构建产物保留在 ${result.outFile}`);
      log('\n试运行结束，没有修改任何已安装文件。确认无误后加 --apply 执行。');
      return;
    }
    if (result.status === 'built') {
      if (!fs.existsSync(ASAR_BAK)) {
        log('· 备份 app.asar → app.asar.orig（约 200MB）');
        fs.copyFileSync(ASAR, ASAR_BAK);
      }
      fs.rmSync(ASAR, { force: true });
      fs.copyFileSync(result.outFile, ASAR);
      log('✓ 已写入新的 app.asar');
    }
    fs.copyFileSync(ICO_SRC, ICO_DEST);
    log(`✓ 已放置 ${ICO_DEST}`);
    if (fs.existsSync(TRAY_DEST) && !fs.existsSync(TRAY_BAK)) {
      fs.copyFileSync(TRAY_DEST, TRAY_BAK);
      log('· 备份 tray.ico → tray.ico.orig');
    }
    fs.copyFileSync(TRAY_SRC, TRAY_DEST);
    log(`✓ 已放置 ${TRAY_DEST}`);
    log('\n完成。重新打开 DeepSeek Harness，窗口/任务栏/托盘图标应变成水豚。');
    log('还原：node apply-icon.mjs --restore；或删掉 resources/capyclaw.ico 让窗口图标回退到 exe。');
  } finally {
    if (!keep) fs.rmSync(workDir, { recursive: true, force: true });
    else log(`· 临时目录保留在 ${workDir}`);
  }
}

main();
