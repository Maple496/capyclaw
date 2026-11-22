# Glass-to-glass test pattern: a topmost borderless 1920x1080 window at (0,0) that
# paints the current wall-clock (ms since -Epoch) as 32 big binary blocks (MSB first,
# 60px each), a click-toggle square at (1400,600)-(1800,1000), and a sweeping bar.
# A benchmark decodes received screen frames and reads the blocks to recover the
# exact display timestamp -> true capture->encode->transport latency.
param([long]$Epoch = 0)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$src = @"
using System;
using System.Drawing;
using System.Windows.Forms;
using System.Runtime.InteropServices;
public class PatternForm : Form {
  [DllImport("winmm.dll")] static extern uint timeBeginPeriod(uint p);
  long epoch; bool toggle; Timer timer; long paints; long lastReport;
  // cached GDI resources: per-paint Font/brush creation was costing ~40ms/paint
  readonly SolidBrush white = new SolidBrush(Color.White);
  readonly SolidBrush black = new SolidBrush(Color.Black);
  readonly SolidBrush lime = new SolidBrush(Color.Lime);
  readonly SolidBrush yellow = new SolidBrush(Color.Yellow);
  readonly Font font = new Font("Consolas", 28);
  public PatternForm(long epoch) {
    this.epoch = epoch;
    timeBeginPeriod(1); // 1ms timer resolution so WM_TIMER ticks stay crisp under load
    FormBorderStyle = FormBorderStyle.None;
    TopMost = true; StartPosition = FormStartPosition.Manual;
    Bounds = new Rectangle(0, 0, 1920, 1080);
    BackColor = Color.Black; ShowInTaskbar = false; DoubleBuffered = true;
    timer = new Timer(); timer.Interval = 8; timer.Tick += (s, e) => {
      long now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - epoch;
      int barX = (int)((now % 1000) * 1920 / 1000);
      // invalidate only what changes: timestamp strip + sweeping bar corridor
      Invalidate(new Rectangle(0, 0, 1920, 170));
      Invalidate(new Rectangle(Math.Max(0, barX - 80), 198, 200, 884));
    }; timer.Start();
    MouseClick += (s, e) => { toggle = !toggle; Invalidate(new Rectangle(1400, 600, 400, 400)); };
  }
  protected override void OnPaint(PaintEventArgs e) {
    var g = e.Graphics;
    long now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - epoch;
    paints++;
    if (now - lastReport >= 1000) { Console.WriteLine("paints/s=" + paints + " t=" + now); paints = 0; lastReport = now; }
    for (int i = 0; i < 32; i++) {
      int bit = (int)((now >> (31 - i)) & 1);
      g.FillRectangle(bit == 1 ? white : black, i * 60, 0, 60, 120);
    }
    g.FillRectangle(toggle ? white : black, 1400, 600, 400, 400);
    int x = (int)((now % 1000) * 1920 / 1000);
    g.FillRectangle(lime, x, 200, 24, 880);
    g.DrawString(now.ToString(), font, yellow, 10, 140);
  }
}
"@
Add-Type -TypeDefinition $src -ReferencedAssemblies System.Windows.Forms, System.Drawing
# System DPI is 200% on this 4K box; without DPI awareness WinForms coords are logical
# and the OS scales the window 2x, breaking pixel-exact benchmark reads. Go DPI-aware
# so Bounds/paint are in PHYSICAL pixels (window = top-left 1920x1080 of 3840x2160).
Add-Type -Name NativeDpi -Namespace Rsp -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();'
[Rsp.NativeDpi]::SetProcessDPIAware() | Out-Null
$form = New-Object PatternForm($Epoch)
try { $proc = Get-Process -Id $PID; $proc.PriorityClass = 'High' } catch {}
[System.Windows.Forms.Application]::Run($form)