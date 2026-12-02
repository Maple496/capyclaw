/**
 * 离线渲染：不依赖编辑器页面的「看一眼」。
 *
 * 为什么需要它：`ppt_screenshot` 的实时画面要编辑器窗口在线（面板被关掉、或在后台
 * 被节流时拿不到），而「这一页到底长什么样」是最高频的问题。这里用
 * 「deck → PPTX → PDF → PNG」把同一份 deck 画出来，不需要浏览器。
 *
 * 引擎与取舍：
 *   - PPTX 由 pptxgenjs 生成（和 ppt_export_pptx 同一套代码，降级项一致）；
 *   - PDF 由本机 LibreOffice 转换（`SOFFICE_PATH` 可覆盖，找不到就明确报错）；
 *   - PDF 逐页栅格化：Windows 用系统自带 WinRT PDF 渲染器（powershell.exe），
 *     其它平台退回 `pdftoppm`（poppler）。
 *
 * 保真度：这是**排版近似**，不是编辑器像素。字体替换、字距、图片裁切、
 * 动画/转场都可能与浏览器不同；用它判断溢出/重叠/压字/留白，不要用它判断
 * 字体渲染细节。所以每次调用都必须在回执里写明「离线渲染」和这条限制。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { renderDeckToPptx } from './pptx-export.mjs'

const isWindows = process.platform === 'win32'

/** LibreOffice 可执行文件候选：先环境变量，再常见安装位置，最后 PATH。 */
const SOFFICE_CANDIDATES = [
  process.env.SOFFICE_PATH,
  'C:/Program Files/LibreOffice/program/soffice.exe',
  'C:/Program Files (x86)/LibreOffice/program/soffice.exe',
  '/Applications/LibreOffice.app/Contents/MacOS/soffice',
  '/usr/lib/libreoffice/program/soffice',
  '/usr/bin/soffice',
  '/usr/local/bin/soffice',
  'soffice',
].filter(Boolean)

/** 把 deck 里的 `/media/<sha>`（统一仓别名）或 `/assets/<sha>` 引用读成 data URL
 * （导出/渲染都要自带字节）。两者都由资产仓直出，fetch 即可。 */
export async function inlineMediaRefs(deck, baseUrl) {
  let count = 0
  for (const slide of deck.slides || []) {
    for (const el of slide.elements || []) {
      const src = String(el?.src || '')
      if (!/\/(?:media|assets)\/[a-f0-9]{8,}/i.test(src) || /^data:/i.test(src)) continue
      try {
        const url = /^https?:/i.test(src) ? src : new URL(src, baseUrl).href
        const r = await fetch(url)
        if (!r.ok) continue
        const buf = Buffer.from(await r.arrayBuffer())
        el.src = `data:${r.headers.get('content-type') || 'image/png'};base64,${buf.toString('base64')}`
        count += 1
      } catch { /* 取不到就保持原样，导出器会记一条降级 */ }
    }
  }
  return count
}

function run(file, args, { timeoutMs = 120000, spawn } = {}) {
  return new Promise((resolve, reject) => {
    /* 进程执行端口由宿主注入（ctx.os.exec.spawn → registry ports.process）：
     * 能力模块不直连 node:child_process，缺端口时给可行动错误。 */
    if (typeof spawn !== 'function') {
      reject(new Error('离线渲染需要进程执行端口（ctx.os.exec.spawn）：宿主未提供 os.exec，无法执行外部命令'))
      return
    }
    /* stdio 一律 ignore：宿主环境里管道可能被禁（EPERM），
     * 需要输出的地方一律让工具写文件、由调用方读文件。 */
    const child = spawn(file, args, { stdio: 'ignore', windowsHide: true })
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill() } catch { /* ignore */ }
      reject(new Error(`外部命令超时（${Math.round(timeoutMs / 1000)}s）：${file}`))
    }, timeoutMs)
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
    child.on('exit', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code === 0) resolve(true)
      else reject(new Error(`外部命令失败（exit ${code}）：${file}`))
    })
  })
}

const existsFile = (file) => {
  try { return fs.existsSync(file) } catch { return false }
}

/** 找一个能用的 LibreOffice；找不到返回 null（由调用方给可操作的提示）。 */
export async function findSoffice({ spawn } = {}) {
  for (const candidate of SOFFICE_CANDIDATES) {
    if (path.isAbsolute(candidate)) {
      if (existsFile(candidate)) return candidate
      continue
    }
    try {
      await run(candidate, ['--version'], { timeoutMs: 20000, spawn })
      return candidate
    } catch { /* 试下一个 */ }
  }
  return null
}

/**
 * Windows 上用系统自带 WinRT PDF 渲染器逐页出 PNG（不装 poppler）。
 * 泛型类型名里的反引号用 [char]96 拼，避免这段脚本在 JS 模板串里被转义搞坏。
 */
const WIN_PDF2PNG = `param(
  [Parameter(Mandatory = $true)][string]$Pdf,
  [Parameter(Mandatory = $true)][string]$OutDir,
  [string]$Pages = '',
  [int]$Width = 1600
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asyncGenericName = 'IAsyncOperation' + [char]96 + '1'
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -eq $asyncGenericName
})[0]
$asTaskAction = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction'
})[0]
function Await($operation, $resultType) {
  $task = $asTaskGeneric.MakeGenericMethod($resultType).Invoke($null, @($operation))
  $task.Wait(-1) | Out-Null
  $task.Result
}
function AwaitAction($operation) {
  $task = $asTaskAction.Invoke($null, @($operation))
  $task.Wait(-1) | Out-Null
}
[Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType = WindowsRuntime] | Out-Null
[Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime] | Out-Null
[Windows.Storage.StorageFolder, Windows.Storage, ContentType = WindowsRuntime] | Out-Null
$fullPdf = (Resolve-Path $Pdf).Path
$outFull = [System.IO.Path]::GetFullPath($OutDir)
if (-not (Test-Path $outFull)) { New-Item -ItemType Directory -Force -Path $outFull | Out-Null }
$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($fullPdf)) ([Windows.Storage.StorageFile])
$doc = Await ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($file)) ([Windows.Data.Pdf.PdfDocument])
$total = [int]$doc.PageCount
$wanted = @()
if ($Pages) { foreach ($p in $Pages.Split(',')) { if ($p.Trim()) { $wanted += [int]$p.Trim() } } }
else { $wanted = 1..$total }
$folder = Await ([Windows.Storage.StorageFolder]::GetFolderFromPathAsync($outFull)) ([Windows.Storage.StorageFolder])
$rendered = @()
foreach ($no in $wanted) {
  if ($no -lt 1 -or $no -gt $total) { continue }
  $page = $doc.GetPage([uint32]($no - 1))
  $scale = $Width / [double]$page.Size.Width
  $opts = New-Object Windows.Data.Pdf.PdfPageRenderOptions
  $opts.DestinationWidth = [uint32][Math]::Round($page.Size.Width * $scale)
  $opts.DestinationHeight = [uint32][Math]::Round($page.Size.Height * $scale)
  $name = 'page-' + $no + '.png'
  $outFile = Await ($folder.CreateFileAsync($name, [Windows.Storage.CreationCollisionOption]::ReplaceExisting)) ([Windows.Storage.StorageFile])
  $stream = Await ($outFile.OpenAsync([Windows.Storage.FileAccessMode]::ReadWrite)) ([Windows.Storage.Streams.IRandomAccessStream])
  AwaitAction ($page.RenderToStreamAsync($stream, $opts))
  $stream.Dispose()
  $rendered += $name
}
[pscustomobject]@{ pages = $total; rendered = $rendered } | ConvertTo-Json -Compress
`

async function pdfToPngs(pdf, outDir, pages, width, spawn) {
  fs.mkdirSync(outDir, { recursive: true })
  if (isWindows) {
    const script = path.join(outDir, 'pdf2png.ps1')
    fs.writeFileSync(script, WIN_PDF2PNG)
    await run('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', script, '-Pdf', pdf, '-OutDir', outDir,
      '-Pages', pages.map((n) => n + 1).join(','), '-Width', String(width),
    ], { timeoutMs: 120000, spawn })
  } else {
    await run('pdftoppm', [
      '-png', '-r', String(Math.max(72, Math.round(width / 9))),
      '-f', String(pages[0] + 1), '-l', String(pages[pages.length - 1] + 1),
      pdf, path.join(outDir, 'page'),
    ], { timeoutMs: 120000, spawn })
  }
  return pages.map((index) => {
    const file = path.join(outDir, `page-${index + 1}.png`)
    if (!existsFile(file)) throw new Error(`渲染结果缺失：${file}`)
    return { index, file, bytes: fs.statSync(file).size }
  })
}

/** file:/// 形式（LibreOffice 的 -env:UserInstallation 要 URL）。 */
function toFileUrl(p) {
  const normalized = path.resolve(p).replace(/\\/g, '/')
  const withSlash = normalized.startsWith('/') ? normalized : '/' + normalized
  return `file://${withSlash}/`
}

/**
 * 把 deck 的指定页渲染成 PNG。
 * @param {object} deck
 * @param {{indices:number[], width?:number, baseUrl:string, timeoutMs?:number}} options
 * @returns {Promise<{files:Array<{index:number,file:string,bytes:number}>, dir:string, engine:string, pdf:string, warnings:string[]}>}
 */
export async function renderDeckToPngs(deck, { indices = [0], width = 1600, baseUrl, timeoutMs = 180000, spawn } = {}) {
  const slides = Array.isArray(deck?.slides) ? deck.slides : []
  if (!slides.length) throw new Error('deck 没有幻灯片，无法渲染')
  const pages = [...new Set(indices.map((n) => Number(n)))]
    .filter((n) => Number.isInteger(n) && n >= 0 && n < slides.length)
  if (!pages.length) throw new Error(`页号越界（共 ${slides.length} 页）`)
  if (pages.length > 6) throw new Error('一次最多渲染 6 页（每页都是一张整图）')

  const soffice = await findSoffice({ spawn })
  if (!soffice) {
    throw new Error('本机找不到 LibreOffice，无法离线渲染：装一个 LibreOffice，或用 SOFFICE_PATH 指定 soffice 的绝对路径；'
      + '也可以打开编辑器面板，改用实时截图（ppt_screenshot 不传 engine=offline）。')
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-render-'))
  const warnings = []
  try {
    const subset = { ...deck, slides: pages.map((n) => slides[n]) }
    const inlined = await inlineMediaRefs(subset, baseUrl)
    if (inlined) warnings.push(`内联 ${inlined} 张图片（离线渲染要自带字节）`)
    const { buffer } = await renderDeckToPptx(subset, { assetBase: baseUrl, includeNotes: false })
    const pptx = path.join(dir, 'deck.pptx')
    fs.writeFileSync(pptx, buffer)

    /* 独立 UserInstallation：避免和用户正在跑的 LibreOffice 抢实例（抢到就静默不转）。 */
    await run(soffice, [
      '--headless', '--norestore', '--nolockcheck',
      `-env:UserInstallation=${toFileUrl(path.join(dir, 'lo-profile'))}`,
      '--convert-to', 'pdf', '--outdir', dir, pptx,
    ], { timeoutMs, spawn })

    const pdf = path.join(dir, 'deck.pdf')
    if (!existsFile(pdf)) throw new Error('LibreOffice 没有产出 PDF（可能被已有实例占用或缺少字体）')

    /* 导出的 PPTX 只含选中的页，所以 PDF 的页码是 1..N，不是原 deck 的页号。 */
    const local = pages.map((_, i) => i)
    const rendered = await pdfToPngs(
      pdf,
      path.join(dir, 'png'),
      local,
      Math.min(2400, Math.max(400, Number(width) || 1600)),
      spawn,
    )
    const files = rendered.map((file, i) => ({ ...file, index: pages[i] }))
    return { files, dir, engine: 'libreoffice', pdf, warnings }
  } catch (error) {
    /* 失败时保留现场：产物目录可能还有用户能直接看的 PDF */
    throw new Error(`${error.message}（产物目录：${dir}）`)
  }
}

export function cleanupRenderDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
}
