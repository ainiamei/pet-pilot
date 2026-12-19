# Dedicated WPF controls expose real ValuePattern and InvokePattern to UIA.
param([Parameter(Mandatory=$true)][string]$OutputFile)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework

$window = New-Object System.Windows.Window
$window.Title = 'Pilot desktop fixture'
$window.Width = 480
$window.Height = 250
$window.WindowStartupLocation = 'CenterScreen'
$panel = New-Object System.Windows.Controls.StackPanel
$panel.Margin = [Windows.Thickness]::new(16)
$window.Content = $panel

$display = New-Object System.Windows.Controls.TextBox
$legal = New-Object System.Windows.Controls.TextBox
$legal.Text = 'Preserve this'
$button = New-Object System.Windows.Controls.Button
$button.Content = 'Confirm fixture'
[Windows.Automation.AutomationProperties]::SetName($display, 'Display name')
[Windows.Automation.AutomationProperties]::SetName($legal, 'Legal name')
[Windows.Automation.AutomationProperties]::SetName($button, 'Confirm fixture')
foreach ($item in @($display, $legal, $button)) {
    $item.Height = 34
    $item.Margin = [Windows.Thickness]::new(4)
    [void]$panel.Children.Add($item)
}

$script:clicks = 0
$button.Add_Click({ $script:clicks++ })
$timer = New-Object Windows.Threading.DispatcherTimer
$timer.Interval = [TimeSpan]::FromMilliseconds(100)
$handle = [Windows.Interop.WindowInteropHelper]::new($window)
$timer.Add_Tick({
    $state = @{ windowHandle = $handle.Handle.ToInt64().ToString(); display = $display.Text
        legal = $legal.Text; clicks = $script:clicks } | ConvertTo-Json -Compress
    [IO.File]::WriteAllText($OutputFile, $state)
})
$window.Add_ContentRendered({
    [void]$window.Activate()
    [void]$display.Focus()
    $timer.Start()
})
[void]$window.ShowDialog()
