# Exercise the actual packaged UIA driver against our disposable Windows form.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$driver = Join-Path $root 'resources/bin/win-driver.ps1'
. $driver ping | Out-Null
$stateFile = [IO.Path]::GetTempFileName()
$fixture = Join-Path $PSScriptRoot 'native-desktop-fixture.ps1'
$proc = Start-Process -FilePath powershell.exe -ArgumentList @(
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
    ('"' + $fixture + '"'), '-OutputFile', ('"' + $stateFile + '"'), '-EmptyEditor'
) -WindowStyle Hidden -PassThru

function Invoke-FixtureAction([hashtable]$request) {
    $payload = $request | ConvertTo-Json -Compress -Depth 5
    $encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($payload))
    return (Invoke-PilotCmd -cArgs @('im-act', $encoded) | ConvertFrom-Json).ok
}

function Get-FixtureControls {
    $front = Get-PilotForegroundWindow
    if ($front.pid -ne $proc.Id -or $front.title -cne 'Pilot desktop fixture') { throw 'Fixture lost focus' }
    $tree = Invoke-PilotCmd -cArgs @('ax-tree', $front.id, 'messaging') | ConvertFrom-Json
    $editor = $tree.elements | Where-Object { $_.label -ceq 'Display name' }
    $button = $tree.elements | Where-Object { $_.label -ceq 'Confirm fixture' }
    if (-not $editor.valueReadable -or -not $editor.runtimeId -or -not $button.runtimeId) {
        throw 'UIA fixture has no verifiable controls'
    }
    return @{appName=$front.id;windowId=$front.handle;windowTitle=$front.title;editor=$editor;button=$button}
}

try {
    for ($i = 0; $i -lt 100; $i++) {
        Start-Sleep -Milliseconds 100
        if ((Get-PilotForegroundWindow).pid -eq $proc.Id) { break }
    }
    $request = Get-FixtureControls
    $request.action = 'fill'
    $request.value = 'Fixture A 12.5'
    if (-not (Invoke-FixtureAction $request)) { throw 'UIA fill failed' }
    if (Invoke-FixtureAction $request) { throw 'Overwrote an existing draft' }
    $request = Get-FixtureControls
    if ($request.editor.value -cne 'Fixture A 12.5') { throw 'Unexpected draft' }
    $request.action = 'send'
    $id = $request.button.runtimeId
    $request.button.runtimeId = 'stale'
    if (Invoke-FixtureAction $request) { throw 'Accepted a replaced button' }
    $request.button.runtimeId = $id
    if (-not (Invoke-FixtureAction $request)) { throw 'UIA invoke failed' }
    for ($i = 0; $i -lt 50; $i++) {
        Start-Sleep -Milliseconds 100
        try { $state = [IO.File]::ReadAllText($stateFile) | ConvertFrom-Json } catch { continue }
        if ($state.clicks) { break }
    }
    if ($state.clicks -ne 1 -or $state.display -cne 'Fixture A 12.5' -or $state.legal -cne 'Preserve this') {
        throw 'Independent UIA receipt did not match'
    }
    Write-Output 'PASS Windows UIA verified fill, draft protection, stale control rejection and one click'
} finally {
    if (-not $proc.HasExited) { $proc.Kill(); $proc.WaitForExit() }
    Remove-Item -LiteralPath $stateFile -Force
}
