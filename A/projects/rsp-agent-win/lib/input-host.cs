// RSP/1 Windows input host — compiled fast path (optional).
// Same stdin/stdout JSON-line protocol as input-helper.ps1, but without the
// PowerShell runspace / ConvertFrom-Json overhead per event.
// Build (once, .NET Framework 4.x csc):
//   csc /nologo /optimize+ /target:exe /out:RspInputHost.exe /r:System.Web.Extensions.dll input-host.cs
// lib/input.mjs prefers this exe when present and falls back to PowerShell.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;

public static class RspInput
{
    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)]
    public struct HARDWAREINPUT { public uint uMsg; public ushort wParamL; public ushort wParamH; }
    [StructLayout(LayoutKind.Explicit)]
    public struct InputUnion { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; [FieldOffset(0)] public HARDWAREINPUT hi; }
    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT { public int type; public InputUnion u; }

    [DllImport("user32.dll", SetLastError = true)]
    public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
    [DllImport("user32.dll")]
    public static extern int GetSystemMetrics(int nIndex);
    [DllImport("user32.dll")]
    public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")]
    public static extern bool SetProcessDPIAware();
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] public static extern IntPtr GetThreadDesktop(uint tid);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
    [DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint esFlags);
    // Raise the system timer resolution so Thread.Sleep(interval) honours 1ms
    // instead of the default ~15.6ms quantum; paced mouse traces otherwise get
    // quantised to ~15.6/31/47ms steps regardless of the requested interval.
    [DllImport("winmm.dll")] public static extern uint timeBeginPeriod(uint ms);
    [DllImport("winmm.dll")] public static extern uint timeEndPeriod(uint ms);

    // S3: prevent sleep/display-off while a remote viewer is connected.
    // ES_CONTINUOUS=0x80000000 ES_SYSTEM_REQUIRED=0x1 ES_DISPLAY_REQUIRED=0x2
    public static void Power(string mode)
    {
        if (mode == "awake") SetThreadExecutionState(0x80000000u | 0x1u | 0x2u);
        else SetThreadExecutionState(0x80000000u);
    }

    const uint MOVE = 0x0001, ABSOLUTE = 0x8000, VIRTUALDESK = 0x4000;
    const uint WHEEL = 0x0800, HWHEEL = 0x1000;
    const uint KEYUP = 0x0002, UNICODE = 0x0004, EXTENDED = 0x0001;

    public static long AcceptedInputEvents;
    static int vx, vy, vw, vh, pw, ph;
    static readonly Dictionary<string, int> VK = new Dictionary<string, int>();
    static readonly HashSet<string> Ext = new HashSet<string>();

    static RspInput()
    {
        for (int i = 0; i < 26; i++) VK["Key" + (char)('A' + i)] = 0x41 + i;
        for (int i = 0; i < 10; i++) VK["Digit" + i] = 0x30 + i;
        VK["Minus"] = 0xBD; VK["Equal"] = 0xBB; VK["BracketLeft"] = 0xDB; VK["BracketRight"] = 0xDD;
        VK["Backslash"] = 0xDC; VK["Semicolon"] = 0xBA; VK["Quote"] = 0xDE; VK["Comma"] = 0xBC;
        VK["Period"] = 0xBE; VK["Slash"] = 0xBF; VK["Backquote"] = 0xC0;
        VK["Enter"] = 0x0D; VK["Tab"] = 0x09; VK["Space"] = 0x20; VK["Backspace"] = 0x08;
        VK["Escape"] = 0x1B; VK["CapsLock"] = 0x14; VK["Delete"] = 0x2E; VK["Insert"] = 0x2D;
        VK["Home"] = 0x24; VK["End"] = 0x23; VK["PageUp"] = 0x21; VK["PageDown"] = 0x22;
        VK["ArrowLeft"] = 0x25; VK["ArrowUp"] = 0x26; VK["ArrowRight"] = 0x27; VK["ArrowDown"] = 0x28;
        VK["ShiftLeft"] = 0xA0; VK["ShiftRight"] = 0xA1; VK["ControlLeft"] = 0xA2; VK["ControlRight"] = 0xA3;
        VK["AltLeft"] = 0xA4; VK["AltRight"] = 0xA5; VK["MetaLeft"] = 0x5B; VK["MetaRight"] = 0x5C;
        for (int i = 1; i <= 20; i++) VK["F" + i] = 0x6F + i;
        for (int i = 0; i < 10; i++) VK["Numpad" + i] = 0x60 + i;
        VK["NumpadDivide"] = 0x6F; VK["NumpadMultiply"] = 0x6A; VK["NumpadSubtract"] = 0x6D;
        VK["NumpadAdd"] = 0x6B; VK["NumpadEnter"] = 0x0D; VK["NumpadDecimal"] = 0x6E;
        foreach (var k in new[] { "Delete", "Insert", "Home", "End", "PageUp", "PageDown",
            "ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown", "ControlRight", "AltRight",
            "MetaLeft", "MetaRight", "NumpadDivide", "NumpadEnter" }) Ext.Add(k);
    }

    public static string Init()
    {
        try { SetProcessDpiAwarenessContext((IntPtr)(-4)); } catch { }
        try { SetProcessDPIAware(); } catch { }
        pw = GetSystemMetrics(0); ph = GetSystemMetrics(1);
        vx = GetSystemMetrics(76); vy = GetSystemMetrics(77); vw = GetSystemMetrics(78); vh = GetSystemMetrics(79);
        if (vw <= 0 || vh <= 0) { vx = 0; vy = 0; vw = pw; vh = ph; }
        return "{\"kind\":\"hello\",\"width\":" + pw + ",\"height\":" + ph +
               ",\"vx\":" + vx + ",\"vy\":" + vy + ",\"vw\":" + vw + ",\"vh\":" + vh + "}";
    }

    static INPUT MoveInput(double x, double y)
    {
        int nx = (int)Math.Round((x - vx) * 65535.0 / Math.Max(1, vw - 1));
        int ny = (int)Math.Round((y - vy) * 65535.0 / Math.Max(1, vh - 1));
        if (nx < 0) nx = 0; if (nx > 65535) nx = 65535;
        if (ny < 0) ny = 0; if (ny > 65535) ny = 65535;
        var mi = new MOUSEINPUT { dx = nx, dy = ny, mouseData = 0, dwFlags = MOVE | ABSOLUTE | VIRTUALDESK, time = 0, dwExtraInfo = IntPtr.Zero };
        return new INPUT { type = 0, u = new InputUnion { mi = mi } };
    }
    static INPUT ButtonInput(uint flag)
    {
        var mi = new MOUSEINPUT { dx = 0, dy = 0, mouseData = 0, dwFlags = flag, time = 0, dwExtraInfo = IntPtr.Zero };
        return new INPUT { type = 0, u = new InputUnion { mi = mi } };
    }
    static INPUT WheelInput(int delta, bool horizontal)
    {
        var mi = new MOUSEINPUT { dx = 0, dy = 0, mouseData = unchecked((uint)delta), dwFlags = horizontal ? HWHEEL : WHEEL, time = 0, dwExtraInfo = IntPtr.Zero };
        return new INPUT { type = 0, u = new InputUnion { mi = mi } };
    }
    static void ButtonFlags(string button, out uint down, out uint up)
    {
        if (button == "right") { down = 0x0008; up = 0x0010; }
        else if (button == "middle") { down = 0x0020; up = 0x0040; }
        else { down = 0x0002; up = 0x0004; }
    }
    static void Send(INPUT[] inputs)
    {
        if (inputs == null || inputs.Length == 0) return;
        uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
        AcceptedInputEvents += sent;
        if (sent != inputs.Length)
            throw new InvalidOperationException("SendInput accepted " + sent + "/" + inputs.Length + " events (error " + Marshal.GetLastWin32Error() + ")");
    }

    public static void Mouse(string action, double x, double y, string button, double dx, double dy)
    {
        if (action == "scroll")
        {
            var list = new List<INPUT>(3);
            if (!double.IsNaN(x) && !double.IsNaN(y)) list.Add(MoveInput(x, y));
            if (dy != 0) list.Add(WheelInput((int)dy, false));
            if (dx != 0) list.Add(WheelInput((int)dx, true));
            Send(list.ToArray());
            return;
        }
        if (action == "move") { Send(new[] { MoveInput(x, y) }); return; }
        uint d, u; ButtonFlags(button, out d, out u);
        if (action == "down") { Send(new[] { MoveInput(x, y), ButtonInput(d) }); return; }
        if (action == "up") { Send(new[] { ButtonInput(u) }); return; } // never move on release
        if (action == "click") { Send(new[] { MoveInput(x, y), ButtonInput(d), ButtonInput(u) }); return; }
    }

    public static void KeyCode(string code, bool down)
    {
        int vk; if (!VK.TryGetValue(code, out vk)) return;
        uint flags = 0;
        if (Ext.Contains(code)) flags |= EXTENDED;
        if (!down) flags |= KEYUP;
        var ki = new KEYBDINPUT { wVk = (ushort)vk, wScan = 0, dwFlags = flags, time = 0, dwExtraInfo = IntPtr.Zero };
        Send(new[] { new INPUT { type = 1, u = new InputUnion { ki = ki } } });
    }

    static INPUT UnicodeInput(char c, bool up)
    {
        uint flags = UNICODE; if (up) flags |= KEYUP;
        var ki = new KEYBDINPUT { wVk = 0, wScan = c, dwFlags = flags, time = 0, dwExtraInfo = IntPtr.Zero };
        return new INPUT { type = 1, u = new InputUnion { ki = ki } };
    }
    public static void Text(string s)
    {
        if (string.IsNullOrEmpty(s)) return;
        var list = new List<INPUT>(s.Length * 2);
        foreach (char c in s) { list.Add(UnicodeInput(c, false)); list.Add(UnicodeInput(c, true)); }
        Send(list.ToArray());
    }
}

public static class Program
{
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();

    static double D(Dictionary<string, object> o, string k, double def)
    {
        object v; if (!o.TryGetValue(k, out v) || v == null) return def;
        return Convert.ToDouble(v);
    }
    static string S(Dictionary<string, object> o, string k)
    {
        object v; if (!o.TryGetValue(k, out v) || v == null) return null;
        return Convert.ToString(v);
    }

    static string Dispatch(Dictionary<string, object> ev, int moveIntervalMs = 0)
    {
        string cmd = S(ev, "cmd");
        if (cmd == "batch") {
            object raw;
            if (!ev.TryGetValue("events", out raw)) throw new Exception("missing batch events");
            var items = raw as System.Collections.IList;
            if (items == null || items.Count < 1 || items.Count > 64) throw new Exception("bad batch size");
            int interval = (int)D(ev, "moveIntervalMs", 0);
            if (interval < 0 || interval > 100) throw new Exception("bad batch move interval");
            foreach (var value in items) {
                var item = value as Dictionary<string, object>;
                if (item == null || S(item, "cmd") == "batch" || S(item, "cmd") == "quality") throw new Exception("bad batch item");
            }
            long processed = 0;
            long acceptedBefore = RspInput.AcceptedInputEvents;
            foreach (var value in items) {
                var item = (Dictionary<string, object>)value;
                Dispatch(item, interval);
                processed++;
                if (S(item, "cmd") == "mouse" && S(item, "action") == "move" && interval > 0) System.Threading.Thread.Sleep(interval);
            }
            return "{\"kind\":\"batch\",\"processed\":" + processed + ",\"acceptedInputs\":" + (RspInput.AcceptedInputEvents - acceptedBefore) + "}";
        }
        if (cmd == "mouse")
        {
            string action = S(ev, "action");
            string btn = S(ev, "button"); if (string.IsNullOrEmpty(btn)) btn = "left";
            if (action == "scroll") RspInput.Mouse(action, D(ev, "x", double.NaN), D(ev, "y", double.NaN), btn, D(ev, "dx", 0), D(ev, "dy", 0));
            else RspInput.Mouse(action, D(ev, "x", 0), D(ev, "y", 0), btn, 0, 0);
        }
        else if (cmd == "key") RspInput.KeyCode(S(ev, "code"), S(ev, "action") == "down");
        else if (cmd == "text") RspInput.Text(S(ev, "text"));
        else if (cmd == "screen") return RspInput.Init(); // re-emit hello so geometry refresh lands
        else if (cmd == "power") RspInput.Power(S(ev, "mode"));
        else if (cmd == "ping") { }
        else throw new Exception("unknown cmd");
        return null;
    }

    public static int Main()
    {
        Json.MaxJsonLength = 8 * 1024 * 1024;
        uint timerResult = RspInput.timeBeginPeriod(1);
        var utf8 = new UTF8Encoding(false);
        var inp = new StreamReader(Console.OpenStandardInput(), utf8);
        var outp = new StreamWriter(Console.OpenStandardOutput(), utf8);
        outp.AutoFlush = true;
        outp.WriteLine(RspInput.Init());
        string line;
        while ((line = inp.ReadLine()) != null)
        {
            if (line.Length == 0) continue;
            long id = -1; bool ok = true; string extra = null; string error = null;
            var sw = Stopwatch.StartNew();
            try
            {
                var ev = Json.Deserialize<Dictionary<string, object>>(line);
                object idv; if (ev.TryGetValue("id", out idv) && idv != null) id = Convert.ToInt64(idv);
                extra = Dispatch(ev);
            }
            catch (Exception ex) { ok = false; error = ex.Message; Console.Error.WriteLine("[dbg] dispatch err: " + ex); }
            sw.Stop();
            long us = (long)Math.Round(sw.Elapsed.TotalMilliseconds * 1000.0);
            if (extra != null) outp.WriteLine(extra);
            string batch = extra != null && extra.StartsWith("{\"kind\":\"batch\"") ? extra : null;
            string batchField = batch == null ? "" : ",\"batch\":" + batch;
            string errorField = error == null ? "" : ",\"error\":\"" + error.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"";
            outp.WriteLine("{\"id\":" + (id < 0 ? "null" : id.ToString()) + ",\"ok\":" + (ok ? "true" : "false") + ",\"us\":" + us + batchField + errorField + "}");
        }
        if (timerResult == 0) RspInput.timeEndPeriod(1);
        return 0;
    }
}
