param([Parameter(Mandatory=$true)][string]$OutputFile)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$form = New-Object Windows.Forms.Form
$form.Text = 'Pilot desktop fixture'
$form.Size = New-Object Drawing.Size(420, 240)
$form.StartPosition = 'CenterScreen'
$display = New-Object Windows.Forms.TextBox
$display.Text = 'Original'
$display.AccessibleName = 'Display name'
$display.SetBounds(24, 25, 320, 26)
$legal = New-Object Windows.Forms.TextBox
$legal.Text = 'Preserve this'
$legal.AccessibleName = 'Legal name'
$legal.SetBounds(24, 70, 320, 26)
$button = New-Object Windows.Forms.Button
$button.Text = 'Confirm fixture'
$button.SetBounds(24, 120, 170, 32)
$script:clicks = 0
$button.Add_Click({ $script:clicks++; $form.Text = 'Pilot desktop fixture RT-42' })
$timer = New-Object Windows.Forms.Timer
$timer.Interval = 100
$timer.Add_Tick({
    $state = @{ display = $display.Text; legal = $legal.Text; clicks = $script:clicks } | ConvertTo-Json -Compress
    [IO.File]::WriteAllText($OutputFile, $state)
})
$form.Controls.AddRange(@($display, $legal, $button))
$form.Add_Shown({ $form.Activate(); $timer.Start() })
[Windows.Forms.Application]::Run($form)
