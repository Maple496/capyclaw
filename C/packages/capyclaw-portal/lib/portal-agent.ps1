#requires -Version 5.1
<#
  portal-agent.ps1 - Win32 side of the desktop popup (spawned by server/portal.mjs).

  NOTE: this file is deliberately ASCII-only. Windows PowerShell 5.1 reads .ps1 files
  with the system ANSI code page unless they carry a UTF-8 BOM, and the build pipeline
  copies sources as plain UTF-8 (BOM stripped). Non-ASCII bytes here would corrupt the
  parser, so keep comments and strings in English.

  Responsibilities (windows only, no business logic):
    open      launch a Chromium app window (Edge/Chrome --app=URL), strip the frame,
              keep it on top, place it by anchor
    focus     restore + raise an existing window
    drag      hand the window to the system move loop (WM_NCLBUTTONDOWN/HTCAPTION)
    move      set geometry (physical pixels)
    topmost   toggle always-on-top
    close     WM_CLOSE, then force-kill the browser process if it lingers
    state     dump the key -> window table
    shutdown  exit the agent

  Protocol: one JSON object per line on stdin/stdout, UTF-8, ASCII fields only.
    request   {"id":"1","op":"open","key":"ppt","url":"http://...","w":780,"h":920}
    response  {"id":"1","ok":true,"key":"ppt","hwnd":123456,"pid":789,"rect":[x,y,w,h]}

  Geometry note: Edge interprets --window-size/--window-position as DIPs, while
  SetWindowPos works in physical pixels. Mixing both is what makes popups land in odd
  places on scaled displays, so here we convert DIP -> physical once and set the final
  geometry ourselves (twice, ~320ms apart, because the window is still initialising).
#>
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding $false

Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;

public static class PortalNative {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }

  // SetWindowPlacement is the only reliable way to undo a Chromium app window that came up
  // minimised: it carries both the show command and the size to restore to, whereas
  // ShowWindow(SW_RESTORE) lets Chromium pick its own remembered bounds.
  [StructLayout(LayoutKind.Sequential)] public struct WINDOWPLACEMENT {
    public int length;
    public int flags;
    public int showCmd;
    public POINT ptMinPosition;
    public POINT ptMaxPosition;
    public RECT rcNormalPosition;
  }
  [DllImport("user32.dll")] public static extern bool SetWindowPlacement(IntPtr hWnd, ref WINDOWPLACEMENT placement);
  [DllImport("user32.dll")] public static extern bool GetWindowPlacement(IntPtr hWnd, ref WINDOWPLACEMENT placement);

  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, IntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ReleaseCapture();
  [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool SetWindowText(IntPtr hWnd, string text);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc callback, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern uint GetDpiForSystem();
  [DllImport("user32.dll")] public static extern bool SystemParametersInfo(uint action, uint param, out RECT rect, uint winIni);
  [DllImport("dwmapi.dll")] public static extern int DwmSetWindowAttribute(IntPtr hWnd, int attr, ref int value, int size);

  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
}
"@

[void][PortalNative]::SetProcessDPIAware()

$script:GWL_STYLE = -16
$script:WS_CAPTION = 0x00C00000
$script:WS_THICKFRAME = 0x00040000
$script:WS_SYSMENU = 0x00080000
$script:WS_MINIMIZEBOX = 0x00020000
$script:WS_MAXIMIZEBOX = 0x00010000
$script:WS_POPUP = 0x80000000
$script:SWP_FRAMECHANGED = 0x0020
$script:SWP_SHOWWINDOW = 0x0040
$script:SWP_NOSIZE = 0x0001
$script:SWP_NOMOVE = 0x0002
$script:SWP_NOACTIVATE = 0x0010
$script:SPI_GETWORKAREA = 0x0030
$script:HWND_TOPMOST = [IntPtr](-1)
$script:HWND_NOTOPMOST = [IntPtr](-2)
$script:WM_CLOSE = 0x0010
$script:WM_NCLBUTTONDOWN = 0x00A1
$script:HTCAPTION = 2
$script:SW_RESTORE = 9
$script:SW_SHOWNORMAL = 1
$script:GWL_EXSTYLE = -20
$script:WS_EX_TOPMOST = 0x00000008

$script:Windows = @{}
$script:Scale = [double]([PortalNative]::GetDpiForSystem()) / 96.0
if ($script:Scale -lt 1) { $script:Scale = 1.0 }

function Get-WorkArea {
  $rect = New-Object PortalNative+RECT
  if ([PortalNative]::SystemParametersInfo($script:SPI_GETWORKAREA, 0, [ref]$rect, 0)) { return $rect }
  return New-Object PortalNative+RECT -Property @{ Left = 0; Top = 0; Right = 1920; Bottom = 1080 }
}

function Test-Alive($entry) {
  if (-not $entry) { return $false }
  return [PortalNative]::IsWindow([IntPtr]$entry.hwnd)
}

# Find a visible top-level window of class Chrome_WidgetWin_1 that either belongs to
# $targetPid or whose title equals $marker (adoption across process restarts).
function Find-Window($targetPid, $marker) {
  $script:found = [IntPtr]::Zero
  $script:wantPid = $targetPid
  $script:wantMarker = $marker
  $callback = [PortalNative+EnumProc]{
    param($hWnd, $lParam)
    if (-not [PortalNative]::IsWindowVisible($hWnd)) { return $true }
    $sb = New-Object System.Text.StringBuilder 256
    [void][PortalNative]::GetClassName($hWnd, $sb, 256)
    if ($sb.ToString() -ne 'Chrome_WidgetWin_1') { return $true }
    $owner = 0
    [void][PortalNative]::GetWindowThreadProcessId($hWnd, [ref]$owner)
    $matched = $false
    if ($script:wantPid -gt 0 -and $owner -eq $script:wantPid) { $matched = $true }
    if (-not $matched -and $script:wantMarker) {
      $title = New-Object System.Text.StringBuilder 512
      [void][PortalNative]::GetWindowText($hWnd, $title, 512)
      if ($title.ToString() -eq $script:wantMarker) { $matched = $true }
    }
    if ($matched) { $script:found = $hWnd; return $false }
    return $true
  }
  [void][PortalNative]::EnumWindows($callback, [IntPtr]::Zero)
  return $script:found
}

function Get-Entry($key) {
  if (-not $script:Windows.ContainsKey($key)) { return $null }
  $entry = $script:Windows[$key]
  if (-not (Test-Alive $entry)) { $script:Windows.Remove($key); return $null }
  return $entry
}

# Where the user last left this window. A portal window is an ordinary window: once the
# user drags or resizes it, that is where it must come back. Chromium's own restored
# bounds are not usable here (we pass --window-position/--window-size at launch), so we
# remember the rect ourselves, keyed by URL (one window per address).
function Get-LayoutPath($profile) { return (Join-Path $profile 'portal-layout.json') }

function Read-Layouts($profile) {
  $path = Get-LayoutPath $profile
  if (-not (Test-Path $path)) { return @() }
  try {
    $doc = [System.IO.File]::ReadAllText($path) | ConvertFrom-Json
    if ($doc -and $doc.layouts) { return @($doc.layouts) }
  } catch { }
  return @()
}

function Get-SavedLayout($profile, $url) {
  if (-not $profile -or -not $url) { return $null }
  foreach ($item in @(Read-Layouts $profile)) {
    if ([string]$item.url -eq [string]$url) { return $item }
  }
  return $null
}

function Save-Layout($profile, $url, $hwnd) {
  if (-not $profile -or -not $url) { return }
  if (-not (Test-Alive @{ hwnd = $hwnd })) { return }
  if ([PortalNative]::IsIconic([IntPtr]$hwnd)) { return }
  $rect = New-Object PortalNative+RECT
  [void][PortalNative]::GetWindowRect([IntPtr]$hwnd, [ref]$rect)
  $w = $rect.Right - $rect.Left
  $h = $rect.Bottom - $rect.Top
  if ($w -lt 240 -or $h -lt 160) { return }
  $list = @()
  foreach ($item in @(Read-Layouts $profile)) {
    if ([string]$item.url -ne [string]$url) { $list += $item }
  }
  $list += [pscustomobject]@{
    url = [string]$url; x = [int]$rect.Left; y = [int]$rect.Top
    w = [int]$w; h = [int]$h; at = [DateTime]::UtcNow.ToString('o')
  }
  if ($list.Count -gt 16) { $list = $list[($list.Count - 16)..($list.Count - 1)] }
  try {
    $json = @{ layouts = @($list) } | ConvertTo-Json -Depth 4 -Compress
    [System.IO.File]::WriteAllText((Get-LayoutPath $profile), $json, (New-Object System.Text.UTF8Encoding $false))
  } catch { }
}

function Resolve-Geometry($width, $height, $anchor, $margin) {
  $work = Get-WorkArea
  $scale = $script:Scale
  $pw = [int][Math]::Round($width * $scale)
  $ph = [int][Math]::Round($height * $scale)
  $m = [int][Math]::Round($margin * $scale)
  $maxW = [Math]::Max(320, ($work.Right - $work.Left) - 2 * $m)
  $maxH = [Math]::Max(320, ($work.Bottom - $work.Top) - 2 * $m)
  if ($pw -gt $maxW) { $pw = $maxW }
  if ($ph -gt $maxH) { $ph = $maxH }
  $x = $work.Right - $pw - $m
  $y = $work.Top + [int][Math]::Round((($work.Bottom - $work.Top) - $ph) / 2)
  switch ($anchor) {
    'center' { $x = $work.Left + [int][Math]::Round((($work.Right - $work.Left) - $pw) / 2) }
    'left' { $x = $work.Left + $m }
    'topright' { $y = $work.Top + $m }
  }
  if ($y -lt ($work.Top + $m)) { $y = $work.Top + $m }
  return @{ x = $x; y = $y; w = $pw; h = $ph }
}

function Set-Geometry($entry) {
  $after = if ($entry.topmost) { $script:HWND_TOPMOST } else { $script:HWND_NOTOPMOST }
  [void][PortalNative]::SetWindowPos([IntPtr]$entry.hwnd, $after, $entry.x, $entry.y, $entry.w, $entry.h, $script:SWP_SHOWWINDOW)
}

# Settle a freshly opened window: Chromium re-applies its own z-order (and, on a slow
# first paint, its own bounds) for a few seconds after the page starts loading, so the
# declaration's geometry has to be held briefly. Two rules keep this from fighting the
# user, which is what made windows jump back to their start position:
#
#   * the moment the window is foreground AND its rect differs from what we asked for,
#     the user is dragging/resizing it: adopt their rect, remember it, stop correcting;
#   * once the user has actually used the window (it was foreground) a minimise is their
#     choice: never restore it again.
#
# The inherited "hidden" startup show state is a different beast: that collapse happens
# while the window has never been foreground, so it is still safe to undo.
# "On top" for these Chromium app windows is not reliable: Windows keeps an owned window in
# its owner's band, so a later WS_EX_TOPMOST request is silently ignored even though
# SetWindowPos reports success. What a user actually wants when they click a port is
# "bring that window to me", so on an explicit summon we also raise it to the foreground.
# A foreground lock can refuse SetForegroundWindow when the caller is not the active
# process; tapping ALT is the classic way to become eligible.
function Activate-Window($hwnd) {
  $h = [IntPtr]$hwnd
  if ([PortalNative]::IsIconic($h)) { [void][PortalNative]::ShowWindow($h, $script:SW_RESTORE) }
  [void][PortalNative]::SetForegroundWindow($h)
  Start-Sleep -Milliseconds 120
  if ([PortalNative]::GetForegroundWindow() -eq $h) { return $true }
  [PortalNative]::keybd_event(0x12, 0, 0, [IntPtr]::Zero)
  [PortalNative]::keybd_event(0x12, 0, 0x2, [IntPtr]::Zero)
  Start-Sleep -Milliseconds 40
  [void][PortalNative]::SetForegroundWindow($h)
  Start-Sleep -Milliseconds 120
  return ([PortalNative]::GetForegroundWindow() -eq $h)
}

# A Chromium app window started from a windowless parent can stay minimised no matter how
# often ShowWindow(SW_RESTORE) is called: the browser keeps re-applying the show state it
# inherited. SetWindowPlacement is authoritative - it both commands SW_SHOWNORMAL and tells
# Windows which rect to restore to - so the window comes back at our geometry instead of
# Chromium's remembered bounds. Retry a few times because the first call can land while the
# first paint is still installing the window.
function Force-Show($entry, $tries) {
  $hwnd = [IntPtr]$entry.hwnd
  $size = [System.Runtime.InteropServices.Marshal]::SizeOf([type][PortalNative+WINDOWPLACEMENT])
  for ($i = 0; $i -lt $tries; $i++) {
    if (-not [PortalNative]::IsWindow($hwnd)) { return $false }
    $placement = New-Object PortalNative+WINDOWPLACEMENT
    $placement.length = $size
    $placement.showCmd = $script:SW_SHOWNORMAL
    $rect = New-Object PortalNative+RECT
    $rect.Left = [int]$entry.x
    $rect.Top = [int]$entry.y
    $rect.Right = [int]$entry.x + [int]$entry.w
    $rect.Bottom = [int]$entry.y + [int]$entry.h
    $placement.rcNormalPosition = $rect
    [void][PortalNative]::SetWindowPlacement($hwnd, [ref]$placement)
    $after = $script:HWND_NOTOPMOST
    if ($entry.topmost) { $after = $script:HWND_TOPMOST }
    [void][PortalNative]::SetWindowPos($hwnd, $after, [int]$entry.x, [int]$entry.y, [int]$entry.w, [int]$entry.h, $script:SWP_SHOWWINDOW)
    Start-Sleep -Milliseconds 140
    if (-not [PortalNative]::IsIconic($hwnd)) { return $true }
  }
  return (-not [PortalNative]::IsIconic($hwnd))
}

function Keep-Topmost($entry, $rounds) {
  # Chromium clears the topmost bit at unpredictable moments during the first seconds
  # (first paint, favicon, network idle). This runs after the geometry has settled and
  # only ever repairs that single bit: no move, no resize, no focus, no restore.
  if (-not $entry.topmost) { return }
  $hwnd = [IntPtr]$entry.hwnd
  for ($i = 0; $i -lt $rounds; $i++) {
    if (-not [PortalNative]::IsWindow($hwnd)) { return }
    if ([PortalNative]::IsIconic($hwnd)) { return }
    $ex = [PortalNative]::GetWindowLong($hwnd, $script:GWL_EXSTYLE)
    if (($ex -band $script:WS_EX_TOPMOST) -eq 0) {
      $flags = $script:SWP_NOMOVE -bor $script:SWP_NOSIZE -bor $script:SWP_NOACTIVATE
      [void][PortalNative]::SetWindowPos($hwnd, $script:HWND_TOPMOST, 0, 0, 0, 0, $flags)
    }
    Start-Sleep -Milliseconds 400
  }
}

function Settle-Window($entry, $maxMs) {
  $hwnd = [IntPtr]$entry.hwnd
  $started = [DateTime]::UtcNow
  $stable = 0
  $everFg = $false
  $prevRect = ''
  while ((([DateTime]::UtcNow) - $started).TotalMilliseconds -lt $maxMs) {
    if (-not [PortalNative]::IsWindow($hwnd)) { return }
    if ([PortalNative]::GetForegroundWindow() -eq $hwnd) { $everFg = $true }
    if ([PortalNative]::IsIconic($hwnd)) {
      if ($everFg) { Save-Layout $entry.profile $entry.url $hwnd; return }
      [void](Force-Show $entry 2)
      Start-Sleep -Milliseconds 160
      continue
    }
    if ($entry.title) { [void][PortalNative]::SetWindowText($hwnd, [string]$entry.title) }
    $rect = New-Object PortalNative+RECT
    [void][PortalNative]::GetWindowRect($hwnd, [ref]$rect)
    $moved = -not (($rect.Left -eq $entry.x) -and ($rect.Top -eq $entry.y) -and
                   (($rect.Right - $rect.Left) -eq $entry.w) -and (($rect.Bottom - $rect.Top) -eq $entry.h))
    $rectKey = "$($rect.Left),$($rect.Top),$($rect.Right),$($rect.Bottom)"
    # Only a *settled* difference while foreground means the user placed the window there.
    # A single differing sample is just Chromium replaying its own bounds right after open,
    # and the window is normally foreground at that moment, so requiring two identical
    # samples keeps us from mistaking it for a drag and giving up on the geometry.
    if ($moved -and ([PortalNative]::GetForegroundWindow() -eq $hwnd) -and ($rectKey -eq $prevRect)) {
      $entry.x = $rect.Left
      $entry.y = $rect.Top
      $entry.w = $rect.Right - $rect.Left
      $entry.h = $rect.Bottom - $rect.Top
      Save-Layout $entry.profile $entry.url $hwnd
      Keep-Topmost $entry 12
      return
    }
    $prevRect = $rectKey
    if ($moved) {
      $stable = 0
      Set-Geometry $entry
    } else {
      $ex = [PortalNative]::GetWindowLong($hwnd, $script:GWL_EXSTYLE)
      $topOk = ((($ex -band $script:WS_EX_TOPMOST) -ne 0) -eq [bool]$entry.topmost)
      if (-not $topOk) {
        $after = $script:HWND_NOTOPMOST
        if ($entry.topmost) { $after = $script:HWND_TOPMOST }
        $flags = $script:SWP_NOMOVE -bor $script:SWP_NOSIZE -bor $script:SWP_NOACTIVATE
        [void][PortalNative]::SetWindowPos($hwnd, $after, 0, 0, 0, 0, $flags)
      } else {
        $stable++
        if ($stable -ge 6) {
          Save-Layout $entry.profile $entry.url $hwnd
          Keep-Topmost $entry 12
          return
        }
      }
    }
    Start-Sleep -Milliseconds 300
  }
  Save-Layout $entry.profile $entry.url $hwnd
  Keep-Topmost $entry 12
}

function Apply-Chrome($entry) {  $hwnd = [IntPtr]$entry.hwnd
  if ($entry.frameless) {
    $style = [PortalNative]::GetWindowLong($hwnd, $script:GWL_STYLE)
    $maskOut = $script:WS_CAPTION -bor $script:WS_THICKFRAME -bor $script:WS_SYSMENU -bor $script:WS_MINIMIZEBOX -bor $script:WS_MAXIMIZEBOX
    $stripped = $style -band (-bnot $maskOut)
    $newStyle = $stripped -bor $script:WS_POPUP
    if ($newStyle -ne $style) { [void][PortalNative]::SetWindowLong($hwnd, $script:GWL_STYLE, $newStyle) }
  }
  $after = if ($entry.topmost) { $script:HWND_TOPMOST } else { $script:HWND_NOTOPMOST }
  [void][PortalNative]::SetWindowPos($hwnd, $after, $entry.x, $entry.y, $entry.w, $entry.h, $script:SWP_FRAMECHANGED -bor $script:SWP_SHOWWINDOW)
  # Win11 rounded corners; harmless no-op on older systems.
  try {
    $pref = 2
    [void][PortalNative]::DwmSetWindowAttribute($hwnd, 33, [ref]$pref, 4)
  } catch { }
}

function Open-Window($req) {
  $key = [string]$req.key
  $marker = [string]$req.marker
  $existing = Get-Entry $key
  if ($existing) {
    # Repeated "open" calls must be invisible: this runs on every tool call, so it may
    # not steal focus, move, or resize. Only bring it back if it was minimized and make
    # sure it is still on top.
    if ([PortalNative]::IsIconic([IntPtr]$existing.hwnd)) {
      [void](Force-Show $existing 3)
    }
    if ($existing.title) { [void][PortalNative]::SetWindowText([IntPtr]$existing.hwnd, [string]$existing.title) }
    $ex = [PortalNative]::GetWindowLong([IntPtr]$existing.hwnd, $script:GWL_EXSTYLE)
    if ((($ex -band $script:WS_EX_TOPMOST) -ne 0) -ne [bool]$existing.topmost) {
      $after = if ($existing.topmost) { $script:HWND_TOPMOST } else { $script:HWND_NOTOPMOST }
      $flags = $script:SWP_NOMOVE -bor $script:SWP_NOSIZE -bor $script:SWP_NOACTIVATE
      [void][PortalNative]::SetWindowPos([IntPtr]$existing.hwnd, $after, 0, 0, 0, 0, $flags)
    }
    Save-Layout $existing.profile $existing.url ([IntPtr]$existing.hwnd)
    $raised = $false
    if ($req.activate -ne $false) { $raised = Activate-Window $existing.hwnd }
    return @{ ok = $true; key = $key; hwnd = [int64]$existing.hwnd; pid = $existing.pid; rect = @($existing.x, $existing.y, $existing.w, $existing.h); reused = $true; matched = 'key'; activated = $raised }
  }

  $width = [double]$req.w
  $height = [double]$req.h
  $anchor = if ($req.anchor) { [string]$req.anchor } else { 'right' }
  $margin = if ($null -ne $req.margin) { [double]$req.margin } else { 24 }
  $geo = Resolve-Geometry $width $height $anchor $margin

  $hwnd = [IntPtr]::Zero
  $proc = $null
  $profile = [string]$req.profile
  if (-not $profile) { throw 'missing profile dir' }
  $url = [string]$req.url
  $statePath = Join-Path $profile 'portal-window.json'

  # A window the user has already dragged/resized comes back exactly where they left it;
  # the anchor is only the first-ever placement.
  $saved = Get-SavedLayout $profile $url
  if ($saved) {
    $work = Get-WorkArea
    $savedW = [int]$saved.w
    $savedH = [int]$saved.h
    $fits = ($savedW -ge 240) -and ($savedH -ge 160) -and
            ($savedW -le (($work.Right - $work.Left))) -and ($savedH -le (($work.Bottom - $work.Top)))
    if ($fits) { $geo = @{ x = [int]$saved.x; y = [int]$saved.y; w = $savedW; h = $savedH } }
  }

  # One window per address, always: if any tracked entry already shows this URL, adopt it
  # instead of opening a second one (a service that restarts on the same port must not
  # stack windows, and two keys pointing at one port share the same window).
  foreach ($otherKey in @($script:Windows.Keys)) {
    $other = $script:Windows[$otherKey]
    if (-not $other) { continue }
    if ([string]$other.url -ne $url) { continue }
    if (-not [PortalNative]::IsWindow([IntPtr]$other.hwnd)) { $script:Windows.Remove($otherKey); continue }
    if ($otherKey -ne $key) {
      $script:Windows.Remove($otherKey)
      $other.key = $key
      $script:Windows[$key] = $other
    }
    if ([PortalNative]::IsIconic([IntPtr]$other.hwnd)) {
      [void](Force-Show $other 3)
    }
    if ($other.title) { [void][PortalNative]::SetWindowText([IntPtr]$other.hwnd, [string]$other.title) }
    # Keep the user's own placement: only re-assert the topmost bit.
    $ex = [PortalNative]::GetWindowLong([IntPtr]$other.hwnd, $script:GWL_EXSTYLE)
    if ((($ex -band $script:WS_EX_TOPMOST) -ne 0) -ne [bool]$other.topmost) {
      $after = if ($other.topmost) { $script:HWND_TOPMOST } else { $script:HWND_NOTOPMOST }
      $flags = $script:SWP_NOMOVE -bor $script:SWP_NOSIZE -bor $script:SWP_NOACTIVATE
      [void][PortalNative]::SetWindowPos([IntPtr]$other.hwnd, $after, 0, 0, 0, 0, $flags)
    }
    Save-Layout $other.profile $other.url ([IntPtr]$other.hwnd)
    $raised = $false
    if ($req.activate -ne $false) { $raised = Activate-Window $other.hwnd }
    return @{ ok = $true; key = $key; hwnd = [int64]$other.hwnd; pid = $other.pid; rect = @($other.x, $other.y, $other.w, $other.h); reused = $true; matched = 'url'; activated = $raised }
  }

  # The window outlives the relay process that opened it (users keep it open), so we
  # record which window belongs to this workbench and which URL it was opened with:
  #   - same URL (restart on the same port) -> adopt the old window, no flicker;
  #   - URL changed (auto port restart) -> close the old one and open a fresh one,
  #     otherwise it would sit on a dead port showing "not connected" forever.
  $previous = $null
  if (Test-Path $statePath) {
    try { $previous = [System.IO.File]::ReadAllText($statePath) | ConvertFrom-Json } catch { $previous = $null }
  }
  if ($previous -and $previous.hwnd) {
    $old = [IntPtr][int64]$previous.hwnd
    if ([PortalNative]::IsWindow($old)) {
      if ([string]$previous.url -eq $url) {
        $ownerPid = 0
        [void][PortalNative]::GetWindowThreadProcessId($old, [ref]$ownerPid)
        $hwnd = $old
        $proc = [pscustomobject]@{ Id = [int]$ownerPid }
      } else {
        [void][PortalNative]::PostMessage($old, $script:WM_CLOSE, [IntPtr]::Zero, [IntPtr]::Zero)
        for ($i = 0; $i -lt 20; $i++) {
          Start-Sleep -Milliseconds 100
          if (-not [PortalNative]::IsWindow($old)) { break }
        }
        if ([PortalNative]::IsWindow($old)) {
          try { Stop-Process -Id ([int]$previous.pid) -Force -ErrorAction SilentlyContinue } catch { }
        }
      }
    }
    Remove-Item $statePath -Force -ErrorAction SilentlyContinue
  }

  if ($hwnd -eq [IntPtr]::Zero) {
    $browser = [string]$req.browser
    if (-not $browser -or -not (Test-Path $browser)) { throw "browser not found: $browser" }
    # Chromium reads --window-size/--window-position in DIP, everything Win32-side is
    # physical pixels: divide by the DPI scale so the browser's own initial placement
    # already lands on our geometry instead of fighting it later.
    $dipW = [int][Math]::Round($geo.w / $script:Scale)
    $dipH = [int][Math]::Round($geo.h / $script:Scale)
    $dipX = [int][Math]::Round($geo.x / $script:Scale)
    $dipY = [int][Math]::Round($geo.y / $script:Scale)
    $edgeArgs = @(
      "--app=$url",
      "--user-data-dir=$profile",
      "--window-size=$dipW,$dipH",
      "--window-position=$dipX,$dipY",
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-sync',
      '--disable-features=msEdgeSidebarV2,msHubApps'
    )
    # Launch outside our process tree (WMI spawns under Wmiprvse): the MCP bridge and this
    # agent are killed when the session ends, and a plain child would die with that job
    # object. The window must outlive the session, so WMI is the default path and
    # Start-Process is only the fallback.
    $procId = 0
    $quoted = @($browser) + ($edgeArgs | ForEach-Object { if ($_ -match '\s') { '"' + $_ + '"' } else { $_ } })
    $cmdline = ($quoted | ForEach-Object { if ($_ -match '\s' -and $_ -notmatch '^"') { '"' + $_ + '"' } else { $_ } }) -join ' '
    try {
      # WMI children inherit a "hidden" startup show state, which Chromium then applies to
      # its first window; after a window has been closed once that state sticks and every
      # later launch comes back minimised. Ask for SW_SHOWNORMAL explicitly.
      $startup = ([wmiclass]'Win32_ProcessStartup').CreateInstance()
      $startup.ShowWindow = $script:SW_SHOWNORMAL
      $created = ([wmiclass]'Win32_Process').Create($cmdline, $profile, $startup)
      if ($created.ReturnValue -eq 0) { $procId = [int]$created.ProcessId }
    } catch { }
    if ($procId -le 0) {
      $proc = Start-Process -FilePath $browser -ArgumentList $edgeArgs -PassThru -WindowStyle Normal
      $procId = $proc.Id
    }
    for ($i = 0; $i -lt 120; $i++) {
      Start-Sleep -Milliseconds 150
      $hwnd = Find-Window $procId $marker
      if ($hwnd -ne [IntPtr]::Zero) { break }
    }
    if ($hwnd -eq [IntPtr]::Zero) {
      try { Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue } catch { }
      throw 'timed out waiting for the browser window (15s)'
    }
  }

  $ownerPid = 0
  [void][PortalNative]::GetWindowThreadProcessId($hwnd, [ref]$ownerPid)
  if ($ownerPid -le 0) { $ownerPid = $procId }
  $entry = [pscustomobject]@{
    key = $key; pid = [int]$ownerPid; hwnd = [int64]$hwnd
    x = $geo.x; y = $geo.y; w = $geo.w; h = $geo.h
    title = [string]$req.title
    topmost = ($req.topmost -ne $false)
    frameless = ($req.frameless -eq $true)
    profile = $profile; url = $url
  }
  try {
    # UTF-8 without BOM: the title is Chinese, and ConvertFrom-Json in PS 5.1 chokes on a BOM.
    $json = @{ hwnd = [int64]$hwnd; pid = [int]$ownerPid; url = $url; key = $key; title = $entry.title } | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText($statePath, $json, (New-Object System.Text.UTF8Encoding $false))
  } catch { }
  $script:Windows[$key] = $entry
  # A browser started from a windowless parent (node -> hidden PowerShell) can come up
  # SW_HIDE/SW_MINIMIZE, and a minimized window reports rect -32000 so every geometry
  # fix below silently fails. Force a normal show first, with the target geometry.
  [void](Force-Show $entry 4)
  Apply-Chrome $entry
  Start-Sleep -Milliseconds 320
  Set-Geometry $entry
  Settle-Window $entry 14000
  # Chromium can still collapse the window during the first seconds; make sure we hand back
  # a window the user can actually see, at the geometry we promised.
  [void](Force-Show $entry 4)
  Set-Geometry $entry
  # A summon from the HUD should land in front of the user; a repeated tool call (activate
  # left implicit) must not steal focus while they are typing.
  $raised = $false
  if ($req.activate -ne $false) { $raised = Activate-Window $entry.hwnd }
  return @{ ok = $true; key = $key; hwnd = $entry.hwnd; pid = $entry.pid; rect = @($entry.x, $entry.y, $entry.w, $entry.h); reused = $false; activated = $raised }
}

function Close-Window($req) {
  $key = [string]$req.key
  $entry = Get-Entry $key
  if (-not $entry) { return @{ ok = $true; key = $key; closed = $false; note = 'not-open' } }
  $hwnd = [IntPtr]$entry.hwnd
  # Closing a window the user just dragged: remember where it was so reopening from the
  # HUD lands there instead of back at the anchor.
  Save-Layout $entry.profile $entry.url $hwnd
  [void][PortalNative]::PostMessage($hwnd, $script:WM_CLOSE, [IntPtr]::Zero, [IntPtr]::Zero)
  for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 100
    if (-not [PortalNative]::IsWindow($hwnd)) { break }
  }
  if ([PortalNative]::IsWindow($hwnd)) {
    try { Stop-Process -Id $entry.pid -Force -ErrorAction SilentlyContinue } catch { }
  }
  if ($entry.profile) {
    try { Remove-Item (Join-Path $entry.profile 'portal-window.json') -Force -ErrorAction SilentlyContinue } catch { }
  }
  $script:Windows.Remove($key)
  return @{ ok = $true; key = $key; closed = $true }
}

function Invoke-Op($req) {
  $op = [string]$req.op
  switch ($op) {
    'open' { return Open-Window $req }
    'close' { return Close-Window $req }
    'focus' {
      $entry = Get-Entry ([string]$req.key)
      if (-not $entry) { return @{ ok = $false; error = 'not-open' } }
      if ([PortalNative]::IsIconic([IntPtr]$entry.hwnd)) {
        $saved = Get-SavedLayout $entry.profile $entry.url
        if ($saved) {
          $entry.x = [int]$saved.x; $entry.y = [int]$saved.y
          $entry.w = [int]$saved.w; $entry.h = [int]$saved.h
        }
        [void](Force-Show $entry 3)
      }
      [void][PortalNative]::SetForegroundWindow([IntPtr]$entry.hwnd)
      return @{ ok = $true; key = $entry.key; hwnd = $entry.hwnd }
    }
    # Bring a minimized window back without stealing foreground and without touching its
    # geometry: the user may have moved or resized it since it was opened.
    'restore' {
      $entry = Get-Entry ([string]$req.key)
      if (-not $entry) { return @{ ok = $false; error = 'not-open' } }
      $saved = Get-SavedLayout $entry.profile $entry.url
      if ($saved) {
        $entry.x = [int]$saved.x; $entry.y = [int]$saved.y
        $entry.w = [int]$saved.w; $entry.h = [int]$saved.h
      }
      if ([PortalNative]::IsIconic([IntPtr]$entry.hwnd)) {
        [void](Force-Show $entry 3)
      }
      $after = $script:HWND_NOTOPMOST
      if ($entry.topmost) { $after = $script:HWND_TOPMOST }
      $flags = $script:SWP_NOMOVE -bor $script:SWP_NOSIZE -bor $script:SWP_NOACTIVATE
      [void][PortalNative]::SetWindowPos([IntPtr]$entry.hwnd, $after, 0, 0, 0, 0, $flags)
      $rect = New-Object PortalNative+RECT
      [void][PortalNative]::GetWindowRect([IntPtr]$entry.hwnd, [ref]$rect)
      Save-Layout $entry.profile $entry.url ([IntPtr]$entry.hwnd)
      return @{ ok = $true; key = $entry.key; hwnd = $entry.hwnd; rect = @($rect.Left, $rect.Top, ($rect.Right - $rect.Left), ($rect.Bottom - $rect.Top)) }
    }
    # Cheap "is the window still there / still on top" nudge. Used by every edit-time
    # check, so it must stay silent: never move, never resize, never take focus -- the
    # user may have dragged the window somewhere on purpose.
    'ping' {
      $entry = Get-Entry ([string]$req.key)
      if (-not $entry) { return @{ ok = $true; key = [string]$req.key; alive = $false } }
      $hwnd = [IntPtr]$entry.hwnd
      $ex = [PortalNative]::GetWindowLong($hwnd, $script:GWL_EXSTYLE)
      $isTop = (($ex -band $script:WS_EX_TOPMOST) -ne 0)
      if ($isTop -ne [bool]$entry.topmost) {
        $after = if ($entry.topmost) { $script:HWND_TOPMOST } else { $script:HWND_NOTOPMOST }
        $flags = $script:SWP_NOMOVE -bor $script:SWP_NOSIZE -bor $script:SWP_NOACTIVATE
        [void][PortalNative]::SetWindowPos($hwnd, $after, 0, 0, 0, 0, $flags)
      }
      return @{ ok = $true; key = $entry.key; hwnd = $entry.hwnd; alive = $true; iconic = [PortalNative]::IsIconic($hwnd) }
    }
    'drag' {
      $entry = Get-Entry ([string]$req.key)
      if (-not $entry) { return @{ ok = $false; error = 'not-open' } }
      [void][PortalNative]::ReleaseCapture()
      [void][PortalNative]::SendMessage([IntPtr]$entry.hwnd, $script:WM_NCLBUTTONDOWN, [IntPtr]$script:HTCAPTION, [IntPtr]::Zero)
      $rect = New-Object PortalNative+RECT
      [void][PortalNative]::GetWindowRect([IntPtr]$entry.hwnd, [ref]$rect)
      $entry.x = $rect.Left; $entry.y = $rect.Top
      return @{ ok = $true; key = $entry.key; rect = @($rect.Left, $rect.Top, ($rect.Right - $rect.Left), ($rect.Bottom - $rect.Top)) }
    }
    'move' {
      $entry = Get-Entry ([string]$req.key)
      if (-not $entry) { return @{ ok = $false; error = 'not-open' } }
      if ($null -ne $req.x) { $entry.x = [int]$req.x }
      if ($null -ne $req.y) { $entry.y = [int]$req.y }
      if ($null -ne $req.w) { $entry.w = [int]$req.w }
      if ($null -ne $req.h) { $entry.h = [int]$req.h }
      # A browser started from a hidden parent can come up minimized a moment after the
      # open call; a minimized window reports rect -32000 and would swallow the placement.
      # (Only the open path does this - a late 'move' must never resurrect a window the
      # user docked on purpose; that is what the explicit 'restore' op is for.)
      if ([PortalNative]::IsIconic([IntPtr]$entry.hwnd)) {
        # allowRestore is only sent for the first corrections right after opening: the
        # browser restores its own persisted (possibly minimized) window state while the
        # page loads, so we need to undo that once. Later moves must not.
        if ($req.allowRestore -eq $true) {
          [void][PortalNative]::ShowWindow([IntPtr]$entry.hwnd, $script:SW_RESTORE)
          [void][PortalNative]::ShowWindow([IntPtr]$entry.hwnd, $script:SW_SHOWNORMAL)
          Start-Sleep -Milliseconds 200
        } else {
          return @{ ok = $true; key = $entry.key; skipped = 'iconic' }
        }
      }
      # stale = only "last word" correction: if the user is already working in the
      # window (it is foreground) and it already sits where the declaration wants it,
      # leave it exactly alone. If it is foreground but misplaced, still fix the geometry.
      if ($req.stale -eq $true -and [PortalNative]::GetForegroundWindow() -eq [IntPtr]$entry.hwnd) {
        $now = New-Object PortalNative+RECT
        [void][PortalNative]::GetWindowRect([IntPtr]$entry.hwnd, [ref]$now)
        $already = ($now.Left -eq $entry.x) -and ($now.Top -eq $entry.y) -and
                   (($now.Right - $now.Left) -eq $entry.w) -and (($now.Bottom - $now.Top) -eq $entry.h)
        if ($already) { return @{ ok = $true; key = $entry.key; skipped = 'foreground' } }
      }
      $after = if ($entry.topmost) { $script:HWND_TOPMOST } else { $script:HWND_NOTOPMOST }
      [void][PortalNative]::SetWindowPos([IntPtr]$entry.hwnd, $after, $entry.x, $entry.y, $entry.w, $entry.h, $script:SWP_SHOWWINDOW)
      return @{ ok = $true; key = $entry.key; rect = @($entry.x, $entry.y, $entry.w, $entry.h) }
    }
    'topmost' {
      $entry = Get-Entry ([string]$req.key)
      if (-not $entry) { return @{ ok = $false; error = 'not-open' } }
      $entry.topmost = ($req.on -ne $false)
      $after = if ($entry.topmost) { $script:HWND_TOPMOST } else { $script:HWND_NOTOPMOST }
      [void][PortalNative]::SetWindowPos([IntPtr]$entry.hwnd, $after, $entry.x, $entry.y, $entry.w, $entry.h, $script:SWP_SHOWWINDOW)
      return @{ ok = $true; key = $entry.key; topmost = $entry.topmost }
    }
    'state' {
      $list = @()
      foreach ($k in @($script:Windows.Keys)) {
        $entry = Get-Entry $k
        if (-not $entry) { continue }
        # The user closing the window (X / Alt+F4) is not routed through us, so prune
        # dead handles here: that is what lets "ensure" reopen a dismissed preview.
        if (-not [PortalNative]::IsWindow([IntPtr]$entry.hwnd)) {
          if ($entry.profile) {
            try { Remove-Item (Join-Path $entry.profile 'portal-window.json') -Force -ErrorAction SilentlyContinue } catch { }
          }
          $script:Windows.Remove($k)
          continue
        }
        $rect = New-Object PortalNative+RECT
        [void][PortalNative]::GetWindowRect([IntPtr]$entry.hwnd, [ref]$rect)
        # Remember where the user keeps this window so the next open comes back there.
        Save-Layout $entry.profile $entry.url ([IntPtr]$entry.hwnd)
        $list += @{ key = $entry.key; hwnd = $entry.hwnd; pid = $entry.pid; rect = @($rect.Left, $rect.Top, ($rect.Right - $rect.Left), ($rect.Bottom - $rect.Top)); topmost = $entry.topmost; iconic = [PortalNative]::IsIconic([IntPtr]$entry.hwnd) }
      }
      return @{ ok = $true; windows = $list; scale = $script:Scale; pid = $PID }
    }
    'shutdown' { return @{ ok = $true; shutdown = $true } }
    default { return @{ ok = $false; error = "unknown op: $op" } }
  }
}

# When the parent (the MCP bridge) dies, stdin hits EOF. The window outlives us (WMI
# spawns it outside the job object), so for a short grace period keep the label and the
# topmost bit in place -- but never touch geometry and never restore a minimised window:
# by the time the parent goes away the user may already be arranging their desktop.
function Drain-Placement {
  $deadline = [DateTime]::UtcNow.AddSeconds(8)
  while ([DateTime]::UtcNow -lt $deadline) {
    $alive = $false
    foreach ($entry in @($script:Windows.Values)) {
      $hwnd = [IntPtr]$entry.hwnd
      if (-not [PortalNative]::IsWindow($hwnd)) { continue }
      $alive = $true
      if ([PortalNative]::IsIconic($hwnd)) { continue }
      if ($entry.title) { [void][PortalNative]::SetWindowText($hwnd, [string]$entry.title) }
      $ex = [PortalNative]::GetWindowLong($hwnd, $script:GWL_EXSTYLE)
      $isTop = (($ex -band $script:WS_EX_TOPMOST) -ne 0)
      if ($isTop -ne [bool]$entry.topmost) {
        $after = $script:HWND_NOTOPMOST
        if ($entry.topmost) { $after = $script:HWND_TOPMOST }
        $flags = $script:SWP_NOMOVE -bor $script:SWP_NOSIZE -bor $script:SWP_NOACTIVATE
        [void][PortalNative]::SetWindowPos($hwnd, $after, 0, 0, 0, 0, $flags)
      }
      Save-Layout $entry.profile $entry.url $hwnd
    }
    if (-not $alive) { break }
    Start-Sleep -Milliseconds 700
  }
}

while ($true) {
  $line = $null
  # A closed pipe can throw instead of returning $null; either way it means the parent
  # (the MCP bridge) is gone and we must fall through to the drain below, not die here.
  try { $line = [Console]::In.ReadLine() } catch { $line = $null }
  if ($null -eq $line) { Drain-Placement; break }
  if (-not $line.Trim()) { continue }
  $req = $null
  $response = $null
  try {
    $req = $line | ConvertFrom-Json
    $response = Invoke-Op $req
  } catch {
    # If the request itself is unparsable we still need to answer on the same id,
    # otherwise the node side sits in its pending map until the timeout fires.
    $echoId = $null
    if (-not $req) {
      $match = [regex]::Match($line, '"id"\s*:\s*"([^"]*)"')
      if ($match.Success) { $echoId = $match.Groups[1].Value }
    }
    $response = @{ ok = $false; error = [string]$_.Exception.Message }
    if ($req) { $response.id = [string]$req.id; $response.op = [string]$req.op }
    elseif ($echoId) { $response.id = $echoId }
  }
  if ($req) {
    if (-not $response.ContainsKey('id')) { $response.id = [string]$req.id }
    if (-not $response.ContainsKey('op')) { $response.op = [string]$req.op }
  }
  [Console]::Out.WriteLine(($response | ConvertTo-Json -Compress -Depth 6))
  [Console]::Out.Flush()
  if ($response.ContainsKey('shutdown') -and $response.shutdown) { break }
}
