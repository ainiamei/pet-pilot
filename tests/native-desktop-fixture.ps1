param([Parameter(Mandatory=$true)][string]$OutputFile, [switch]$EmptyEditor)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Windows.Forms;

public sealed class FixturePageWheel : IMessageFilter {
    private readonly Panel panel;
    public int PageChanges { get; private set; }

    public FixturePageWheel(Panel target) { panel = target; }

    public bool PreFilterMessage(ref Message message) {
        if (message.Msg != 0x020A || !panel.RectangleToScreen(panel.ClientRectangle).Contains(Control.MousePosition)) return false;
        int delta = (short)(message.WParam.ToInt64() >> 16);
        int maxScroll = Math.Max(0, panel.DisplayRectangle.Height - panel.ClientSize.Height);
        int previous = -panel.AutoScrollPosition.Y;
        int offset = Math.Max(0, Math.Min(maxScroll, previous - Math.Sign(delta) * panel.ClientSize.Height));
        panel.AutoScrollPosition = new Point(0, offset);
        if (-panel.AutoScrollPosition.Y != previous) PageChanges++;
        return true;
    }
}
'@
$form = New-Object Windows.Forms.Form
$form.Text = 'Pilot desktop fixture'
$form.Size = New-Object Drawing.Size(610, 335)
$form.StartPosition = 'CenterScreen'
if ($EmptyEditor) {
    # The legacy Win32 Edit provider derives the UIA name from the preceding
    # static label even when WinForms also supplies an AccessibleName.
    $displayLabel = New-Object Windows.Forms.Label
    $displayLabel.Text = 'Display name'
    $displayLabel.SetBounds(24, 4, 180, 19)
    $displayLabel.TabIndex = 0
    $form.Controls.Add($displayLabel)
}
$display = New-Object Windows.Forms.TextBox
$display.TabIndex = 1
$display.Text = if ($EmptyEditor) { '' } else { 'Original' }
$display.AccessibleName = 'Display name'
$display.SetBounds(24, 25, 320, 26)
$legal = New-Object Windows.Forms.TextBox
$legal.Text = 'Preserve this'
$legal.AccessibleName = 'Legal name'
$legal.SetBounds(24, 70, 320, 26)
$button = New-Object Windows.Forms.Button
$button.Text = 'Confirm fixture'
$button.AccessibleName = 'Confirm fixture'
$button.SetBounds(24, 120, 170, 32)
$script:clicks = 0
$script:menuClicks = 0
$button.Add_Click({ $script:clicks++; $form.Text = 'Pilot desktop fixture RT-42' })
$hover = New-Object Windows.Forms.Label
$hover.Text = 'Hover menu fixture'
$hover.SetBounds(24, 205, 120, 34)
$child = New-Object Windows.Forms.Button
$child.Text = 'Choose hover child'
$child.SetBounds(151, 205, 160, 34)
$child.Visible = $false
$hover.Add_MouseEnter({ $child.Visible = $true })
$child.Add_Click({ $script:menuClicks++ })
$scroll = New-Object Windows.Forms.Panel
$scroll.SetBounds(365, 20, 215, 236)
$scroll.AutoScroll = $true
for ($row = 0; $row -lt 25; $row++) {
    $item = New-Object Windows.Forms.Button
    $item.Text = if ($row -eq 20) { 'Find row twenty' } else { "Fixture row $row" }
    $scroll.Controls.Add($item)
}
$timer = New-Object Windows.Forms.Timer
$timer.Interval = 100
$wheel = [FixturePageWheel]::new($scroll)
$timer.Add_Tick({
    $menuBounds = [Drawing.Rectangle]::Union($hover.Bounds, $child.Bounds)
    if ($child.Visible -and -not $menuBounds.Contains($form.PointToClient([Windows.Forms.Control]::MousePosition))) {
        $child.Visible = $false
    }
    $state = @{ windowHandle = $form.Handle.ToInt64().ToString(); display = $display.Text; legal = $legal.Text; clicks = $script:clicks; menuClicks = $script:menuClicks;
        scrollPages = $wheel.PageChanges; pageHeight = $scroll.ClientSize.Height; scrollOffset = -$scroll.AutoScrollPosition.Y } | ConvertTo-Json -Compress
    [IO.File]::WriteAllText($OutputFile, $state)
})
$form.Controls.AddRange(@($display, $legal, $button, $hover, $child, $scroll))
[Windows.Forms.Application]::AddMessageFilter($wheel)
$form.Add_Shown({
    # Place the target near the middle of the fourth scrolled viewport, using the final DPI-adjusted dimensions.
    $pageHeight = $scroll.ClientSize.Height
    $spacing = $pageHeight * 4.4 / 20
    $width = $scroll.ClientSize.Width - [Windows.Forms.SystemInformation]::VerticalScrollBarWidth - 20
    $height = [Math]::Min(38, [int]($spacing * 0.75))
    for ($row = 0; $row -lt $scroll.Controls.Count; $row++) {
        $scroll.Controls[$row].SetBounds(10, [int]($row * $spacing), $width, $height)
    }
    $form.Activate()
    $timer.Start()
})
[Windows.Forms.Application]::Run($form)
