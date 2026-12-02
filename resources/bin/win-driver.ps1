# PetPilot v2 Semantic Native Driver (Windows 10/11 - UIAutomation InvokePattern + ValuePattern + Win32)
param(
    [Parameter(Position=0)][string]$Cmd = "help",
    [Parameter(Position=1)][string]$A1 = "",
    [Parameter(Position=2)][string]$A2 = "",
    [Parameter(Position=3)][string]$A3 = "",
    [Parameter(Position=4)][string]$A4 = ""
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

Add-Type @"
using System;
using System.Runtime.InteropServices;

public class WinPilot {
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
    [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, int dwData, UIntPtr dwExtraInfo);

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int X; public int Y; }

    public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    public const uint MOUSEEVENTF_LEFTUP = 0x0004;
    public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    public const uint MOUSEEVENTF_WHEEL = 0x0800;
}
"@

[WinPilot]::SetProcessDPIAware() | Out-Null

function Get-TargetWindowElements([string]$appQuery) {
    $root = [System.Windows.Automation.AutomationElement]::RootElement
    $wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
    $collected = @()
    $idx = 1

    foreach ($w in $wins) {
        $wName = $w.Current.Name
        if (-not $wName -or $wName -match "PetPilot") { continue }
        if ($appQuery -and $appQuery -ne "auto" -and ($wName.ToLower() -notmatch $appQuery.ToLower())) { continue }

        $els = $w.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
        foreach ($el in $els) {
            if ($collected.Count -ge 85) { break }
            $name = $el.Current.Name
            $rect = $el.Current.BoundingRectangle
            if ($name -and $rect.Width -ge 4 -and $rect.Height -ge 4) {
                $role = $el.Current.ControlType.ProgrammaticName -replace "ControlType\.",""
                $collected += [PSCustomObject]@{
                    ref = "u$idx"
                    app = $wName
                    role = $role
                    label = $name
                    value = ""
                    x = [int]($rect.Left + $rect.Width / 2)
                    y = [int]($rect.Top + $rect.Height / 2)
                    w = [int]$rect.Width
                    h = [int]$rect.Height
                    rawEl = $el
                }
                $idx++
            }
        }
        if ($collected.Count -gt 0) { break }
    }
    return $collected
}

function Invoke-PilotCmd([string[]]$cArgs) {
    $Cmd = if ($cArgs.Count -ge 1) { $cArgs[0] } else { "help" }
    $A1  = if ($cArgs.Count -ge 2) { $cArgs[1] } else { "" }
    $A2  = if ($cArgs.Count -ge 3) { $cArgs[2] } else { "" }
    $A3  = if ($cArgs.Count -ge 4) { $cArgs[3] } else { "" }
    $A4  = if ($cArgs.Count -ge 5) { $cArgs[4] } else { "" }

    $out = switch ($Cmd) {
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
        [WinPilot]::SetCursorPos($x, $y) | Out-Null
        Start-Sleep -Milliseconds 20
        if ($A3 -eq "right") {
            [WinPilot]::mouse_event([WinPilot]::MOUSEEVENTF_RIGHTDOWN, 0, 0, 0, [UIntPtr]::Zero)
            Start-Sleep -Milliseconds 20
            [WinPilot]::mouse_event([WinPilot]::MOUSEEVENTF_RIGHTUP, 0, 0, 0, [UIntPtr]::Zero)
        } else {
            $clicks = if ($A3 -eq "double") { 2 } else { 1 }
            for ($i = 0; $i -lt $clicks; $i++) {
                [WinPilot]::mouse_event([WinPilot]::MOUSEEVENTF_LEFTDOWN, 0, 0, 0, [UIntPtr]::Zero)
                Start-Sleep -Milliseconds 20
                [WinPilot]::mouse_event([WinPilot]::MOUSEEVENTF_LEFTUP, 0, 0, 0, [UIntPtr]::Zero)
            }
        }
        Write-Output '{"ok":true}'
    }
    "scroll" {
        [WinPilot]::SetCursorPos([int][double]$A1, [int][double]$A2) | Out-Null
        [WinPilot]::mouse_event([WinPilot]::MOUSEEVENTF_WHEEL, 0, 0, ([int]$A3) * 120, [UIntPtr]::Zero)
        Write-Output '{"ok":true}'
    }
    "type-b64" {
        $text = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($A1))
        [System.Windows.Forms.Clipboard]::SetText($text)
        [System.Windows.Forms.SendKeys]::SendWait("^v")
        Write-Output '{"ok":true}'
    }
    "key" {
        $combo = $A1.ToLower() -replace "cmd","ctrl"
        $send = ""
        if ($combo -match "ctrl\+") { $send += "^" }
        if ($combo -match "alt\+") { $send += "%" }
        if ($combo -match "shift\+") { $send += "+" }
        $last = ($combo -split "\+")[-1]
        $map = @{ "enter"="{ENTER}"; "return"="{ENTER}"; "esc"="{ESC}"; "escape"="{ESC}"; "tab"="{TAB}"; "backspace"="{BACKSPACE}" }
        $send += if ($map.ContainsKey($last)) { $map[$last] } else { $last }
        [System.Windows.Forms.SendKeys]::SendWait($send)
        Write-Output '{"ok":true}'
    }
    "ax-tree" {
        $items = Get-TargetWindowElements $A1
        $clean = $items | Select-Object ref, app, role, label, value, x, y, w, h
        @{ trusted = $true; elements = @($clean) } | ConvertTo-Json -Compress -Depth 4
    }
    "ax-act" {
        $items = Get-TargetWindowElements $A1
        $sel = ($A2 -replace "@","").ToLower()
        $matched = $items | Where-Object { $_.ref.ToLower() -eq $sel -or $_.label.ToLower() -eq $sel -or $_.label.ToLower().Contains($sel) } | Select-Object -First 1
        if (-not $matched) { Write-Output '{"ok":false,"error":"element not found"}'; exit }
        $el = $matched.rawEl
        if ($A3 -eq "set-value-b64") {
            $valStr = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($A4))
            $vp = $null
            if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
                ($vp -as [System.Windows.Automation.ValuePattern]).SetValue($valStr)
                Write-Output '{"ok":true,"method":"UIAValuePattern"}'
                exit
            }
        } else {
            $ip = $null
            if ($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$ip)) {
                ($ip -as [System.Windows.Automation.InvokePattern]).Invoke()
                Write-Output "{`"ok`":true,`"method`":`"UIAInvoke`",`"label`":`"$($matched.label)`"}"
                exit
            }
        }
        [WinPilot]::SetCursorPos($matched.x, $matched.y) | Out-Null
        [WinPilot]::mouse_event([WinPilot]::MOUSEEVENTF_LEFTDOWN, 0, 0, 0, [UIntPtr]::Zero)
        [WinPilot]::mouse_event([WinPilot]::MOUSEEVENTF_LEFTUP, 0, 0, 0, [UIntPtr]::Zero)
        Write-Output "{`"ok`":true,`"method`":`"CoordinateFallback`",`"label`":`"$($matched.label)`"}"
    }
    "observe-context" {
        $pt = New-Object WinPilot+POINT
        [WinPilot]::GetCursorPos([ref]$pt) | Out-Null
        $mDown = [System.Windows.Forms.Control]::MouseButtons -ne [System.Windows.Forms.MouseButtons]::None
        $foc = [System.Windows.Automation.AutomationElement]::FocusedElement
        $appName = ""
        $role = ""
        $label = ""
        $selText = ""
        if ($foc) {
            $label = $foc.Current.Name
            $role = $foc.Current.ControlType.ProgrammaticName -replace "ControlType\.",""
            $proc = Get-Process -Id $foc.Current.ProcessId -ErrorAction SilentlyContinue
            if ($proc) { $appName = $proc.ProcessName }
            $tp = $null
            if ($foc.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$tp)) {
                $ranges = ($tp -as [System.Windows.Automation.TextPattern]).GetSelection()
                if ($ranges -and $ranges.Length -gt 0) {
                    $selText = $ranges[0].GetText(1600)
                }
            }
        }
        $isSelf = ($appName -match "electron" -or $appName -match "PetPilot")
        @{
            trusted = $true
            isSelf = [bool]$isSelf
            appName = $appName
            windowTitle = $appName
            focusedRole = $role
            focusedLabel = $label
            selectedText = $selText
            mouseDown = [bool]$mDown
            mouseX = $pt.X
            mouseY = $pt.Y
        } | ConvertTo-Json -Compress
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
    [Console]::InputEncoding = [System.Text.Encoding]::UTF8
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    while ($null -ne ($line = [Console]::In.ReadLine())) {
        if (-not $line.Trim()) { continue }
        try {
            $req = $line | ConvertFrom-Json
            $raw = Invoke-PilotCmd @($req.args)
            $resp = @{ id = $req.id; raw = $raw } | ConvertTo-Json -Compress
            [Console]::Out.WriteLine($resp)
            [Console]::Out.Flush()
        } catch {}
    }
} else {
    Write-Output (Invoke-PilotCmd @($Cmd, $A1, $A2, $A3, $A4))
}
