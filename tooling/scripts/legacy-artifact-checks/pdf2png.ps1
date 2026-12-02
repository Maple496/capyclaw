# PDF → PNG（逐页），只用 Windows 自带 WinRT PDF 渲染器，不装任何东西。
# 用法：powershell.exe -NoProfile -ExecutionPolicy Bypass -File pdf2png.ps1 -Pdf <file.pdf> -OutDir <dir> -Pages 1,3
param(
  [Parameter(Mandatory = $true)][string]$Pdf,
  [Parameter(Mandatory = $true)][string]$OutDir,
  [string]$Pages = '',
  [int]$Width = 1600
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]

function Await($operation, $resultType) {
  $asTask = $asTaskGeneric.MakeGenericMethod($resultType)
  $task = $asTask.Invoke($null, @($operation))
  $task.Wait(-1) | Out-Null
  $task.Result
}

function AwaitAction($operation) {
  $asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction'
  })[0]
  $task = $asTask.Invoke($null, @($operation))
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
if ($Pages) {
  foreach ($p in $Pages.Split(',')) { if ($p.Trim()) { $wanted += [int]$p.Trim() } }
} else {
  $wanted = 1..$total
}

$folder = Await ([Windows.Storage.StorageFolder]::GetFolderFromPathAsync($outFull)) ([Windows.Storage.StorageFolder])
$results = @()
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
  $results += $name
}

[pscustomobject]@{
  pdf = $fullPdf
  pages = $total
  rendered = $results
  width = $Width
} | ConvertTo-Json -Compress
