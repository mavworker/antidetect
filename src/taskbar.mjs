import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { DATA_ROOT } from './runtime-env.mjs';

const HELPER_EXE = path.join(DATA_ROOT, 'taskbar-badge.exe');
let compilePromise = null;

function badgeFromName(profileName, fallbackIndex = '') {
  const s = String(profileName ?? '').trim();
  if (!s) return String(fallbackIndex || '#').slice(0, 3);
  const tailNum = /(\d{1,3})$/.exec(s);
  if (tailNum) return tailNum[1];
  return s.slice(0, 2).toUpperCase();
}

const HELPER_CS = `
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Text;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class Program {
  [StructLayout(LayoutKind.Sequential, Pack = 4)]
  public struct PROPERTYKEY {
    public Guid fmtid;
    public uint pid;
  }

  [StructLayout(LayoutKind.Explicit, Size = 24)]
  public struct PROPVARIANT {
    [FieldOffset(0)] public ushort vt;
    [FieldOffset(8)] public IntPtr ptr;
  }

  [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IPropertyStore {
    [PreserveSig] int GetCount(out uint cProps);
    [PreserveSig] int GetAt(uint iProp, out PROPERTYKEY pkey);
    [PreserveSig] int GetValue(ref PROPERTYKEY key, out PROPVARIANT pv);
    [PreserveSig] int SetValue(ref PROPERTYKEY key, ref PROPVARIANT pv);
    [PreserveSig] int Commit();
  }

  [ComImport, Guid("56FDF342-FD6D-11d0-958A-006097C9A090"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface ITaskbarList {
    [PreserveSig] int HrInit();
    [PreserveSig] int AddTab(IntPtr hwnd);
    [PreserveSig] int DeleteTab(IntPtr hwnd);
    [PreserveSig] int ActivateTab(IntPtr hwnd);
    [PreserveSig] int SetActiveAlt(IntPtr hwnd);
  }

  [ComImport, Guid("56FDF344-FD6D-11d0-958A-006097C9A090")]
  public class TaskbarListClass {}

  [DllImport("shell32.dll")]
  public static extern int SHGetPropertyStoreForWindow(IntPtr hwnd, ref Guid iid, out IPropertyStore propStore);

  [DllImport("user32.dll")]
  public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

  [DllImport("user32.dll")]
  public static extern bool IsWindowVisible(IntPtr hWnd);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

  [DllImport("user32.dll")]
  public static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

  private static IntPtr CreateAppShieldIcon() {
    using (Bitmap bmp = new Bitmap(64, 64))
    using (Graphics gr = Graphics.FromImage(bmp)) {
      gr.SmoothingMode = SmoothingMode.AntiAlias;
      gr.Clear(Color.Transparent);

      // Dark rounded square background
      using (GraphicsPath bg = new GraphicsPath()) {
        int rad = 16;
        bg.AddArc(2, 2, rad, rad, 180, 90);
        bg.AddArc(62 - rad, 2, rad, rad, 270, 90);
        bg.AddArc(62 - rad, 62 - rad, rad, rad, 0, 90);
        bg.AddArc(2, 62 - rad, rad, rad, 90, 90);
        bg.CloseFigure();
        using (SolidBrush br = new SolidBrush(Color.FromArgb(255, 13, 17, 23))) {
          gr.FillPath(br, bg);
        }
      }

      // Neon blue-purple gradient shield
      PointF[] shield = new PointF[] {
        new PointF(32, 9),
        new PointF(51, 16),
        new PointF(51, 32),
        new PointF(43, 47),
        new PointF(32, 55),
        new PointF(21, 47),
        new PointF(13, 32),
        new PointF(13, 16)
      };
      using (GraphicsPath sp = new GraphicsPath()) {
        sp.AddPolygon(shield);
        using (LinearGradientBrush lgb = new LinearGradientBrush(
          new Point(12, 9), new Point(52, 55),
          Color.FromArgb(255, 59, 130, 246),
          Color.FromArgb(255, 168, 85, 247))) {
          gr.FillPath(lgb, sp);
        }
      }

      // Stylish incognito mask / eyes inside shield
      using (Pen eyePen = new Pen(Color.White, 3.2f) { StartCap = LineCap.Round, EndCap = LineCap.Round }) {
        gr.DrawArc(eyePen, 20, 25, 10, 8, 195, 150);
        gr.DrawArc(eyePen, 34, 25, 10, 8, 195, 150);
        gr.DrawArc(eyePen, 23, 33, 18, 10, 15, 150);
      }
      return bmp.GetHicon();
    }
  }

  private static IntPtr CreatePillBadgeIcon(string exePath, string text, int r, int g, int b) {
    using (Bitmap bmp = new Bitmap(64, 64))
    using (Graphics gr = Graphics.FromImage(bmp)) {
      gr.SmoothingMode = SmoothingMode.AntiAlias;
      gr.InterpolationMode = InterpolationMode.HighQualityBicubic;
      gr.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
      gr.Clear(Color.Transparent);

      // Draw original Chrome/Chromium icon underneath
      try {
        using (Icon assoc = Icon.ExtractAssociatedIcon(exePath)) {
          if (assoc != null) {
            using (Bitmap baseBmp = assoc.ToBitmap()) {
              gr.DrawImage(baseBmp, 4, 0, 56, 56);
            }
          }
        }
      } catch { }

      // Draw colored pill badge at bottom center (like AdsPower / Dolphin)
      int pillH = 26;
      int pillW = text.Length >= 3 ? 52 : text.Length == 2 ? 42 : 34;
      int x = (64 - pillW) / 2;
      int y = 64 - pillH - 1;
      using (GraphicsPath path = new GraphicsPath()) {
        int rad = pillH;
        path.AddArc(x, y, rad, rad, 90, 180);
        path.AddArc(x + pillW - rad, y, rad, rad, 270, 180);
        path.CloseFigure();
        using (SolidBrush br = new SolidBrush(Color.FromArgb(245, r, g, b))) {
          gr.FillPath(br, path);
        }
        using (Pen pen = new Pen(Color.FromArgb(200, 255, 255, 255), 1.5f)) {
          gr.DrawPath(pen, path);
        }
      }

      float fontSize = text.Length >= 3 ? 17f : 19f;
      using (Font font = new Font("Segoe UI", fontSize, FontStyle.Bold, GraphicsUnit.Pixel))
      using (StringFormat sf = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center }) {
        gr.DrawString(text, font, Brushes.White, new RectangleF(x, y + 1, pillW, pillH), sf);
      }
      return bmp.GetHicon();
    }
  }

  private static void SetPropString(IPropertyStore store, Guid fmtid, uint pid, string val) {
    PROPERTYKEY key = new PROPERTYKEY { fmtid = fmtid, pid = pid };
    PROPVARIANT pv = new PROPVARIANT { vt = 31, ptr = Marshal.StringToCoTaskMemUni(val) };
    try {
      store.SetValue(ref key, ref pv);
    } finally {
      Marshal.FreeCoTaskMem(pv.ptr);
    }
  }

  private static string GetPropString(IPropertyStore store, Guid fmtid, uint pid) {
    PROPERTYKEY key = new PROPERTYKEY { fmtid = fmtid, pid = pid };
    PROPVARIANT pv;
    if (store.GetValue(ref key, out pv) == 0 && pv.vt == 31 && pv.ptr != IntPtr.Zero) {
      return Marshal.PtrToStringUni(pv.ptr);
    }
    return "";
  }

  public static int Main(string[] args) {
    if (args.Length < 6) return 1;
    uint targetPid = uint.Parse(args[0]);
    string appId = args[1];
    string badge = args[2];
    string exePath = args[3];
    string displayName = args[4];
    string[] rgb = args[5].Split(',');
    int cr = int.Parse(rgb[0]), cg = int.Parse(rgb[1]), cb = int.Parse(rgb[2]);

    Guid iid = new Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99");
    Guid pkeyFmt = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3");
    ITaskbarList tb = null;
    try {
      tb = (ITaskbarList)(new TaskbarListClass());
      tb.HrInit();
    } catch { tb = null; }

    IntPtr hIcon = IntPtr.Zero;
    StringBuilder cls = new StringBuilder(64);
    bool appliedAny = false;

    for (int attempt = 0; attempt < 25; attempt++) {
      int count = 0;
      EnumWindows((hwnd, lParam) => {
        uint pid;
        GetWindowThreadProcessId(hwnd, out pid);
        if (pid == targetPid && IsWindowVisible(hwnd)) {
          cls.Clear();
          GetClassName(hwnd, cls, cls.Capacity);
          if (cls.ToString().StartsWith("Chrome_WidgetWin")) {
            IPropertyStore store;
            if (SHGetPropertyStoreForWindow(hwnd, ref iid, out store) == 0 && store != null) {
              string cur = GetPropString(store, pkeyFmt, 5);
              if (cur != appId) {
                SetPropString(store, pkeyFmt, 5, appId);
                SetPropString(store, pkeyFmt, 2, exePath + " --profile-id=" + badge);
                SetPropString(store, pkeyFmt, 4, displayName);
                store.Commit();

                if (hIcon == IntPtr.Zero) {
                  hIcon = badge == "__PANEL__" ? CreateAppShieldIcon() : CreatePillBadgeIcon(exePath, badge, cr, cg, cb);
                }
                SendMessage(hwnd, 0x0080, (IntPtr)1, hIcon);
                SendMessage(hwnd, 0x0080, (IntPtr)0, hIcon);

                if (tb != null) {
                  tb.DeleteTab(hwnd);
                  Thread.Sleep(70);
                  tb.AddTab(hwnd);
                }
              }
              Marshal.ReleaseComObject(store);
              count++;
            }
          }
        }
        return true;
      }, IntPtr.Zero);

      if (count > 0) {
        if (!appliedAny) {
          appliedAny = true;
          // Re-verify for 3 seconds in case Chromium overwrites AUMID after first navigation
          Thread.Sleep(600);
          continue;
        }
        break;
      }
      Thread.Sleep(200);
    }

    if (tb != null) {
      try { Marshal.ReleaseComObject(tb); } catch { }
    }
    Console.WriteLine("applied=" + (appliedAny ? 1 : 0));
    return 0;
  }
}
`;

function ensureHelperCompiled() {
  if (fs.existsSync(HELPER_EXE)) return Promise.resolve(HELPER_EXE);
  if (compilePromise) return compilePromise;

  compilePromise = new Promise((resolve) => {
    const csFile = path.join(DATA_ROOT, '.taskbar-badge.cs');
    try {
      fs.mkdirSync(DATA_ROOT, { recursive: true });
      fs.writeFileSync(csFile, HELPER_CS, 'utf8');
    } catch {
      resolve(null);
      return;
    }

    const psCmd = `Add-Type -Path '${csFile.replace(/'/g, "''")}' -ReferencedAssemblies System.Drawing -OutputAssembly '${HELPER_EXE.replace(/'/g, "''")}' -OutputType ConsoleApplication`;
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psCmd],
      { windowsHide: true },
      (err) => {
        try { fs.rmSync(csFile, { force: true }); } catch { /* ignore */ }
        compilePromise = null;
        resolve(err || !fs.existsSync(HELPER_EXE) ? null : HELPER_EXE);
      }
    );
  });
  return compilePromise;
}

export async function setPanelWindowIcon(browserPid, exePath = '') {
  if (process.platform !== 'win32' || !browserPid) return;
  const helper = await ensureHelperCompiled();
  if (!helper) return;
  try {
    const child = spawn(
      helper,
      [String(browserPid), 'AntiDetect.Studio.Panel', '__PANEL__', exePath || 'chrome.exe', 'AntiDetect Studio', '59,130,246'],
      { detached: true, stdio: 'ignore', windowsHide: true }
    );
    child.unref();
  } catch {
    /* non-fatal */
  }
}

/**
 * Assigns a unique Windows AppUserModelID + numbered pill badge icon to the
 * browser window using a cached native helper (~15ms, zero CPU overhead).
 */
export async function setWindowAppUserModelId(browserPid, profileId, profileName = '', exePath = '', { onLog } = {}) {
  if (process.platform !== 'win32' || !browserPid || !profileId) return;

  const helper = await ensureHelperCompiled();
  if (!helper) return;

  const appId = `AntiDetect.Profile.${String(profileId).replace(/[^a-zA-Z0-9_.-]/g, '_')}`;
  const badge = badgeFromName(profileName, profileId.slice(-2));
  const displayName = String(profileName || badge).slice(0, 40);

  let hash = 0;
  for (let i = 0; i < appId.length; i++) hash = (hash * 31 + appId.charCodeAt(i)) >>> 0;
  const palette = [
    '0,128,128',   // teal (like screenshot 2)
    '58,108,108',  // slate teal (like screenshot 2)
    '37,99,235',   // blue
    '16,185,129',  // emerald
    '234,88,12',   // orange
    '147,51,234',  // purple
    '225,29,72',   // rose
    '79,70,229',   // indigo
  ];
  const color = palette[hash % palette.length];

  try {
    const child = spawn(
      helper,
      [String(browserPid), appId, badge, exePath || 'chrome.exe', displayName, color],
      { detached: !onLog, stdio: onLog ? ['ignore', 'pipe', 'pipe'] : 'ignore', windowsHide: true }
    );
    if (onLog) {
      let out = '';
      child.stdout?.on('data', (d) => { out += d.toString(); });
      child.stderr?.on('data', (d) => { out += d.toString(); });
      child.once('exit', (code) => onLog(out.trim(), code));
    } else {
      child.unref();
    }
  } catch {
    /* non-fatal */
  }
}
