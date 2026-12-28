// Windows persistent/inline Win32 C# helper (strict C# 5 for .NET Framework csc.exe)
// Uses SetProcessDpiAwarenessContext(PER_MONITOR_AWARE_V2) with safe fallback to SetProcessDPIAware()
// so multi-monitor mixed-DPI setups report accurate physical window rects and coordinates.

export const WIN_CS_SRC = `
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

public class HpWinPortal {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, int dx, int dy, uint data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr extra);
  [DllImport("user32.dll")] public static extern bool GetCursorInfo(ref CURSORINFO pci);
  [DllImport("user32.dll")] public static extern bool DrawIcon(IntPtr hDC, int X, int Y, IntPtr hIcon);
  [DllImport("user32.dll")] public static extern bool GetIconInfo(IntPtr hIcon, out ICONINFO piconinfo);
  [DllImport("gdi32.dll")] public static extern bool DeleteObject(IntPtr hObject);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out int val, int size);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);
  [DllImport("kernel32.dll", CharSet=CharSet.Auto)] public static extern bool Process32First(IntPtr hSnapshot, ref PROCESSENTRY32 lppe);
  [DllImport("kernel32.dll", CharSet=CharSet.Auto)] public static extern bool Process32Next(IntPtr hSnapshot, ref PROCESSENTRY32 lppe);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr hObject);

  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] public struct CURSORINFO { public int cbSize; public int flags; public IntPtr hCursor; public POINT ptScreenPos; }
  [StructLayout(LayoutKind.Sequential)] public struct ICONINFO { public bool fIcon; public int xHotspot; public int yHotspot; public IntPtr hbmMask; public IntPtr hbmColor; }
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Auto)]
  public struct PROCESSENTRY32 {
    public uint dwSize;
    public uint cntUsage;
    public uint th32ProcessID;
    public IntPtr th32DefaultHeapID;
    public uint th32ModuleID;
    public uint cntThreads;
    public uint th32ParentProcessID;
    public int pcPriClassBase;
    public uint dwFlags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=260)]
    public string szExeFile;
  }

  static bool _dpiInitialized = false;
  static void EnsureDpiAware() {
    if (_dpiInitialized) return;
    _dpiInitialized = true;
    try {
      // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = (IntPtr)(-4)
      if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return;
    } catch {}
    try { SetProcessDPIAware(); } catch {}
  }

  static ImageCodecInfo _jpgCodec = null;
  static ImageCodecInfo GetJpgCodec() {
    if (_jpgCodec != null) return _jpgCodec;
    ImageCodecInfo[] enc = ImageCodecInfo.GetImageEncoders();
    _jpgCodec = enc[0];
    foreach (var c in enc) if (c.MimeType == "image/jpeg") { _jpgCodec = c; break; }
    return _jpgCodec;
  }

  static string JsonEsc(string s) {
    if (s == null) return "";
    return s.Replace("\\\\", "\\\\\\\\").Replace("\\"", "\\\\\\"").Replace("\\r", " ").Replace("\\n", " ");
  }

  static bool IsXServerProc(string proc) {
    if (proc == null) return false;
    string p = proc.ToLowerInvariant();
    return p.Contains("vcxsrv") || p.Contains("x410") || p.Contains("xming") || p.Contains("xwin") || p.Contains("mobaxterm") || p.Contains("msrdc") || p.Contains("wslg");
  }

  static bool LooksAllBlack(Bitmap bmp) {
    int w = bmp.Width, h = bmp.Height;
    if (w < 8 || h < 8) return true;
    int stepX = Math.Max(1, w / 5);
    int stepY = Math.Max(1, h / 5);
    for (int y = stepY; y < h - 2; y += stepY) {
      for (int x = stepX; x < w - 2; x += stepX) {
        Color c = bmp.GetPixel(x, y);
        if (c.R > 4 || c.G > 4 || c.B > 4) return false;
      }
    }
    return true;
  }

  static Bitmap ScaleDownIfNeeded(Bitmap src, int maxDim) {
    if (maxDim <= 0 || (src.Width <= maxDim && src.Height <= maxDim)) return src;
    double scale = Math.Min((double)maxDim / src.Width, (double)maxDim / src.Height);
    int tw = Math.Max(1, (int)Math.Round(src.Width * scale));
    int th = Math.Max(1, (int)Math.Round(src.Height * scale));
    var dst = new Bitmap(tw, th);
    using (var g = Graphics.FromImage(dst)) {
      g.InterpolationMode = InterpolationMode.Bilinear;
      g.DrawImage(src, 0, 0, tw, th);
    }
    src.Dispose();
    return dst;
  }

  public static string DumpWindows() {
    EnsureDpiAware();
    var sb = new StringBuilder("[");
    bool first = true;
    Screen[] screens = Screen.AllScreens;
    for (int i = 0; i < screens.Length; i++) {
      Rectangle b = screens[i].Bounds;
      string title = screens.Length > 1
        ? string.Format("屏幕 {0} ({1}x{2})", i + 1, b.Width, b.Height)
        : string.Format("主屏幕 ({0}x{1})", b.Width, b.Height);
      if (!first) sb.Append(",");
      first = false;
      sb.AppendFormat(
        "{{\\"id\\":\\"screen:{0}\\",\\"appName\\":\\"Windows 桌面\\",\\"title\\":\\"{1}\\",\\"isScreen\\":true,\\"displayIndex\\":{0},\\"bounds\\":{{\\"x\\":{2},\\"y\\":{3},\\"width\\":{4},\\"height\\":{5}}}}}",
        i, JsonEsc(title), b.X, b.Y, b.Width, b.Height
      );
    }
    EnumWindows((h, _) => {
      if (!IsWindowVisible(h) || IsIconic(h)) return true;
      int cloaked = 0;
      if (DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0) return true;
      int len = GetWindowTextLength(h);
      if (len <= 0) return true;
      var title = new StringBuilder(len + 1);
      GetWindowText(h, title, title.Capacity);
      RECT r;
      if (!GetWindowRect(h, out r)) return true;
      int w = r.Right - r.Left, ht = r.Bottom - r.Top;
      if (w < 80 || ht < 60) return true;
      uint pid; GetWindowThreadProcessId(h, out pid);
      string proc = "";
      try { proc = Process.GetProcessById((int)pid).ProcessName; } catch {}
      if (!first) sb.Append(",");
      first = false;
      sb.AppendFormat("{{\\"id\\":\\"{0}\\",\\"appName\\":\\"{1}\\",\\"title\\":\\"{2}\\",\\"pid\\":{3},\\"bounds\\":{{\\"x\\":{4},\\"y\\":{5},\\"width\\":{6},\\"height\\":{7}}}}}",
        h.ToInt64(), JsonEsc(proc), JsonEsc(title.ToString()), pid, r.Left, r.Top, w, ht);
      return true;
    }, IntPtr.Zero);
    sb.Append("]");
    return sb.ToString();
  }

  public static string DumpProcesses() {
    var sb = new StringBuilder("[");
    bool first = true;
    IntPtr snap = CreateToolhelp32Snapshot(2, 0);
    if (snap != IntPtr.Zero && snap.ToInt64() != -1) {
      try {
        var pe = new PROCESSENTRY32();
        pe.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
        if (Process32First(snap, ref pe)) {
          do {
            if (!first) sb.Append(",");
            first = false;
            sb.AppendFormat("{{\\"pid\\":{0},\\"ppid\\":{1},\\"name\\":\\"{2}\\"}}",
              pe.th32ProcessID, pe.th32ParentProcessID, JsonEsc(pe.szExeFile));
          } while (Process32Next(snap, ref pe));
        }
      } finally {
        CloseHandle(snap);
      }
    }
    sb.Append("]");
    return sb.ToString();
  }

  public static string CaptureWindow(string target, string outPath, int maxDim, long quality, bool showCursor) {
    EnsureDpiAware();
    Bitmap bmp = null;
    Rectangle srcBounds = SystemInformation.VirtualScreen;
    if (target.StartsWith("screen:")) {
      int idx = 0;
      int.TryParse(target.Substring(7), out idx);
      Screen[] screens = Screen.AllScreens;
      srcBounds = (idx >= 0 && idx < screens.Length) ? screens[idx].Bounds : Screen.PrimaryScreen.Bounds;
      if (srcBounds.Width <= 0 || srcBounds.Height <= 0) srcBounds = Screen.PrimaryScreen.Bounds;
      bmp = new Bitmap(srcBounds.Width, srcBounds.Height);
      using (var g = Graphics.FromImage(bmp)) { g.CopyFromScreen(srcBounds.Left, srcBounds.Top, 0, 0, srcBounds.Size); }
    } else {
      long hwndVal = 0;
      long.TryParse(target, out hwndVal);
      if (hwndVal > 0) {
        IntPtr hwnd = new IntPtr(hwndVal);
        RECT r;
        if (!GetWindowRect(hwnd, out r)) throw new Exception("window gone");
        int w = Math.Max(1, r.Right - r.Left);
        int h = Math.Max(1, r.Bottom - r.Top);
        srcBounds = new Rectangle(r.Left, r.Top, w, h);
        uint pid; GetWindowThreadProcessId(hwnd, out pid);
        string proc = "";
        try { proc = Process.GetProcessById((int)pid).ProcessName; } catch {}
        bool xSrv = IsXServerProc(proc);
        bmp = new Bitmap(w, h);
        using (var g = Graphics.FromImage(bmp)) {
          bool ok = false;
          if (!xSrv) {
            IntPtr hdc = g.GetHdc();
            ok = PrintWindow(hwnd, hdc, 2);
            g.ReleaseHdc(hdc);
          }
          if (!ok || LooksAllBlack(bmp)) {
            g.CopyFromScreen(r.Left, r.Top, 0, 0, new Size(w, h));
          }
        }
      } else {
        bmp = new Bitmap(srcBounds.Width, srcBounds.Height);
        using (var g = Graphics.FromImage(bmp)) { g.CopyFromScreen(srcBounds.Left, srcBounds.Top, 0, 0, srcBounds.Size); }
      }
    }

    var ci = new CURSORINFO();
    ci.cbSize = Marshal.SizeOf(typeof(CURSORINFO));
    double cnx = 0.5, cny = 0.5;
    int cvis = 0;
    if (GetCursorInfo(ref ci) && (ci.flags & 1) != 0) {
      int cx = ci.ptScreenPos.X - srcBounds.Left;
      int cy = ci.ptScreenPos.Y - srcBounds.Top;
      if (cx >= 0 && cx <= srcBounds.Width && cy >= 0 && cy <= srcBounds.Height) {
        cnx = Math.Max(0.0, Math.Min(1.0, (double)cx / Math.Max(1, srcBounds.Width)));
        cny = Math.Max(0.0, Math.Min(1.0, (double)cy / Math.Max(1, srcBounds.Height)));
        cvis = 1;
        if (showCursor) {
          int hx = 0, hy = 0;
          ICONINFO ii;
          if (GetIconInfo(ci.hCursor, out ii)) {
            hx = ii.xHotspot; hy = ii.yHotspot;
            if (ii.hbmMask != IntPtr.Zero) DeleteObject(ii.hbmMask);
            if (ii.hbmColor != IntPtr.Zero) DeleteObject(ii.hbmColor);
          }
          using (var g = Graphics.FromImage(bmp)) {
            IntPtr hdc = g.GetHdc();
            DrawIcon(hdc, cx - hx, cy - hy, ci.hCursor);
            g.ReleaseHdc(hdc);
          }
        }
      }
    }

    bmp = ScaleDownIfNeeded(bmp, maxDim);
    long q = Math.Max(35L, Math.Min(95L, quality));
    var ep = new EncoderParameters(1);
    ep.Param[0] = new EncoderParameter(Encoder.Quality, q);
    if (outPath == "-") {
      using (var ms = new MemoryStream()) {
        bmp.Save(ms, GetJpgCodec(), ep);
        string dims = string.Format(System.Globalization.CultureInfo.InvariantCulture, "dims:{0}x{1}|bounds:{2},{3},{4},{5}|cursor:{6:F4},{7:F4},{8}|b64:", bmp.Width, bmp.Height, srcBounds.Left, srcBounds.Top, Math.Max(1, srcBounds.Width), Math.Max(1, srcBounds.Height), cnx, cny, cvis);
        bmp.Dispose();
        return dims + Convert.ToBase64String(ms.ToArray());
      }
    } else {
      bmp.Save(outPath, GetJpgCodec(), ep);
      string dims = string.Format(System.Globalization.CultureInfo.InvariantCulture, "dims:{0}x{1}|bounds:{2},{3},{4},{5}|cursor:{6:F4},{7:F4},{8}", bmp.Width, bmp.Height, srcBounds.Left, srcBounds.Top, Math.Max(1, srcBounds.Width), Math.Max(1, srcBounds.Height), cnx, cny, cvis);
      bmp.Dispose();
      return dims;
    }
  }

  public static void SendMouse(int x, int y, string btn, string action, long hwndVal) {
    EnsureDpiAware();
    if (hwndVal > 0 && action != "move" && action != "drag") SetForegroundWindow(new IntPtr(hwndVal));
    SetCursorPos(x, y);
    if (action == "move" || action == "drag") return;
    uint downF = btn == "right" ? 0x0008u : btn == "middle" ? 0x0020u : 0x0002u;
    uint upF = btn == "right" ? 0x0010u : btn == "middle" ? 0x0040u : 0x0004u;
    if (action == "down") {
      mouse_event(downF, 0, 0, 0, UIntPtr.Zero);
      return;
    }
    if (action == "up") {
      mouse_event(upF, 0, 0, 0, UIntPtr.Zero);
      return;
    }
    int count = 1;
    int.TryParse(action, out count);
    for (int i = 0; i < Math.Max(1, count); i++) {
      mouse_event(downF, 0, 0, 0, UIntPtr.Zero);
      mouse_event(upF, 0, 0, 0, UIntPtr.Zero);
    }
  }

  public static void SendWheel(int dy, int dx, int x, int y, long hwndVal) {
    EnsureDpiAware();
    if (hwndVal > 0) SetForegroundWindow(new IntPtr(hwndVal));
    if (x != int.MinValue && y != int.MinValue) SetCursorPos(x, y);
    if (dy != 0) mouse_event(0x0800u, 0, 0, unchecked((uint)(-dy)), UIntPtr.Zero);
    if (dx != 0) mouse_event(0x1000u, 0, 0, unchecked((uint)(dx)), UIntPtr.Zero);
  }

  public static void SendTextB64(string b64, long hwndVal) {
    if (hwndVal > 0) SetForegroundWindow(new IntPtr(hwndVal));
    string raw = Encoding.UTF8.GetString(Convert.FromBase64String(b64));
    var sb = new StringBuilder();
    foreach (char ch in raw) {
      if (ch == '+' || ch == '^' || ch == '%' || ch == '~' || ch == '(' || ch == ')' || ch == '{' || ch == '}' || ch == '[' || ch == ']') {
        sb.Append('{').Append(ch).Append('}');
      } else {
        sb.Append(ch);
      }
    }
    SendKeys.SendWait(sb.ToString());
  }

  static byte ResolveVk(string keyName) {
    if (string.IsNullOrEmpty(keyName)) return 0;
    if (keyName == "Enter" || keyName == "Return") return 0x0D;
    if (keyName == "Tab") return 0x09;
    if (keyName == "Backspace") return 0x08;
    if (keyName == "Escape") return 0x1B;
    if (keyName == "Space" || keyName == " ") return 0x20;
    if (keyName == "Delete") return 0x2E;
    if (keyName == "Home") return 0x24;
    if (keyName == "End") return 0x23;
    if (keyName == "PageUp") return 0x21;
    if (keyName == "PageDown") return 0x22;
    if (keyName == "ArrowLeft") return 0x25;
    if (keyName == "ArrowUp") return 0x26;
    if (keyName == "ArrowRight") return 0x27;
    if (keyName == "ArrowDown") return 0x28;
    if (keyName == "Meta" || keyName == "Command") return 0x5B;
    if (keyName == "Control" || keyName == "Ctrl") return 0x11;
    if (keyName == "Alt" || keyName == "Option") return 0x12;
    if (keyName == "Shift") return 0x10;
    if (keyName.StartsWith("F") && keyName.Length <= 3) {
      int fn = 0;
      if (int.TryParse(keyName.Substring(1), out fn) && fn >= 1 && fn <= 12) return (byte)(0x70 + fn - 1);
    }
    if (keyName.Length == 1) {
      char c = char.ToUpperInvariant(keyName[0]);
      if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) return (byte)c;
    }
    return 0;
  }

  public static void SendKey(string keyName, long hwndVal, string modsCsv, string phase) {
    if (hwndVal > 0) SetForegroundWindow(new IntPtr(hwndVal));
    var modList = new List<byte>();
    if (!string.IsNullOrEmpty(modsCsv)) {
      foreach (string m in modsCsv.Split(',')) {
        string ml = m.Trim().ToLowerInvariant();
        if (ml == "meta" || ml == "cmd" || ml == "command" || ml == "win") modList.Add(0x5B);
        else if (ml == "ctrl" || ml == "control") modList.Add(0x11);
        else if (ml == "alt" || ml == "option") modList.Add(0x12);
        else if (ml == "shift") modList.Add(0x10);
      }
    }
    byte vk = ResolveVk(keyName);
    if (vk == 0 && modList.Count == 0 && keyName.Length == 1) {
      SendTextB64(Convert.ToBase64String(Encoding.UTF8.GetBytes(keyName)), hwndVal);
      return;
    }
    if (vk == 0) return;
    if (phase == "down") {
      keybd_event(vk, 0, 0, UIntPtr.Zero);
      return;
    }
    if (phase == "up") {
      keybd_event(vk, 0, 2, UIntPtr.Zero);
      return;
    }
    for (int i = 0; i < modList.Count; i++) keybd_event(modList[i], 0, 0, UIntPtr.Zero);
    keybd_event(vk, 0, 0, UIntPtr.Zero);
    keybd_event(vk, 0, 2, UIntPtr.Zero);
    for (int i = modList.Count - 1; i >= 0; i--) keybd_event(modList[i], 0, 2, UIntPtr.Zero);
  }

  public static string HandleClipboard(string action, string b64) {
    if (action == "get") {
      string txt = "";
      try { if (Clipboard.ContainsText()) txt = Clipboard.GetText(); } catch {}
      return Convert.ToBase64String(Encoding.UTF8.GetBytes(txt));
    }
    if (action == "set") {
      string txt = Encoding.UTF8.GetString(Convert.FromBase64String(b64 ?? ""));
      try { Clipboard.SetText(txt); } catch {}
      return "ok";
    }
    return "";
  }

  public static int Run(string[] args, StringBuilder outBuf) {
    if (args.Length == 0) return 1;
    string cmd = args[0];
    if (cmd == "list") { outBuf.Append(DumpWindows()); return 0; }
    if (cmd == "ps") { outBuf.Append(DumpProcesses()); return 0; }
    if (cmd == "capture" && args.Length >= 3) {
      int maxDim = args.Length >= 4 ? int.Parse(args[3]) : 1600;
      long quality = args.Length >= 5 ? long.Parse(args[4]) : 72L;
      bool showCursor = args.Length >= 6 ? args[5] != "0" : true;
      outBuf.Append(CaptureWindow(args[1], args[2], maxDim, quality, showCursor));
      return 0;
    }
    if (cmd == "click" && args.Length >= 5) {
      long hwnd = args.Length >= 6 ? long.Parse(args[5]) : 0;
      SendMouse(int.Parse(args[1]), int.Parse(args[2]), args[3], args[4], hwnd);
      return 0;
    }
    if (cmd == "wheel" && args.Length >= 2) {
      int dy = int.Parse(args[1]);
      int dx = args.Length >= 3 ? int.Parse(args[2]) : 0;
      int x = args.Length >= 4 ? int.Parse(args[3]) : int.MinValue;
      int y = args.Length >= 5 ? int.Parse(args[4]) : int.MinValue;
      long hwnd = args.Length >= 6 ? long.Parse(args[5]) : 0;
      SendWheel(dy, dx, x, y, hwnd);
      return 0;
    }
    if (cmd == "text" && args.Length >= 2) {
      long hwnd = args.Length >= 3 ? long.Parse(args[2]) : 0;
      SendTextB64(args[1], hwnd);
      return 0;
    }
    if (cmd == "key" && args.Length >= 2) {
      long hwnd = args.Length >= 3 ? long.Parse(args[2]) : 0;
      string mods = args.Length >= 4 ? args[3] : "";
      string phase = args.Length >= 5 ? args[4] : "press";
      SendKey(args[1], hwnd, mods, phase);
      return 0;
    }
    if (cmd == "clipboard" && args.Length >= 2) {
      outBuf.Append(HandleClipboard(args[1], args.Length >= 3 ? args[2] : ""));
      return 0;
    }
    return 1;
  }

  [STAThread]
  public static int Main(string[] args) {
    Console.OutputEncoding = Encoding.UTF8;
    Console.InputEncoding = Encoding.UTF8;
    if (args.Length >= 1 && args[0] == "serve") {
      string line;
      while ((line = Console.In.ReadLine()) != null) {
        if (line.Length == 0) continue;
        string[] parts = line.Split('\\t');
        var dec = new string[parts.Length];
        for (int i = 0; i < parts.Length; i++) {
          dec[i] = Encoding.UTF8.GetString(Convert.FromBase64String(parts[i]));
        }
        var outBuf = new StringBuilder();
        int code = 1;
        string err = "";
        try {
          code = Run(dec, outBuf);
        } catch (Exception ex) {
          code = 1;
          err = ex.Message;
        }
        string outB64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(outBuf.ToString()));
        string errB64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(err));
        Console.WriteLine(string.Format("{0}\\t{1}\\t{2}", code, outB64, errB64));
        Console.Out.Flush();
      }
      return 0;
    }
    var sb = new StringBuilder();
    int rc = Run(args, sb);
    if (sb.Length > 0) Console.Write(sb.ToString());
    return rc;
  }
}
`;

export function buildWin32InlinePs(args: string[]): string {
  const escArgs = args.map((a) => "'" + a.replace(/'/g, "''") + "'").join(", ");
  return `
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @"
${WIN_CS_SRC.replace(/@"/g, "@ '").replace(/"@/g, "\" @")}
"@ -ReferencedAssemblies System.Drawing,System.Windows.Forms
[Environment]::ExitCode = [HpWinPortal]::Main([string[]]@(${escArgs}))
`;
}
