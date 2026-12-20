# Exercise the actual packaged UIA driver against our disposable Windows form.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$driver = Join-Path $root 'resources/bin/win-driver.ps1'
. $driver ping | Out-Null
function Invoke-FixtureAction([hashtable]$request) {
    $payload = $request | ConvertTo-Json -Compress -Depth 5
    $encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($payload))
    return (Invoke-PilotCmd -cArgs @('im-act', $encoded) | ConvertFrom-Json).ok
}

# The first WPF render can be slow on a cold runner. Only start the UIA
# deadline once the child has published a handle from its message loop.
function Wait-FixtureWindow([Diagnostics.Process]$child, [string]$statePath, [string]$name) {
    $watch = [Diagnostics.Stopwatch]::StartNew()
    $phase = 'no timer state'
    while ($watch.ElapsedMilliseconds -lt 45000) {
        if ($child.HasExited) { throw "$name exited during startup with code $($child.ExitCode)" }
        try {
            $raw = [IO.File]::ReadAllText($statePath)
            if ($raw) {
                $state = $raw | ConvertFrom-Json
                if ($state.windowHandle -is [string] -and $state.windowHandle -cmatch '^[1-9][0-9]*$') {
                    Write-Host "$name ready after $($watch.ElapsedMilliseconds) ms"
                    return $state.windowHandle
                }
                $phase = 'invalid window handle'
            }
        } catch {
            # The timer rewrites the file every 100 ms. Retry a partial read
            # without logging any form content.
            $phase = 'state read failed: ' + $_.Exception.GetType().Name
        }
        Start-Sleep -Milliseconds 150
    }
    throw "$name startup timed out after 45 seconds ($phase)"
}

function Get-FixtureControls([string]$handle, [string]$expectedDraft, [bool]$checkLegacy = $false) {
    $watch = [Diagnostics.Stopwatch]::StartNew()
    $diagnostic = 'no readable state after startup'
    while ($watch.ElapsedMilliseconds -lt 12000) {
        Start-Sleep -Milliseconds 150
        if ($proc.HasExited) { throw "Fixture exited with code $($proc.ExitCode)" }
        try { $ready = [IO.File]::ReadAllText($stateFile) | ConvertFrom-Json } catch { continue }
        if (-not $ready.windowHandle) { continue }
        if ($ready.windowHandle -cne $handle) { throw 'Fixture window replaced after startup' }
        $front = Get-PilotForegroundWindow
        if ($front.pid -ne $proc.Id -or $front.title -cne 'Pilot desktop fixture' -or
            $front.handle -cne $ready.windowHandle) {
            $diagnostic = 'fixture not in foreground'
            continue
        }
        $tree = Invoke-PilotCmd -cArgs @('ax-tree', $front.id, 'messaging') | ConvertFrom-Json
        $editors = @($tree.elements | Where-Object { $_.role -eq 'Edit' -and $_.label -ceq 'Display name' })
        $buttons = @($tree.elements | Where-Object { $_.role -eq 'Button' -and $_.label -ceq 'Confirm fixture' })
        if ($editors.Count -eq 1 -and $buttons.Count -eq 1 -and $editors[0].valueReadable -and
            $editors[0].value -ceq $expectedDraft -and $editors[0].runtimeId -and $buttons[0].runtimeId) {
            return @{appName=$front.id;windowId=$front.handle;windowTitle=$front.title;editor=$editors[0];button=$buttons[0]}
        }
        if ($checkLegacy -and $watch.ElapsedMilliseconds -ge 2500 -and
            @($tree.elements | Where-Object { $_.role -ne 'Pane' -or $_.valueReadable }).Count -eq 0) {
            $panes = @($tree.elements | Where-Object { $_.label -ceq 'Display name' -and $_.runtimeId })
            $targets = @($tree.elements | Where-Object { $_.label -ceq 'Confirm fixture' -and $_.runtimeId })
            if ($panes.Count -eq 1 -and $targets.Count -eq 1) {
                return @{appName=$front.id;windowId=$front.handle;windowTitle=$front.title;editor=$panes[0];button=$targets[0]}
            }
        }
        # Limit logs to control metadata from our own form. Never print message contents.
        $summary = @($tree.elements |
            Select-Object -First 10 role, valueReadable, @{Name='editor';Expression={ $_.label -ceq 'Display name' }},
                @{Name='button';Expression={ $_.label -ceq 'Confirm fixture' }},
                @{Name='bound';Expression={ [bool]$_.runtimeId }})
        $diagnostic = @{ total = @($tree.elements).Count; editors = $editors.Count; buttons = $buttons.Count
            roles = @($tree.elements.role | Sort-Object -Unique); controls = $summary; draftReady = $ready.display -ceq $expectedDraft } | ConvertTo-Json -Compress -Depth 4
    }
    throw "UIA fixture has no verifiable controls ($diagnostic)"
}

function Test-PilotWindow([string]$file, [bool]$legacy) {
    $stateFile = [IO.Path]::GetTempFileName()
    $fixture = Join-Path $PSScriptRoot $file
    $arguments = @(
        '-NoProfile', '-STA', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
        ('"' + $fixture + '"'), '-OutputFile', ('"' + $stateFile + '"')
    )
    if ($legacy) { $arguments += '-EmptyEditor' }
    $proc = Start-Process -FilePath powershell.exe -ArgumentList $arguments -NoNewWindow -PassThru

    try {
        $handle = Wait-FixtureWindow $proc $stateFile $file
        $request = Get-FixtureControls $handle '' $legacy
        $request.action = 'fill'
        $request.value = 'Fixture A 12.5'
        # Some legacy WinForms windows expose only named panes. In this case
        # neither the name nor the window handle is proof of a writable control.
        if ($legacy -and $request.editor.role -eq 'Pane') {
            if (Invoke-FixtureAction $request) { throw 'Filled an unverified pane' }
            $request.action = 'send'
            if (Invoke-FixtureAction $request) { throw 'Invoked an unverified pane' }
            Start-Sleep -Milliseconds 400
            $unchanged = [IO.File]::ReadAllText($stateFile) | ConvertFrom-Json
            if ($unchanged.display -cne '' -or $unchanged.clicks -ne 0 -or $unchanged.legal -cne 'Preserve this') {
                throw 'The legacy form changed despite missing UIA patterns'
            }
            Write-Output 'PASS legacy WinForms pane-only provider rejected both writes and clicks'
            return
        }
        if (-not (Invoke-FixtureAction $request)) { throw "UIA fill failed for $file" }
        if (Invoke-FixtureAction $request) { throw 'Overwrote an existing draft' }
        $request = Get-FixtureControls $handle 'Fixture A 12.5'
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
        Write-Output "PASS $file verified UIA fill, draft protection, stale control rejection and one click"
    } finally {
        if (-not $proc.HasExited) { $proc.Kill(); $proc.WaitForExit() }
        Remove-Item -LiteralPath $stateFile -Force
    }
}

Test-PilotWindow 'windows-im-window.ps1' $false
Test-PilotWindow 'native-desktop-fixture.ps1' $true
