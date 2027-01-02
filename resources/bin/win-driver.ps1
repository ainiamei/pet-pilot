# Intovo v3 Semantic Native Driver (Windows 10/11 - Stateful UIAutomation + Win32 + Pre-Click HitTest)
param(
    [Parameter(Position=0)][string]$Cmd = "help",
    [Parameter(Position=1)][string]$A1 = "",
    [Parameter(Position=2)][string]$A2 = "",
    [Parameter(Position=3)][string]$A3 = "",
    [Parameter(Position=4)][string]$A4 = "",
    [Parameter(Position=5)][string]$A5 = ""
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName WindowsBase

Add-Type @"
using System;
using System.Runtime.InteropServices;

public class WinPilot {
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);
    [DllImport("user32.dll")] public static extern uint GetDpiForSystem();
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
    [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, int dwData, UIntPtr dwExtraInfo);
    [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);

    public static bool EnablePerMonitorDpiV2() {
        try {
            // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = (HANDLE)-4
            if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return true;
        } catch {}
        try {
            // Fallback to DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE = (HANDLE)-3
            if (SetProcessDpiAwarenessContext(new IntPtr(-3))) return true;
        } catch {}
        try { return SetProcessDPIAware(); } catch { return false; }
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int X; public int Y; }

    public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    public const uint MOUSEEVENTF_LEFTUP = 0x0004;
    public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    public const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    public const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    public const uint MOUSEEVENTF_WHEEL = 0x0800;
    public const uint MOUSEEVENTF_HWHEEL = 0x1000;
    public const uint KEYEVENTF_KEYUP = 0x0002;
}
"@

function Initialize-PilotMacro {
    if (-not ('PilotMacro' -as [type])) {
        Add-Type @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;

public static class PilotMacro {
    [StructLayout(LayoutKind.Sequential)] private struct Point { public int x, y; }
    [StructLayout(LayoutKind.Sequential)] private struct Rect { public int left, top, right, bottom; }
    [StructLayout(LayoutKind.Sequential)] private struct Mouse { public Point point; public uint data, flags, time; public UIntPtr extra; }
    [StructLayout(LayoutKind.Sequential)] private struct Key { public uint key, scan, flags, time; public UIntPtr extra; }
    [StructLayout(LayoutKind.Sequential)] private struct Message {
        public IntPtr window; public uint message; public UIntPtr wparam; public IntPtr lparam; public uint time; public Point point; public uint reserved;
    }
    private delegate IntPtr Hook(int code, IntPtr message, IntPtr data);
    [DllImport("user32.dll", SetLastError=true)] private static extern IntPtr SetWindowsHookEx(int id, Hook call, IntPtr module, uint thread);
    [DllImport("user32.dll")] private static extern bool UnhookWindowsHookEx(IntPtr hook);
    [DllImport("user32.dll")] private static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr message, IntPtr data);
    [DllImport("user32.dll")] private static extern int GetMessage(out Message msg, IntPtr hwnd, uint min, uint max);
    [DllImport("user32.dll")] private static extern bool PeekMessage(out Message msg, IntPtr hwnd, uint min, uint max, uint remove);
    [DllImport("user32.dll")] private static extern bool PostThreadMessage(uint thread, uint message, UIntPtr wparam, IntPtr lparam);
    [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] private static extern IntPtr GetModuleHandle(string name);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetWindowText(IntPtr hwnd, StringBuilder buf, int size);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out int pid);
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] private static extern bool GetKeyboardState(byte[] state);
    [DllImport("user32.dll")] private static extern IntPtr GetKeyboardLayout(uint threadId);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int ToUnicodeEx(uint key, uint scan,
        byte[] state, StringBuilder output, int size, uint flags, IntPtr layout);
    [DllImport("user32.dll")] private static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] private static extern void mouse_event(uint flags, int x, int y, int data, UIntPtr extra);
    [DllImport("user32.dll")] private static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);

    public sealed class WindowInfo {
        public string id, title, handle;
        public int pid, x, y, width, height;
        public bool Contains(int px, int py) { return px >= x && py >= y && px < x + width && py < y + height; }
    }
    public sealed class Step {
        public string kind;
        public string text;
        public Anchor semanticAnchor;
        public WindowInfo window;
        public double at;
        public int x, y, x2, y2, key, flags, dx, dy;
    }
    public sealed class Anchor { public string role, label; }

    private static Anchor Describe(AutomationElement element, bool forText) {
        try {
            if (element == null || (forText && element.Current.IsPassword)) return null;
            var type = element.Current.ControlType.ProgrammaticName.Replace("ControlType.", "");
            if (forText && type != "Edit" && type != "Document" && type != "ComboBox") return null;
            return new Anchor { role = type, label = element.Current.Name };
        } catch { return null; }
    }

    private static string ReadText(Key key, int flags) {
        if (key.key == 86 && flags == 1) {
            return System.Windows.Forms.Clipboard.ContainsText() ? System.Windows.Forms.Clipboard.GetText() : null;
        }
        if ((flags & 3) != 0) return null;
        byte[] state = new byte[256];
        if (!GetKeyboardState(state)) return null;
        if ((flags & 4) != 0) state[16] |= 0x80;
        int pid;
        var layout = GetKeyboardLayout(GetWindowThreadProcessId(GetForegroundWindow(), out pid));
        var output = new StringBuilder(8);
        int length = ToUnicodeEx(key.key, key.scan, state, output, output.Capacity, 4, layout);
        if (length <= 0) return null;
        string text = output.ToString();
        foreach (char character in text) if (Char.IsControl(character)) return null;
        return text;
    }
    public sealed class Result {
        public bool ok, incomplete;
        public Step[] steps;
        public string error;
    }

    private static readonly object gate = new object();
    private static readonly List<Step> steps = new List<Step>();
    private static readonly Hook mouseHook = OnMouse;
    private static readonly Hook keyHook = OnKey;
    private static Thread worker;
    private static uint workerId;
    private static bool active, incomplete;
    private static Step pressed;

    private static WindowInfo GetWindow(IntPtr hwnd) {
        if (hwnd == IntPtr.Zero) return null;
        int pid;
        Rect rect;
        GetWindowThreadProcessId(hwnd, out pid);
        if (pid == 0 || !GetWindowRect(hwnd, out rect)) return null;
        try {
            using (var process = Process.GetProcessById(pid)) {
                string id = process.ProcessName;
                if (id.Equals("electron", StringComparison.OrdinalIgnoreCase) ||
                    id.IndexOf("petpilot", StringComparison.OrdinalIgnoreCase) >= 0) return null;
                var title = new StringBuilder(512);
                GetWindowText(hwnd, title, title.Capacity);
                return new WindowInfo {
                    id = id, pid = pid, title = title.ToString(), handle = hwnd.ToInt64().ToString(), x = rect.left, y = rect.top,
                    width = rect.right - rect.left, height = rect.bottom - rect.top
                };
            }
        } catch { return null; }
    }

    private static bool Held(int key) { return GetAsyncKeyState(key) < 0; }
    private static int Modifiers() { return (Held(17) ? 1 : 0) | (Held(18) ? 2 : 0) | (Held(16) ? 4 : 0); }
    private static bool Allowed(uint key, int flags) {
        bool navigation = key == 8 || key == 9 || key == 13 || key == 27 ||
                          (key >= 33 && key <= 40) || key == 45 || key == 46 || (key >= 112 && key <= 123);
        bool shortcut = (flags & 3) != 0 && ((key >= 48 && key <= 90) || (key >= 186 && key <= 222));
        return navigation || shortcut;
    }

    private static IntPtr OnMouse(int code, IntPtr message, IntPtr data) {
        if (code >= 0 && message.ToInt64() != 0x200) {
            lock (gate) {
                try { if (active) RecordMouse(message.ToInt32(), Marshal.PtrToStructure<Mouse>(data)); }
                catch { incomplete = true; }
            }
        }
        return CallNextHookEx(IntPtr.Zero, code, message, data);
    }

    private static void Add(Step step) {
        if (steps.Count < 250) steps.Add(step);
        else incomplete = true;
    }

    private static void RecordMouse(int message, Mouse mouse) {
        if ((mouse.flags & 1) != 0) return;
        if (message == 0x202 || message == 0x205) {
            if (pressed == null) return;
            var step = pressed;
            pressed = null;
            if (Math.Abs(step.x - mouse.point.x) > 4 || Math.Abs(step.y - mouse.point.y) > 4) {
                if (step.kind != "left" || step.flags != 0 || !step.window.Contains(mouse.point.x, mouse.point.y)) {
                    incomplete = true;
                    return;
                }
                step.kind = "drag";
                step.x2 = mouse.point.x;
                step.y2 = mouse.point.y;
            }
            Add(step);
            return;
        }
        var window = GetWindow(GetAncestor(WindowFromPoint(mouse.point), 2));
        if (window == null) return;
        var input = new Step { window = window, at = mouse.time, x = mouse.point.x, y = mouse.point.y, flags = Modifiers() };
        switch (message) {
        case 0x201: case 0x204:
            input.kind = message == 0x201 ? "left" : "right";
            input.semanticAnchor = Describe(AutomationElement.FromPoint(new System.Windows.Point(input.x, input.y)), false);
            pressed = input;
            break;
        case 0x20A: case 0x20E:
            input.kind = "scroll";
            int delta = unchecked((short)(mouse.data >> 16));
            if (message == 0x20A) input.dy = delta;
            else input.dx = delta;
            Add(input);
            break;
        case 0x207: case 0x20B:
            incomplete = true;
            break;
        }
    }

    private static IntPtr OnKey(int code, IntPtr message, IntPtr data) {
        if (code >= 0 && (message.ToInt64() == 0x100 || message.ToInt64() == 0x104)) {
            lock (gate) {
                try {
                    Key key = Marshal.PtrToStructure<Key>(data);
                    if (active && (key.flags & 16) == 0 && !(key.key >= 160 && key.key <= 165)) {
                        var window = GetWindow(GetForegroundWindow());
                        if (window != null) {
                            int flags = Modifiers();
                            if (key.key == 82 && flags == 2) return CallNextHookEx(IntPtr.Zero, code, message, data);
                            bool paste = key.key == 86 && flags == 1;
                            if (Allowed(key.key, flags) && !paste) {
                                Add(new Step { kind = "key", window = window, at = key.time, key = (int)key.key, flags = flags });
                            } else {
                                var target = Describe(AutomationElement.FocusedElement, true);
                                var text = target == null ? null : ReadText(key, flags);
                                if (String.IsNullOrEmpty(text)) incomplete = true;
                                else Add(new Step { kind = "text", window = window, at = key.time,
                                    text = text.Substring(0, Math.Min(4000, text.Length)), semanticAnchor = target });
                            }
                        }
                    }
                } catch { incomplete = true; }
            }
        }
        return CallNextHookEx(IntPtr.Zero, code, message, data);
    }

    public static bool Start() {
        if (worker != null && worker.IsAlive) return false;
        using (var ready = new ManualResetEvent(false)) {
            lock (gate) { steps.Clear(); incomplete = false; pressed = null; }
            worker = new Thread(() => {
                workerId = GetCurrentThreadId();
                Message msg;
                PeekMessage(out msg, IntPtr.Zero, 0, 0, 0);
                IntPtr module = GetModuleHandle(null);
                IntPtr mouse = SetWindowsHookEx(14, mouseHook, module, 0);
                IntPtr key = SetWindowsHookEx(13, keyHook, module, 0);
                lock (gate) { active = mouse != IntPtr.Zero && key != IntPtr.Zero; }
                ready.Set();
                if (mouse != IntPtr.Zero && key != IntPtr.Zero) while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0) {}
                if (mouse != IntPtr.Zero) UnhookWindowsHookEx(mouse);
                if (key != IntPtr.Zero) UnhookWindowsHookEx(key);
            });
            worker.IsBackground = true;
            worker.SetApartmentState(ApartmentState.STA);
            worker.Start();
            ready.WaitOne();
        }
        return active;
    }

    public static Result Stop() {
        Result result;
        lock (gate) {
            if (!active) return new Result { error = "Macro recording is not active." };
            active = false;
            result = new Result { ok = true, incomplete = incomplete || pressed != null, steps = steps.ToArray() };
            steps.Clear();
            pressed = null;
        }
        PostThreadMessage(workerId, 0x12, UIntPtr.Zero, IntPtr.Zero);
        worker.Join(500);
        return result;
    }

    public static WindowInfo Foreground() { return GetWindow(GetForegroundWindow()); }

    public static bool Focus(string id) {
        var front = GetWindow(GetForegroundWindow());
        if (front != null && String.Equals(front.id, id, StringComparison.OrdinalIgnoreCase)) return true;
        foreach (var process in Process.GetProcessesByName(id)) {
            using (process) if (process.MainWindowHandle != IntPtr.Zero && SetForegroundWindow(process.MainWindowHandle)) return true;
        }
        return false;
    }

    private static bool MatchesApp(WindowInfo actual, WindowInfo expected) {
        return actual != null && String.Equals(actual.id, expected.id, StringComparison.OrdinalIgnoreCase) &&
               actual.width > 40 && actual.height > 40;
    }

    private static int Project(int val, int recOrigin, int recSpan, int liveOrigin, int liveSpan) {
        double norm = (double)(val - recOrigin) / Math.Max(1, recSpan);
        return (int)Math.Round(liveOrigin + norm * liveSpan);
    }

    public static string Play(string kind, string id, string title, int wx, int wy, int w, int h,
                              int x, int y, int x2, int y2, int key, int flags, int dx, int dy, string anchorRole, string anchorLabel) {
        var expected = new WindowInfo { id = id, title = title, x = wx, y = wy, width = w, height = h };
        var live = GetWindow(GetForegroundWindow());
        if (!MatchesApp(live, expected)) return "target_changed";
        bool isKey = kind == "key";
        int px = isKey ? 0 : Project(x, wx, w, live.x, live.width);
        int py = isKey ? 0 : Project(y, wy, h, live.y, live.height);
        int px2 = kind == "drag" ? Project(x2, wx, w, live.x, live.width) : 0;
        int py2 = kind == "drag" ? Project(y2, wy, h, live.y, live.height) : 0;
        if (!isKey && !String.IsNullOrEmpty(anchorRole) && !String.IsNullOrEmpty(anchorLabel)) {
            var hit = Describe(AutomationElement.FromPoint(new System.Windows.Point(px, py)), false);
            if (live.title != title || hit == null || hit.role != anchorRole || hit.label != anchorLabel) return "target_changed";
        }

        if (isKey ? !Allowed((uint)key, flags) :
            !MatchesApp(GetWindow(GetAncestor(WindowFromPoint(new Point { x = px, y = py }), 2)), expected))
            return isKey ? "unsupported" : "target_changed";
        if (kind == "drag" && !live.Contains(px2, py2)) return "target_changed";
        int[] modifierKeys = { 17, 18, 16 };
        for (int i = 0; i < modifierKeys.Length; i++)
            if ((flags & (1 << i)) != 0) keybd_event((byte)modifierKeys[i], 0, 0, UIntPtr.Zero);
        try {
            if (isKey) {
                uint extended = ((key >= 33 && key <= 40) || key == 45 || key == 46) ? 1u : 0u;
                keybd_event((byte)key, 0, extended, UIntPtr.Zero);
                keybd_event((byte)key, 0, extended | 2u, UIntPtr.Zero);
                return null;
            }
            if (!SetCursorPos(px, py)) return "input_failed";
            switch (kind) {
            case "left": case "right": case "drag":
                mouse_event(kind == "right" ? 0x08u : 0x02u, 0, 0, 0, UIntPtr.Zero);
                if (kind == "drag") {
                    for (int part = 1; part <= 12; part++) {
                        SetCursorPos(px + (px2 - px) * part / 12, py + (py2 - py) * part / 12);
                        Thread.Sleep(12);
                    }
                }
                mouse_event(kind == "right" ? 0x10u : 0x04u, 0, 0, 0, UIntPtr.Zero);
                return null;
            case "scroll":
                if (dy != 0) mouse_event(0x0800, 0, 0, dy, UIntPtr.Zero);
                if (dx != 0) mouse_event(0x1000, 0, 0, dx, UIntPtr.Zero);
                return null;
            default:
                return "unsupported";
            }
        } finally {
            for (int i = modifierKeys.Length - 1; i >= 0; i--)
                if ((flags & (1 << i)) != 0) keybd_event((byte)modifierKeys[i], 0, 2, UIntPtr.Zero);
        }
    }
}
'@ -ReferencedAssemblies @('System.dll', [System.Windows.Forms.Clipboard].Assembly.Location,
    [System.Windows.Automation.AutomationElement].Assembly.Location,
    [System.Windows.Automation.ControlType].Assembly.Location, [System.Windows.Point].Assembly.Location)
    }
}

[WinPilot]::EnablePerMonitorDpiV2() | Out-Null

function Get-PilotForegroundWindow {
    Initialize-PilotMacro
    return [PilotMacro]::Foreground()
}

$script:CachedElementsByRef = @{}

function Set-ModifierState([string]$modsRaw, [bool]$down) {
    if (-not $modsRaw) { return }
    $flags = if ($down) { 0u } else { [WinPilot]::KEYEVENTF_KEYUP }
    $parts = $modsRaw.ToLower() -split "\+"
    foreach ($p in $parts) {
        switch ($p.Trim()) {
            { $_ -in @("ctrl", "control", "cmd", "command") } { [WinPilot]::keybd_event(0x11, 0, $flags, [UIntPtr]::Zero) }
            { $_ -in @("alt", "opt", "option") } { [WinPilot]::keybd_event(0x12, 0, $flags, [UIntPtr]::Zero) }
            "shift" { [WinPilot]::keybd_event(0x10, 0, $flags, [UIntPtr]::Zero) }
        }
    }
}

function Get-ElementValueString($el) {
    try {
        $vp = $null
        if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
            $v = ($vp -as [System.Windows.Automation.ValuePattern]).Current.Value
            if ($v) { return [string]$v }
        }
    } catch {}
    return ""
}

# Use the UIA type identifier on both observation and dispatch. Programmatic
# names are provider strings and may include a namespace or a type prefix.
$script:PilotControlRoles = @{}
foreach ($field in [System.Windows.Automation.ControlType].GetFields([Reflection.BindingFlags]'Public,Static')) {
    if ($field.FieldType -eq [System.Windows.Automation.ControlType]) {
        $control = $field.GetValue($null)
        if ($control) { $script:PilotControlRoles[[string]$control.Id] = $field.Name }
    }
}

function Get-PilotControlRole([System.Windows.Automation.ControlType]$control) {
    if (-not $control) { return '' }
    $name = $script:PilotControlRoles[[string]$control.Id]
    if ($name) { return $name }
    return ([string]$control.ProgrammaticName).Split('.')[-1]
}

function Get-TargetWindowElements([string]$appQuery, [bool]$updateCache = $true, [bool]$messaging = $false) {
    $front = Get-PilotForegroundWindow
    if ($messaging) {
        # Bind to the actual foreground handle. Desktop enumeration can miss
        # newly shown windows or return another window of the same process.
        $script:CachedElementsByRef = @{}
        if (-not $front -or ($appQuery -and $appQuery -ine 'auto' -and $appQuery -ine $front.id)) { return @() }
        $hwnd = [IntPtr]::new([long]$front.handle)
        $window = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
        if (-not $window -or $window.Current.ProcessId -ne $front.pid) { return @() }
        $wins = @($window)
    } else {
        $root = [System.Windows.Automation.AutomationElement]::RootElement
        $wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
    }
    $collected = @()
    $idx = 1

    foreach ($w in $wins) {
        $wName = $w.Current.Name
        if (-not $wName -or $wName -match "Intovo|PetPilot") { continue }
        $process = Get-Process -Id $w.Current.ProcessId -ErrorAction SilentlyContinue
        if (-not $process) { continue }
        $ownerName = $process.ProcessName
        if ($front -and (!$appQuery -or $appQuery -ieq 'auto' -or $appQuery -ieq $front.id) -and
            [string]$w.Current.NativeWindowHandle -cne $front.handle) { continue }
        if ($appQuery -and $appQuery -ine 'auto' -and $ownerName -ine $appQuery -and
            $wName.IndexOf($appQuery, [StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }

        $els = $w.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
        foreach ($el in $els) {
            if ($collected.Count -ge 120) { break }
            try {
                if ($el.Current.IsOffscreen) { continue }
                $name = $el.Current.Name
                $rect = $el.Current.BoundingRectangle
                $role = Get-PilotControlRole $el.Current.ControlType
                $runtimeId = ""
                $valueReadable = $false
                if ($messaging) {
                    if ($el.Current.IsPassword) { continue }
                    $runtimeId = $el.GetRuntimeId() -join '.'
                    $valStr = ""
                    $pattern = $null
                    if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) {
                        $valStr = [string]($pattern -as [System.Windows.Automation.ValuePattern]).Current.Value
                        $valueReadable = $true
                    }
                    # A truncated prefix is never evidence of a complete message.
                    if ($name.Length -gt 2000 -or $valStr.Length -gt 2000) { continue }
                } else { $valStr = Get-ElementValueString $el }
                if (($name -or $valStr -or $role -match "Edit|Document|ComboBox") -and $rect.Width -ge 4 -and $rect.Height -ge 4) {
                    $item = [PSCustomObject]@{
                        ref = "u$idx"
                        app = $ownerName
                        role = $role
                        runtimeId = $runtimeId
                        valueReadable = $valueReadable
                        label = if ($messaging) { [string]$name } elseif ($name) { $name.Substring(0, [Math]::Min(90, $name.Length)) } else { "" }
                        value = if ($messaging) { $valStr } elseif ($valStr) { $valStr.Substring(0, [Math]::Min(140, $valStr.Length)) } else { "" }
                        x = [int]($rect.Left + $rect.Width / 2)
                        y = [int]($rect.Top + $rect.Height / 2)
                        w = [int]$rect.Width
                        h = [int]$rect.Height
                        rawEl = $el
                    }
                    $collected += $item
                    $idx++
                }
            } catch {}
        }
        if ($collected.Count -gt 0) { break }
    }

    if ($updateCache) {
        $script:CachedElementsByRef = @{}
        foreach ($it in $collected) {
            $script:CachedElementsByRef[$it.ref.ToLower()] = $it
        }
    }
    return $collected
}

function Get-PilotImControl($node, $front) {
    $cached = $script:CachedElementsByRef[$node.ref]
    if (-not $cached -or -not $node.runtimeId -or $cached.runtimeId -cne $node.runtimeId) { throw "stale ref" }
    $el = $cached.rawEl
    if ($el.Current.ProcessId -ne $front.pid -or $el.Current.IsOffscreen -or $el.Current.IsPassword -or
        ($el.GetRuntimeId() -join '.') -cne $node.runtimeId -or $el.Current.Name -cne $node.label -or
        (Get-PilotControlRole $el.Current.ControlType) -cne $node.role) { throw "target changed" }
    return $el
}

function Invoke-PilotImAction($target) {
    $front = Get-PilotForegroundWindow
    if (-not $front -or $front.id -ine $target.appName -or $front.handle -cne $target.windowId -or
        $front.title -cne $target.windowTitle) { return $false }
    if ($target.editor.role -notin @('Edit', 'Document') -or
        ($target.action -eq 'send' -and $target.button.role -ne 'Button')) { return $false }
    if ($target.heading) { $null = Get-PilotImControl $target.heading $front }
    if ($target.attachment) { $null = Get-PilotImControl $target.attachment $front }
    $editor = Get-PilotImControl $target.editor $front
    $pattern = $null
    if (-not $editor.Current.IsEnabled -or
        -not $editor.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) { return $false }
    $vp = $pattern -as [System.Windows.Automation.ValuePattern]
    if ($vp.Current.IsReadOnly -or $vp.Current.Value -cne $target.editor.value) { return $false }
    switch ($target.action) {
        'fill' {
            if ($vp.Current.Value) { return $false }
            $vp.SetValue($target.value)
        }
        'focus' { $editor.SetFocus() }
        'paste_file' {
            $files = [System.Windows.Forms.Clipboard]::GetFileDropList()
            if ($files.Count -ne 1 -or $files[0] -cne $target.value -or -not $editor.Current.HasKeyboardFocus -or
                (Get-PilotForegroundWindow).handle -cne $target.windowId) { return $false }
            [System.Windows.Forms.SendKeys]::SendWait("^v")
        }
        'send' {
            $button = Get-PilotImControl $target.button $front
            $invoke = $null
            if (-not $button.Current.IsEnabled -or
                -not $button.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$invoke) -or
                (Get-PilotForegroundWindow).handle -cne $target.windowId -or $vp.Current.Value -cne $target.editor.value) {
                return $false
            }
            ($invoke -as [System.Windows.Automation.InvokePattern]).Invoke()
        }
        default { return $false }
    }
    return $true
}

function Invoke-PilotCmd([string[]]$cArgs) {
    $Cmd = if ($cArgs.Count -ge 1) { $cArgs[0] } else { "help" }
    $A1  = if ($cArgs.Count -ge 2) { $cArgs[1] } else { "" }
    $A2  = if ($cArgs.Count -ge 3) { $cArgs[2] } else { "" }
    $A3  = if ($cArgs.Count -ge 4) { $cArgs[3] } else { "" }
    $A4  = if ($cArgs.Count -ge 5) { $cArgs[4] } else { "" }
    $A5  = if ($cArgs.Count -ge 6) { $cArgs[5] } else { "" }

    $out = switch ($Cmd) {
    "ping" { '{"ok":true}' }
    "macro-start" {
        Initialize-PilotMacro
        @{ ok = [PilotMacro]::Start(); error = '无法监听桌面输入' } | ConvertTo-Json -Compress
    }
    "macro-stop" {
        Initialize-PilotMacro
        [PilotMacro]::Stop() | ConvertTo-Json -Compress -Depth 6
    }
    "macro-current" {
        $target = Get-PilotForegroundWindow
        @{ ok = [bool]$target; window = $target } | ConvertTo-Json -Compress -Depth 4
    }
    "macro-focus" {
        Initialize-PilotMacro
        @{ ok = [PilotMacro]::Focus($A1); error = '无法激活目标应用，请将录制窗口切到前台' } | ConvertTo-Json -Compress
    }
    "macro-step" {
        Initialize-PilotMacro
        $step = $A1 | ConvertFrom-Json
        $w = $step.window
        $errorCode = [PilotMacro]::Play($step.kind, $w.id, $w.title, $w.x, $w.y, $w.width, $w.height,
            [int]$step.x, [int]$step.y, [int]$step.x2, [int]$step.y2, [int]$step.key, [int]$step.flags,
            [int]$step.dx, [int]$step.dy, [string]$step.semanticAnchor.role, [string]$step.semanticAnchor.label)
        @{ ok = -not $errorCode; code = $errorCode; error = '目标窗口已变化、被遮挡，或系统无法发送该动作' } |
            ConvertTo-Json -Compress
    }
    "permissions" { Write-Output '{"accessibility":true,"screenRecording":true}' }
    "mouse-pos" {
        $pt = New-Object WinPilot+POINT
        [WinPilot]::GetCursorPos([ref]$pt) | Out-Null
        Write-Output "{`"x`":$($pt.X),`"y`":$($pt.Y)}"
    }
    "move" {
        [WinPilot]::SetCursorPos([int][double]$A1, [int][double]$A2) | Out-Null
        Write-Output '{"ok":true}'
    }
    "click" {
        $x = [int][double]$A1; $y = [int][double]$A2
        $mode = if ($A3) { $A3.ToLower() } else { "left" }
        $mods = $A4
        [WinPilot]::SetCursorPos($x, $y) | Out-Null
        Start-Sleep -Milliseconds 18
        if ($mods) { Set-ModifierState $mods $true; Start-Sleep -Milliseconds 10 }
        try {
            if ($mode -eq "right") {
                [WinPilot]::mouse_event([WinPilot]::MOUSEEVENTF_RIGHTDOWN, 0, 0, 0, [UIntPtr]::Zero)
                Start-Sleep -Milliseconds 22
                [WinPilot]::mouse_event([WinPilot]::MOUSEEVENTF_RIGHTUP, 0, 0, 0, [UIntPtr]::Zero)
            } elseif ($mode -eq "middle") {
                [WinPilot]::mouse_event([WinPilot]::MOUSEEVENTF_MIDDLEDOWN, 0, 0, 0, [UIntPtr]::Zero)
                Start-Sleep -Milliseconds 22
                [WinPilot]::mouse_event([WinPilot]::MOUSEEVENTF_MIDDLEUP, 0, 0, 0, [UIntPtr]::Zero)
            } else {
                $clicks = switch ($mode) { "double" { 2 } "triple" { 3 } default { 1 } }
                for ($i = 0; $i -lt $clicks; $i++) {
                    [WinPilot]::mouse_event([WinPilot]::MOUSEEVENTF_LEFTDOWN, 0, 0, 0, [UIntPtr]::Zero)
                    Start-Sleep -Milliseconds 22
                    [WinPilot]::mouse_event([WinPilot]::MOUSEEVENTF_LEFTUP, 0, 0, 0, [UIntPtr]::Zero)
                    if ($i -lt ($clicks - 1)) { Start-Sleep -Milliseconds 30 }
                }
            }
        } finally {
            if ($mods) { Start-Sleep -Milliseconds 10; Set-ModifierState $mods $false }
        }
        Write-Output '{"ok":true}'
    }
    "drag" {
        $x1 = [int][double]$A1; $y1 = [int][double]$A2
        $x2 = [int][double]$A3; $y2 = [int][double]$A4
        $mods = $A5
        [WinPilot]::SetCursorPos($x1, $y1) | Out-Null
        Start-Sleep -Milliseconds 25
        if ($mods) { Set-ModifierState $mods $true; Start-Sleep -Milliseconds 10 }
        try {
            [WinPilot]::mouse_event([WinPilot]::MOUSEEVENTF_LEFTDOWN, 0, 0, 0, [UIntPtr]::Zero)
            Start-Sleep -Milliseconds 25
            for ($step = 1; $step -le 14; $step++) {
                $cx = [int]($x1 + ($x2 - $x1) * $step / 14.0)
                $cy = [int]($y1 + ($y2 - $y1) * $step / 14.0)
                [WinPilot]::SetCursorPos($cx, $cy) | Out-Null
                Start-Sleep -Milliseconds 10
            }
            Start-Sleep -Milliseconds 25
            [WinPilot]::mouse_event([WinPilot]::MOUSEEVENTF_LEFTUP, 0, 0, 0, [UIntPtr]::Zero)
        } finally {
            if ($mods) { Start-Sleep -Milliseconds 10; Set-ModifierState $mods $false }
        }
        Write-Output '{"ok":true}'
    }
    "drag-path" {
        try { $points = @($A1 | ConvertFrom-Json -ErrorAction Stop); $duration = [int]$A2 }
        catch { Write-Output '{"ok":false}'; break }
        if ($points.Count -lt 2 -or $points.Count -gt 8 -or $duration -lt 80 -or $duration -gt 1600 -or
            ($points | Where-Object { $_.Count -ne 2 })) {
            Write-Output '{"ok":false}'; break
        }
        $mods = $A3
        $steps = [int][Math]::Ceiling($duration / (16.0 * ($points.Count - 1)))
        $interval = [int][Math]::Round($duration / ($steps * ($points.Count - 1)))
        [WinPilot]::SetCursorPos([int]$points[0][0], [int]$points[0][1]) | Out-Null
        if ($mods) { Set-ModifierState $mods $true }
        [WinPilot]::mouse_event([WinPilot]::MOUSEEVENTF_LEFTDOWN, 0, 0, 0, [UIntPtr]::Zero)
        try {
            for ($segment = 1; $segment -lt $points.Count; $segment++) {
                $from = $points[$segment - 1]
                $to = $points[$segment]
                for ($step = 1; $step -le $steps; $step++) {
                    Start-Sleep -Milliseconds $interval
                    $x = [int]($from[0] + ($to[0] - $from[0]) * $step / $steps)
                    $y = [int]($from[1] + ($to[1] - $from[1]) * $step / $steps)
                    [WinPilot]::SetCursorPos($x, $y) | Out-Null
                }
            }
        } finally {
            [WinPilot]::mouse_event([WinPilot]::MOUSEEVENTF_LEFTUP, 0, 0, 0, [UIntPtr]::Zero)
            if ($mods) { Set-ModifierState $mods $false }
        }
        Write-Output '{"ok":true}'
    }
    "scroll" {
        [WinPilot]::SetCursorPos([int][double]$A1, [int][double]$A2) | Out-Null
        $dy = [int]$A3
        $dx = if ($A4) { [int]$A4 } else { 0 }
        if ($dy -ne 0) {
            [WinPilot]::mouse_event([WinPilot]::MOUSEEVENTF_WHEEL, 0, 0, $dy * 120, [UIntPtr]::Zero)
        }
        if ($dx -ne 0) {
            [WinPilot]::mouse_event([WinPilot]::MOUSEEVENTF_HWHEEL, 0, 0, $dx * 120, [UIntPtr]::Zero)
        }
        Write-Output '{"ok":true}'
    }
    "type-b64" {
        $text = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($A1))
        $prevText = $null
        try {
            if ([System.Windows.Forms.Clipboard]::ContainsText()) {
                $prevText = [System.Windows.Forms.Clipboard]::GetText()
            }
        } catch {}
        [System.Windows.Forms.Clipboard]::SetText($text)
        Start-Sleep -Milliseconds 25
        [System.Windows.Forms.SendKeys]::SendWait("^v")
        Start-Sleep -Milliseconds 90
        try {
            if ($null -ne $prevText) { [System.Windows.Forms.Clipboard]::SetText($prevText) }
        } catch {}
        Write-Output '{"ok":true}'
    }
    "key" {
        $combo = $A1.ToLower() -replace "cmd","ctrl" -replace "command","ctrl" -replace "option","alt" -replace "opt","alt"
        $parts = @($combo -split "\+" | ForEach-Object { $_.Trim() } | Where-Object { $_ })
        if ($parts.Count -eq 0) { return '{"ok":false,"error":"empty key"}' }
        $send = ""
        $mainToken = ""
        foreach ($p in $parts) {
            switch ($p) {
                "ctrl" { $send += "^" }
                "control" { $send += "^" }
                "alt" { $send += "%" }
                "shift" { $send += "+" }
                default { $mainToken = $p }
            }
        }
        $map = @{
            "enter"="{ENTER}"; "return"="{ENTER}"; "esc"="{ESC}"; "escape"="{ESC}";
            "tab"="{TAB}"; "backspace"="{BACKSPACE}"; "delete"="{DEL}"; "forwarddelete"="{DEL}"; "del"="{DEL}";
            "space"=" "; "spacebar"=" ";
            "up"="{UP}"; "arrowup"="{UP}"; "down"="{DOWN}"; "arrowdown"="{DOWN}";
            "left"="{LEFT}"; "arrowleft"="{LEFT}"; "right"="{RIGHT}"; "arrowright"="{RIGHT}";
            "home"="{HOME}"; "end"="{END}"; "pageup"="{PGUP}"; "pgup"="{PGUP}"; "pagedown"="{PGDN}"; "pgdn"="{PGDN}";
            "f1"="{F1}"; "f2"="{F2}"; "f3"="{F3}"; "f4"="{F4}"; "f5"="{F5}"; "f6"="{F6}";
            "f7"="{F7}"; "f8"="{F8}"; "f9"="{F9}"; "f10"="{F10}"; "f11"="{F11}"; "f12"="{F12}"
        }
        if ($map.ContainsKey($mainToken)) {
            $send += $map[$mainToken]
        } elseif ($mainToken.Length -eq 1) {
            if ($mainToken -match '[\+\^\%\~\(\)\{\}\[\]]') {
                $send += "{$mainToken}"
            } else {
                $send += $mainToken
            }
        } else {
            return (@{ ok = $false; error = "unsupported key: $mainToken" } | ConvertTo-Json -Compress)
        }
        [System.Windows.Forms.SendKeys]::SendWait($send)
        Write-Output '{"ok":true}'
    }
    "element-at" {
        try {
            $pt = New-Object System.Windows.Point([double]$A1, [double]$A2)
            $el = [System.Windows.Automation.AutomationElement]::FromPoint($pt)
            if (-not $el) { return '{"ok":false,"trusted":true}' }
            $proc = Get-Process -Id $el.Current.ProcessId -ErrorAction SilentlyContinue
            $appName = if ($proc) { $proc.ProcessName } else { "" }
            if ($appName -match "electron|Intovo|PetPilot") { return '{"ok":false,"trusted":true,"isSelf":true}' }
            $role = Get-PilotControlRole $el.Current.ControlType
            $label = $el.Current.Name
            $val = Get-ElementValueString $el
            $rect = $el.Current.BoundingRectangle
            @{
                ok = $true
                trusted = $true
                app = $appName
                role = $role
                label = if ($label) { $label } else { "" }
                value = $val
                x = [int]($rect.Left + $rect.Width / 2)
                y = [int]($rect.Top + $rect.Height / 2)
                w = [int]$rect.Width
                h = [int]$rect.Height
            } | ConvertTo-Json -Compress
        } catch {
            '{"ok":false,"trusted":true}'
        }
    }
    "ax-tree" {
        $messaging = $A2 -eq 'messaging'
        $items = Get-TargetWindowElements $A1 $true $messaging
        $clean = if ($messaging) {
            $items | Select-Object ref, app, role, label, value, x, y, w, h, runtimeId, valueReadable
        } else { $items | Select-Object ref, app, role, label, value, x, y, w, h }
        @{ trusted = $true; elements = @($clean) } | ConvertTo-Json -Compress -Depth 4
    }
    "im-act" {
        try {
            $target = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($A1)) | ConvertFrom-Json
            if ((Invoke-PilotImAction $target)) { return '{"ok":true}' }
        } catch {}
        return '{"ok":false}'
    }
    "ax-act" {
        $sel = ($A2 -replace "@","").Trim().ToLower()
        $matched = $null
        if ($script:CachedElementsByRef.ContainsKey($sel)) {
            $cand = $script:CachedElementsByRef[$sel]
            try {
                $r = $cand.rawEl.Current.BoundingRectangle
                if ($r.Width -ge 2) {
                    $cand.x = [int]($r.Left + $r.Width / 2)
                    $cand.y = [int]($r.Top + $r.Height / 2)
                    $matched = $cand
                }
            } catch {}
        }
        if ($A3 -eq "press-verified") {
            try {
                if (-not $matched -or $matched.app -ine $A1 -or -not $A4) { return '{"ok":false,"error":"target unavailable"}' }
                $expected = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($A4))
                $targetEl = $matched.rawEl
                $front = Get-PilotForegroundWindow
                $focused = [System.Windows.Automation.AutomationElement]::FocusedElement
                if (-not $front -or $front.pid -ne $targetEl.Current.ProcessId -or
                    -not $focused -or $focused.Current.ProcessId -ne $targetEl.Current.ProcessId -or
                    ($A5 -and (-not $front -or $front.handle -cne $A5)) -or
                    -not $targetEl.Current.IsEnabled -or $targetEl.Current.Name -cne $expected) {
                    return '{"ok":false,"error":"target changed"}'
                }
                $ip = $null
                if ($targetEl.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$ip)) {
                    ($ip -as [System.Windows.Automation.InvokePattern]).Invoke()
                    return '{"ok":true,"method":"UIAInvoke"}'
                }
                $selection = $null
                if ($targetEl.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$selection)) {
                    ($selection -as [System.Windows.Automation.SelectionItemPattern]).Select()
                    return '{"ok":true,"method":"UIASelect"}'
                }
            } catch {}
            return '{"ok":false,"error":"target unavailable"}'
        }
        if ($A3 -eq "target-verified") {
            try {
                $expected = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($A4)) | ConvertFrom-Json
                $front = Get-PilotForegroundWindow
                $focused = [System.Windows.Automation.AutomationElement]::FocusedElement
                if (-not $matched -or -not $front -or -not $focused -or $front.id -ine $A1 -or $front.handle -cne $expected.windowId) { return '{"ok":false,"error":"target window changed"}' }
                $targetEl = $matched.rawEl
                $role = Get-PilotControlRole $targetEl.Current.ControlType
                if ($front.pid -ne $targetEl.Current.ProcessId -or $focused.Current.ProcessId -ne $targetEl.Current.ProcessId -or -not $targetEl.Current.IsEnabled -or
                    $targetEl.Current.Name -cne $expected.label -or $role -cne $expected.role) { return '{"ok":false,"error":"target changed or disabled"}' }
                if ($expected.kind -eq 'focus') {
                    $targetEl.SetFocus()
                    return '{"ok":true,"method":"UIAFocus"}'
                }
                if ($expected.kind -eq 'right_click' -and -not $targetEl.Current.IsOffscreen) {
                    $rect = $targetEl.Current.BoundingRectangle
                    $x = [int]($rect.Left + $rect.Width / 2)
                    $y = [int]($rect.Top + $rect.Height / 2)
                    $point = New-Object System.Windows.Point -ArgumentList $x, $y
                    $hit = [System.Windows.Automation.AutomationElement]::FromPoint($point)
                    $id = $targetEl.GetRuntimeId() -join '.'
                    for ($depth = 0; $hit -and $depth -lt 8; $depth++) {
                        if (($hit.GetRuntimeId() -join '.') -ceq $id) {
                            $latest = Get-PilotForegroundWindow
                            if ($latest -and $latest.handle -ceq $expected.windowId) {
                                [WinPilot]::SetCursorPos($x, $y) | Out-Null
                                [WinPilot]::mouse_event([WinPilot]::MOUSEEVENTF_RIGHTDOWN, 0, 0, 0, [UIntPtr]::Zero)
                                [WinPilot]::mouse_event([WinPilot]::MOUSEEVENTF_RIGHTUP, 0, 0, 0, [UIntPtr]::Zero)
                                return '{"ok":true,"method":"VerifiedRightClick"}'
                            }
                            break
                        }
                        $hit = ([System.Windows.Automation.TreeWalker]::RawViewWalker).GetParent($hit)
                    }
                    return '{"ok":false,"error":"target obscured or changed"}'
                }
                $pattern = $null
                if ($expected.kind -eq 'set_value' -and -not $targetEl.Current.IsPassword -and $targetEl.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) {
                    $pattern = $pattern -as [System.Windows.Automation.ValuePattern]
                    if (-not $pattern.Current.IsReadOnly) {
                        $pattern.SetValue($expected.value)
                        return '{"ok":true,"method":"UIAValuePattern"}'
                    }
                }
            } catch {}
            return '{"ok":false,"error":"verified semantic action unavailable"}'
        }
        if (-not $matched) {
            $items = Get-TargetWindowElements $A1 $true
            $matched = $items | Where-Object { $_.ref.ToLower() -eq $sel -or $_.label.ToLower() -eq $sel -or ($_.label -and $_.label.ToLower().Contains($sel)) } | Select-Object -First 1
        }
        if (-not $matched) { return '{"ok":false,"error":"element not found"}' }
        $el = $matched.rawEl
        if ($A3 -eq "set-value-b64") {
            $valStr = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($A4))
            $vp = $null
            if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
                ($vp -as [System.Windows.Automation.ValuePattern]).SetValue($valStr)
                return (@{ ok = $true; method = 'UIAValuePattern'; label = $matched.label; x = $matched.x; y = $matched.y } | ConvertTo-Json -Compress)
            }
        } elseif ($A3 -in @("right-click", "show-menu")) {
            [WinPilot]::SetCursorPos($matched.x, $matched.y) | Out-Null
            Start-Sleep -Milliseconds 18
            [WinPilot]::mouse_event([WinPilot]::MOUSEEVENTF_RIGHTDOWN, 0, 0, 0, [UIntPtr]::Zero)
            Start-Sleep -Milliseconds 20
            [WinPilot]::mouse_event([WinPilot]::MOUSEEVENTF_RIGHTUP, 0, 0, 0, [UIntPtr]::Zero)
            return (@{ ok = $true; method = 'RightClick'; label = $matched.label; x = $matched.x; y = $matched.y } | ConvertTo-Json -Compress)
        } elseif ($A3 -eq "focus") {
            try { $el.SetFocus(); return (@{ ok = $true; method = 'UIAFocus'; label = $matched.label } | ConvertTo-Json -Compress) } catch {}
        } else {
            $ip = $null
            if ($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$ip)) {
                ($ip -as [System.Windows.Automation.InvokePattern]).Invoke()
                return (@{ ok = $true; method = 'UIAInvoke'; label = $matched.label; x = $matched.x; y = $matched.y } | ConvertTo-Json -Compress)
            }
        }
        [WinPilot]::SetCursorPos($matched.x, $matched.y) | Out-Null
        [WinPilot]::mouse_event([WinPilot]::MOUSEEVENTF_LEFTDOWN, 0, 0, 0, [UIntPtr]::Zero)
        Start-Sleep -Milliseconds 20
        [WinPilot]::mouse_event([WinPilot]::MOUSEEVENTF_LEFTUP, 0, 0, 0, [UIntPtr]::Zero)
        @{ ok = $true; method = 'CoordinateFallback'; label = $matched.label; x = $matched.x; y = $matched.y } | ConvertTo-Json -Compress
    }
    "observe-context" {
        $pt = New-Object WinPilot+POINT
        [WinPilot]::GetCursorPos([ref]$pt) | Out-Null
        $mDown = [System.Windows.Forms.Control]::MouseButtons -ne [System.Windows.Forms.MouseButtons]::None
        $front = Get-PilotForegroundWindow
        $foc = try { [System.Windows.Automation.AutomationElement]::FocusedElement } catch { $null }
        $focusedId = ""
        $role = ""
        $label = ""
        $selText = ""
        if ($front -and $foc -and $foc.Current.ProcessId -eq $front.pid) {
            try { $focusedId = $foc.GetRuntimeId() -join '.' } catch {}
            $label = $foc.Current.Name
            $role = Get-PilotControlRole $foc.Current.ControlType
            $tp = $null
            if ($foc.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$tp)) {
                $ranges = ($tp -as [System.Windows.Automation.TextPattern]).GetSelection()
                if ($ranges -and $ranges.Length -gt 0) {
                    $selText = $ranges[0].GetText(1600)
                }
            }
        }
        $modalRole = ""
        if ($front -and $front.handle) {
            try {
                $window = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr][long]$front.handle)
                $pattern = $null
                if ($window.TryGetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern, [ref]$pattern) -and $pattern.Current.IsModal) {
                    $modalRole = "Dialog"
                }
            } catch {}
        }
        @{
            trusted = [bool]$front
            isSelf = -not $front
            appName = $front.id
            windowTitle = $front.title
            windowId = $front.handle
            focusedId = $focusedId
            modalRole = $modalRole
            focusedRole = $role
            focusedSensitive = [bool]($focusedId -and $foc.Current.IsPassword)
            focusedLabel = $label
            selectedText = $selText
            mouseDown = [bool]$mDown
            mouseX = $pt.X
            mouseY = $pt.Y
        } | ConvertTo-Json -Compress
    }
    "dpi-info" {
        $sysDpi = 96
        try { $sysDpi = [int][WinPilot]::GetDpiForSystem() } catch { $sysDpi = 96 }
        $screens = @([System.Windows.Forms.Screen]::AllScreens | ForEach-Object {
            @{
                device = $_.DeviceName
                primary = [bool]$_.Primary
                x = $_.Bounds.X
                y = $_.Bounds.Y
                width = $_.Bounds.Width
                height = $_.Bounds.Height
            }
        })
        @{
            ok = $true
            perMonitorV2 = $true
            systemDpi = $sysDpi
            scaleFactor = [Math]::Round($sysDpi / 96.0, 2)
            screens = $screens
        } | ConvertTo-Json -Depth 4 -Compress
    }
    "transcribe-wav" {
        try {
            Add-Type -AssemblyName System.Speech
            $rec = New-Object System.Speech.Recognition.SpeechRecognitionEngine
            $rec.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))
            $rec.SetInputToWaveFile($A1)
            $res = $rec.Recognize()
            $rec.Dispose()
            if ($res -and $res.Text) {
                @{ ok = $true; text = $res.Text; engine = "windows_speech" } | ConvertTo-Json -Compress
            } else {
                Write-Output '{"ok":false,"error":"未检测到清晰语音"}'
            }
        } catch {
            @{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress
        }
    }
    default { '{"error":"unknown command"}' }
    }
    return ($out | Out-String).Trim()
}

if ($Cmd -eq "daemon") {
    [Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
    [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
    while ($null -ne ($line = [Console]::In.ReadLine())) {
        if (-not $line.Trim()) { continue }
        $req = $null
        try { $req = $line | ConvertFrom-Json -ErrorAction Stop } catch { continue }
        try {
            $ErrorActionPreference = 'Stop'
            $raw = Invoke-PilotCmd -cArgs @($req.args)
        } catch {
            $raw = @{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress
        }
        $resp = @{ id = $req.id; raw = $raw } | ConvertTo-Json -Compress
        [Console]::Out.WriteLine($resp)
        [Console]::Out.Flush()
    }
} else {
    Write-Output (Invoke-PilotCmd @($Cmd, $A1, $A2, $A3, $A4, $A5))
}
