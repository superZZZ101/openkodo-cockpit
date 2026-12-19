param(
  [Parameter(Mandatory = $true)][string]$StatePath,
  [Parameter(Mandatory = $true)][string]$ControlPath,
  [Parameter(Mandatory = $true)][int]$ParentPid,
  [Parameter(Mandatory = $true)][string]$ReadyPath,
  [Parameter(Mandatory = $true)][string]$StatusPath,
  [Parameter(Mandatory = $true)][string]$CommandDir,
  [string]$OutfitDir = '',
  [double]$BaseHeight = 150
)

$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($OutfitDir)) {
  $OutfitDir = Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) 'outfits'
}
$script:StatePath = $StatePath
$script:ControlPath = $ControlPath
$script:ReadyPath = $ReadyPath
$script:StatusPath = $StatusPath
$script:CommandDir = $CommandDir
$script:ParentPid = $ParentPid
$script:OutfitDir = $OutfitDir
$script:BaseHeight = [Math]::Max(100, $BaseHeight)
$script:closing = $false
$script:initialized = $false
$script:menuOpen = $false
$script:phase = 'dock'
$script:originPhase = 'dock'
$script:activeGestureId = ''
$script:pointer = $null
$script:pressStartPointer = $null
$script:dockRect = $null
$script:activePress = $false
$script:pressMoved = $false
$script:hostPressButtonDown = $false
$script:hostPressStartedAt = [DateTime]::MinValue
$script:desktopAnchorLeft = 0.0
$script:desktopAnchorTop = 0.0
$script:pressCursorPhysical = $null
$script:pressDpiScale = 1.0
$script:transitionType = ''
$script:transitionStart = [DateTime]::MinValue
$script:transitionDuration = 0
$script:transitionStartLeft = 0.0
$script:transitionStartTop = 0.0
$script:transitionEndLeft = 0.0
$script:transitionEndTop = 0.0
$script:lastCommandSeq = 0
$script:lastStateRead = [DateTime]::MinValue
$script:lastParentCheck = [DateTime]::MinValue
$script:lastTickClickThrough = [DateTime]::MinValue
$script:clickThrough = $null
$script:window = $null
$script:image = $null
$script:menu = $null
$script:timer = $null
$script:followItem = $null
$script:outfitMenuItems = @{}
$script:sizeMenuItems = @{}
$script:outfitNames = @('claude', 'gpt', 'gemini', 'deepseek', 'original')
$script:menuOutfitNames = @('claude', 'gpt', 'gemini', 'deepseek')
$script:outfitLabels = @{
  claude = 'Claude 装扮'
  gpt = 'GPT 装扮'
  gemini = 'Gemini 装扮'
  deepseek = 'DeepSeek 装扮'
  original = '原始立绘'
}
$script:outfitCache = @{}
$script:autoOutfit = 'deepseek'
$script:manualOutfit = ''
$script:currentOutfit = ''
$script:currentWidth = 1
$script:currentHeight = 1
$script:currentPixels = $null
$script:visibleWidth = 1
$script:visibleHeight = 1
$script:marginLeft = 0
$script:marginRight = 0
$script:marginTop = 0
$script:marginBottom = 0
$script:canvas = $null
$script:scalePercent = 100
$script:modelLabel = ''
$script:providerLabel = ''
$script:scaleTransform = $null
$script:jellyActive = $false
$script:jellyStart = [DateTime]::MinValue
$script:jellyFirst = $false
$script:utf8NoBom = [System.Text.UTF8Encoding]::new($false)

function Write-ReadyFile([string]$text) {
  try {
    [System.IO.File]::WriteAllText($script:ReadyPath, $text, $script:utf8NoBom)
  } catch {
  }
}

function Add-NativeTypes {
  if ('PetNative.LayeredWindow' -as [type]) { return }
  Add-Type -Language CSharp -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

namespace PetNative {
  [StructLayout(LayoutKind.Sequential)]
  public struct POINT { public int X; public int Y; }

  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

  public static class LayeredWindow {
    [DllImport("user32.dll")]
    public static extern int GetWindowLong(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll")]
    public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);

    [DllImport("user32.dll")]
    public static extern bool GetCursorPos(out POINT lpPoint);

    [DllImport("user32.dll")]
    public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("user32.dll")]
    public static extern uint GetDpiForWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern short GetAsyncKeyState(int vKey);

    [DllImport("user32.dll")]
    public static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  }
}
'@
}

function Get-OutfitBitmap([string]$name) {
  if ([string]::IsNullOrWhiteSpace($name)) { return $null }
  if ($script:outfitCache.ContainsKey($name)) { return $script:outfitCache[$name] }
  $path = Join-Path $script:OutfitDir ($name + '.png')
  if (-not (Test-Path -LiteralPath $path)) { return $null }
  $bitmap = New-Object System.Windows.Media.Imaging.BitmapImage
  $bitmap.BeginInit()
  $bitmap.CacheOption = [System.Windows.Media.Imaging.BitmapCacheOption]::OnLoad
  $bitmap.UriSource = [System.Uri]::new($path)
  $bitmap.EndInit()
  $bitmap.Freeze()

  $converted = [System.Windows.Media.Imaging.FormatConvertedBitmap]::new(
    $bitmap,
    [System.Windows.Media.PixelFormats]::Bgra32,
    $null,
    0
  )
  $converted.Freeze()
  $width = [int]$converted.PixelWidth
  $height = [int]$converted.PixelHeight
  $stride = $width * 4
  $pixels = [byte[]]::new($stride * $height)
  $rect = [System.Windows.Int32Rect]::new(0, 0, $width, $height)
  $converted.CopyPixels($rect, $pixels, $stride, 0)
  $entry = @{
    Bitmap = $bitmap
    Width = $width
    Height = $height
    Pixels = $pixels
  }
  $script:outfitCache[$name] = $entry
  return $entry
}

function Get-PetDpiScale {
  if ($script:window -eq $null) { return 1.0 }
  try {
    $hwnd = [System.Windows.Interop.WindowInteropHelper]::new($script:window).Handle
    if ($hwnd -eq [IntPtr]::Zero) { return 1.0 }
    $dpi = [PetNative.LayeredWindow]::GetDpiForWindow($hwnd)
    if ($dpi -le 0) { return 1.0 }
    return ([double]$dpi / 96.0)
  } catch {
    return 1.0
  }
}

function Get-CursorDipPoint {
  $position = [System.Windows.Forms.Cursor]::Position
  $scale = Get-PetDpiScale
  if ($scale -le 0) { $scale = 1.0 }
  return @{
    X = ([double]$position.X / $scale)
    Y = ([double]$position.Y / $scale)
    PhysicalX = [int]$position.X
    PhysicalY = [int]$position.Y
    Scale = [double]$scale
  }
}

function Convert-PointerValue($value) {
  if ($null -eq $value) { return $null }
  if ($null -eq $value.x -or $null -eq $value.y) { return $null }
  try {
    $x = [double]$value.x
    $y = [double]$value.y
  } catch {
    return $null
  }
  if ([double]::IsNaN($x) -or [double]::IsInfinity($x) -or [double]::IsNaN($y) -or [double]::IsInfinity($y)) {
    return $null
  }
  return @{ X = $x; Y = $y }
}

function Convert-DockRectValue($value) {
  if ($null -eq $value) { return $null }
  if ($null -eq $value.x -or $null -eq $value.y -or $null -eq $value.width -or $null -eq $value.height) {
    return $null
  }
  try {
    $x = [double]$value.x
    $y = [double]$value.y
    $width = [double]$value.width
    $height = [double]$value.height
  } catch {
    return $null
  }
  if ([double]::IsNaN($x) -or [double]::IsNaN($y) -or [double]::IsNaN($width) -or [double]::IsNaN($height)) { return $null }
  if ($width -le 0 -or $height -le 0) { return $null }
  return @{ x = $x; y = $y; width = $width; height = $height }
}

function Test-PointInDock([double]$x, [double]$y, [double]$margin) {
  if ($null -eq $script:dockRect) { return $false }
  $rect = $script:dockRect
  return (
    $x -ge ([double]$rect.x - $margin) -and
    $x -le ([double]$rect.x + [double]$rect.width + $margin) -and
    $y -ge ([double]$rect.y - $margin) -and
    $y -le ([double]$rect.y + [double]$rect.height + $margin)
  )
}

function Test-ImageAlpha([double]$localX, [double]$localY) {
  if ($script:currentPixels -eq $null -or $script:currentWidth -le 0 -or $script:currentHeight -le 0) {
    return $false
  }
  $width = [double]$script:visibleWidth
  $height = [double]$script:visibleHeight
  if ($width -le 0 -or $height -le 0) { return $false }
  $imageX = $localX - $script:marginLeft
  $imageY = $localY - $script:marginTop
  if ($imageX -lt 0 -or $imageY -lt 0 -or $imageX -ge $width -or $imageY -ge $height) {
    return $false
  }
  $px = [int][Math]::Floor(($imageX / $width) * $script:currentWidth)
  $py = [int][Math]::Floor(($imageY / $height) * $script:currentHeight)
  if ($px -lt 0 -or $py -lt 0 -or $px -ge $script:currentWidth -or $py -ge $script:currentHeight) {
    return $false
  }
  $index = (($py * $script:currentWidth) + $px) * 4 + 3
  return ($script:currentPixels[$index] -gt 24)
}

function Test-CursorOpaque {
  if ($script:window -eq $null -or $script:currentPixels -eq $null) { return $false }
  $hwnd = [System.Windows.Interop.WindowInteropHelper]::new($script:window).Handle
  if ($hwnd -eq [IntPtr]::Zero) { return $false }
  $rect = New-Object PetNative.RECT
  if (-not [PetNative.LayeredWindow]::GetWindowRect($hwnd, [ref]$rect)) { return $false }
  $cursor = New-Object PetNative.POINT
  if (-not [PetNative.LayeredWindow]::GetCursorPos([ref]$cursor)) { return $false }
  $dpi = [PetNative.LayeredWindow]::GetDpiForWindow($hwnd)
  if ($dpi -le 0) { $dpi = 96 }
  $localX = (($cursor.X - $rect.Left) * 96.0) / $dpi
  $localY = (($cursor.Y - $rect.Top) * 96.0) / $dpi
  return (Test-ImageAlpha $localX $localY)
}

function Set-ClickThrough([bool]$ignore) {
  if ($script:window -eq $null) { return }
  if ($script:clickThrough -eq $ignore) { return }
  $script:clickThrough = $ignore
  try {
    $hwnd = [System.Windows.Interop.WindowInteropHelper]::new($script:window).Handle
  } catch {
    return
  }
  if ($hwnd -eq [IntPtr]::Zero) { return }
  $style = [PetNative.LayeredWindow]::GetWindowLong($hwnd, -20)
  if ($ignore) {
    $style = $style -bor 0x20
  } else {
    $style = $style -band (-bnot 0x20)
  }
  [void][PetNative.LayeredWindow]::SetWindowLong($hwnd, -20, $style)
}

function Update-ClickThrough {
  if ($script:window -eq $null -or $script:closing) { return }
  if ($script:phase -eq 'dock' -or $script:phase -eq 'return') {
    Set-ClickThrough $true
    return
  }
  if ($script:phase -eq 'press' -or $script:phase -eq 'air') {
    Set-ClickThrough $false
    return
  }
  if ($script:menuOpen -or $script:activePress -or $script:jellyActive) { return }
  $opaque = Test-CursorOpaque
  Set-ClickThrough (-not $opaque)
}

function Start-JellyRelease {
  if ($script:scaleTransform -eq $null) { return }
  $sx = [double]$script:scaleTransform.ScaleX
  $sy = [double]$script:scaleTransform.ScaleY
  if ([Math]::Abs($sx - 1.0) -gt 0.001 -or [Math]::Abs($sy - 1.0) -gt 0.001) {
    $script:jellyStart = [DateTime]::UtcNow
    $script:jellyActive = $true
  }
}

function Update-PetJelly {
  if (-not $script:jellyActive -or $script:scaleTransform -eq $null) { return }
  $elapsed = ([DateTime]::UtcNow - $script:jellyStart).TotalMilliseconds
  if ($elapsed -lt 0) { $elapsed = 0 }
  if ($elapsed -ge 520) {
    $script:scaleTransform.ScaleX = 1.0
    $script:scaleTransform.ScaleY = 1.0
    $script:jellyActive = $false
    Update-ClickThrough
    return
  }
  $t = $elapsed / 1000.0
  $decay = [Math]::Exp(-4.8 * $t)
  $osc = [Math]::Cos(2.0 * [Math]::PI * 2.4 * $t)
  $script:scaleTransform.ScaleX = 1.0 + (0.06 * $decay * $osc)
  $script:scaleTransform.ScaleY = 1.0 - (0.14 * $decay * $osc)
}

function Write-StatusFile {
  if ($script:window -eq $null) { return }
  try {
    $visible = $false
    try { $visible = [bool]$script:window.IsVisible } catch {}
    $pointerValue = $null
    if ($null -ne $script:pointer) {
      $pointerValue = @{ x = [double]$script:pointer.X; y = [double]$script:pointer.Y }
    }
    $dockValue = $null
    if ($null -ne $script:dockRect) {
      $dockValue = @{
        x = [double]$script:dockRect.x
        y = [double]$script:dockRect.y
        width = [double]$script:dockRect.width
        height = [double]$script:dockRect.height
      }
    }
    $status = @{
      phase = [string]$script:phase
      visible = $visible
      originPhase = [string]$script:originPhase
      pointer = $pointerValue
      dockRect = $dockValue
      windowPos = @{
        x = [double]$script:window.Left
        y = [double]$script:window.Top
        width = [double]$script:window.Width
        height = [double]$script:window.Height
      }
      activeGestureId = [string]$script:activeGestureId
      lastCommandSeq = [long]$script:lastCommandSeq
      updatedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    }
    $json = $status | ConvertTo-Json -Depth 6 -Compress
    [System.IO.File]::WriteAllText($script:StatusPath, $json, $script:utf8NoBom)
  } catch {
  }
}

function Show-PetWindow {
  if ($script:window -eq $null) { return }
  try {
    if (-not $script:window.IsVisible) {
      $script:window.Show()
    }
    $script:window.Opacity = 1.0
    $script:window.Topmost = $true
  } catch {
  }
}

function Hide-PetWindow {
  if ($script:window -eq $null) { return }
  try {
    if ($script:window.IsVisible) {
      $script:window.Hide()
    }
  } catch {
  }
}

function Update-PetLayout {
  if ($script:window -eq $null -or $script:image -eq $null) { return }
  $visibleHeight = $script:BaseHeight * $script:scalePercent / 100.0
  $visibleWidth = $visibleHeight * ([double]$script:currentWidth / [double]$script:currentHeight)
  $sideMargin = [Math]::Max(10.0, [Math]::Ceiling($visibleWidth * 0.08))
  $topMargin = [Math]::Max(12.0, [Math]::Ceiling($visibleHeight * 0.08))
  $bottomMargin = [Math]::Max(2.0, [Math]::Ceiling($visibleHeight * 0.02))
  $script:visibleWidth = $visibleWidth
  $script:visibleHeight = $visibleHeight
  $script:marginLeft = $sideMargin
  $script:marginRight = $sideMargin
  $script:marginTop = $topMargin
  $script:marginBottom = $bottomMargin
  $script:image.Width = $visibleWidth
  $script:image.Height = $visibleHeight
  [System.Windows.Controls.Canvas]::SetLeft($script:image, $sideMargin)
  [System.Windows.Controls.Canvas]::SetTop($script:image, $topMargin)
  $script:window.Width = $visibleWidth + (2.0 * $sideMargin)
  $script:window.Height = $topMargin + $visibleHeight + $bottomMargin
}

function Set-PetSize([int]$percent) {
  if ($script:window -eq $null) { return }
  $percent = [Math]::Min(200, [Math]::Max(50, $percent))
  $anchorCenterX = [double]$script:window.Left + ([double]$script:window.Width / 2.0)
  $anchorBottom = [double]$script:window.Top + $script:marginTop + $script:visibleHeight
  $script:scalePercent = $percent
  Update-PetLayout
  $script:window.Left = $anchorCenterX - ([double]$script:window.Width / 2.0)
  $script:window.Top = $anchorBottom - $script:marginTop - $script:visibleHeight
}

function Update-PetTooltip {
  if ($script:image -eq $null) { return }
  [System.Windows.Controls.ToolTipService]::SetToolTip($script:image, $null)
}

function Set-PetOutfit([string]$name) {
  if ($script:outfitNames -notcontains $name) { $name = 'deepseek' }
  if ($script:currentOutfit -eq $name) { return }
  $entry = Get-OutfitBitmap $name
  if ($entry -eq $null) { return }
  $anchorCenterX = [double]$script:window.Left + ([double]$script:window.Width / 2.0)
  $anchorBottom = [double]$script:window.Top + $script:marginTop + $script:visibleHeight
  $script:currentWidth = [int]$entry.Width
  $script:currentHeight = [int]$entry.Height
  $script:currentPixels = $entry.Pixels
  $script:image.Source = $entry.Bitmap
  $script:currentOutfit = $name
  Update-PetLayout
  $script:window.Left = $anchorCenterX - ([double]$script:window.Width / 2.0)
  $script:window.Top = $anchorBottom - $script:marginTop - $script:visibleHeight
  Update-PetTooltip
}

function Update-DisplayedOutfit {
  $desired = $script:autoOutfit
  if (-not [string]::IsNullOrWhiteSpace($script:manualOutfit)) {
    $desired = $script:manualOutfit
  }
  if ($script:outfitNames -notcontains $desired) { $desired = 'deepseek' }
  Set-PetOutfit $desired
}

function Set-ManualOutfit([string]$name) {
  if ([string]::IsNullOrWhiteSpace($name)) {
    $script:manualOutfit = ''
    $json = '{"outfit":null}'
  } else {
    if ($script:outfitNames -notcontains $name) { return }
    $script:manualOutfit = $name
    $json = '{"outfit":"' + $name + '"}'
  }
  try {
    [System.IO.File]::WriteAllText($script:ControlPath, $json, $script:utf8NoBom)
  } catch {
  }
  Update-DisplayedOutfit
}

function Clear-ManualOutfit {
  if (-not [string]::IsNullOrWhiteSpace($script:manualOutfit)) {
    Set-ManualOutfit ''
  }
}

function Read-StateFile {
  if (-not (Test-Path -LiteralPath $script:StatePath)) { return }
  try {
    $raw = [System.IO.File]::ReadAllText($script:StatePath)
    $data = $raw | ConvertFrom-Json
    if ($data -ne $null) {
      if ($data.autoOutfit -and ($script:outfitNames -contains [string]$data.autoOutfit)) {
        $script:autoOutfit = [string]$data.autoOutfit
      }
      if ($null -ne $data.modelName) { $script:modelLabel = [string]$data.modelName }
      if ($null -ne $data.providerName) { $script:providerLabel = [string]$data.providerName }
      if ($null -ne $data.dockRect) {
        $rect = Convert-DockRectValue $data.dockRect
        if ($null -ne $rect) { $script:dockRect = $rect }
      }
      Update-DisplayedOutfit
    }
  } catch {
  }
}

function Read-ControlFile {
  if (-not (Test-Path -LiteralPath $script:ControlPath)) { return }
  try {
    $raw = [System.IO.File]::ReadAllText($script:ControlPath)
    $data = $raw | ConvertFrom-Json
    if ($data -eq $null) { return }
    if ($null -eq $data.outfit) {
      $script:manualOutfit = ''
    } elseif ($script:outfitNames -contains [string]$data.outfit) {
      $script:manualOutfit = [string]$data.outfit
    }
    Update-DisplayedOutfit
  } catch {
  }
}

function Test-ParentAlive {
  try {
    $null = Get-Process -Id $script:ParentPid -ErrorAction Stop
    return $true
  } catch {
    return $false
  }
}

function Close-Pet {
  if ($script:closing) { return }
  $script:closing = $true
  if ($script:timer -ne $null) {
    try { $script:timer.Stop() } catch {}
  }
  if ($script:menu -ne $null) {
    try { $script:menu.IsOpen = $false } catch {}
  }
  if ($script:window -ne $null) {
    try { $script:window.Close() } catch {}
  }
}

function New-PetMenu {
  $menu = New-Object System.Windows.Controls.ContextMenu

  $follow = New-Object System.Windows.Controls.MenuItem
  $follow.Header = '跟随当前模型'
  $follow.IsCheckable = $true
  $follow.Tag = ''
  $follow.Add_Click({
    param($sender, $eventArgs)
    Set-ManualOutfit ''
  })
  $menu.Items.Add($follow) | Out-Null
  $script:followItem = $follow

  $outfitHeader = New-Object System.Windows.Controls.MenuItem
  $outfitHeader.Header = '换装'
  foreach ($name in $script:menuOutfitNames) {
    $item = New-Object System.Windows.Controls.MenuItem
    $item.Header = $script:outfitLabels[$name]
    $item.IsCheckable = $true
    $item.Tag = $name
    $item.Add_Click({
      param($sender, $eventArgs)
      Set-ManualOutfit ([string]$sender.Tag)
    })
    $outfitHeader.Items.Add($item) | Out-Null
    $script:outfitMenuItems[$name] = $item
  }
  $menu.Items.Add($outfitHeader) | Out-Null

  $sizeHeader = New-Object System.Windows.Controls.MenuItem
  $sizeHeader.Header = '大小'
  foreach ($percent in @(70, 85, 100, 115, 130, 150)) {
    $item = New-Object System.Windows.Controls.MenuItem
    $item.Header = ([string]$percent + '%')
    $item.IsCheckable = $true
    $item.Tag = [string]$percent
    $item.Add_Click({
      param($sender, $eventArgs)
      Set-PetSize ([int]$sender.Tag)
    })
    $sizeHeader.Items.Add($item) | Out-Null
    $script:sizeMenuItems[[string]$percent] = $item
  }
  $menu.Items.Add($sizeHeader) | Out-Null

  $separator = New-Object System.Windows.Controls.Separator
  $menu.Items.Add($separator) | Out-Null

  $closeItem = New-Object System.Windows.Controls.MenuItem
  $closeItem.Header = '回到输入框'
  $closeItem.Add_Click({
    param($sender, $eventArgs)
    Start-PetReturn 'menu-return'
  })
  $menu.Items.Add($closeItem) | Out-Null

  $menu.Add_Opened({
    $script:menuOpen = $true
    if ($script:followItem -ne $null) {
      $script:followItem.IsChecked = [string]::IsNullOrWhiteSpace($script:manualOutfit)
    }
    foreach ($key in $script:outfitMenuItems.Keys) {
      $script:outfitMenuItems[$key].IsChecked = ($script:manualOutfit -eq [string]$key)
    }
    foreach ($key in $script:sizeMenuItems.Keys) {
      $script:sizeMenuItems[$key].IsChecked = ($script:scalePercent -eq [int]$key)
    }
  })
  $menu.Add_Closed({
    $script:menuOpen = $false
    Update-ClickThrough
  })
  return $menu
}

function Get-WorkAreaDipForPoint($pointer) {
  $scale = Get-PetDpiScale
  if ($scale -le 0) { $scale = 1.0 }
  $physicalX = [int][Math]::Round([double]$pointer.X * $scale)
  $physicalY = [int][Math]::Round([double]$pointer.Y * $scale)
  $screen = [System.Windows.Forms.Screen]::FromPoint([System.Drawing.Point]::new($physicalX, $physicalY))
  $area = $screen.WorkingArea
  return @{
    Left = ([double]$area.Left / $scale)
    Top = ([double]$area.Top / $scale)
    Width = ([double]$area.Width / $scale)
    Height = ([double]$area.Height / $scale)
  }
}

function Get-PetAnchorOffset {
  return @{
    X = ([double]$script:window.Width / 2.0)
    Y = ([double]$script:marginTop + ([double]$script:visibleHeight * 0.45))
  }
}

function Set-PetWindowAtPointer($pointer) {
  if ($script:window -eq $null -or $pointer -eq $null) { return }
  $anchor = Get-PetAnchorOffset
  $left = [double]$pointer.X - [double]$anchor.X
  $top = [double]$pointer.Y - [double]$anchor.Y
  $area = Get-WorkAreaDipForPoint $pointer
  $minLeft = [double]$area.Left
  $maxLeft = [double]$area.Left + [double]$area.Width - [double]$script:window.Width
  $minTop = [double]$area.Top
  $maxTop = [double]$area.Top + [double]$area.Height - [double]$script:window.Height
  if ($maxLeft -lt $minLeft) { $maxLeft = $minLeft }
  if ($maxTop -lt $minTop) { $maxTop = $minTop }
  $script:window.Left = [Math]::Round([Math]::Min([Math]::Max($left, $minLeft), $maxLeft), 2)
  $script:window.Top = [Math]::Round([Math]::Min([Math]::Max($top, $minTop), $maxTop), 2)
}

function Get-DockSeatPosition {
  if ($null -eq $script:dockRect -or $script:window -eq $null) { return $null }
  $rect = $script:dockRect
  $anchor = Get-PetAnchorOffset
  return @{
    Left = ([double]$rect.x + ([double]$rect.width / 2.0) - [double]$anchor.X)
    Top = ([double]$rect.y + [double]$rect.height - [double]$anchor.Y - ([double]$script:visibleHeight * 0.32))
  }
}

function Start-PetReturn([string]$reason) {
  if ($script:phase -eq 'dock') { return }
  if ($script:phase -eq 'return') { return }
  Clear-ManualOutfit
  $script:transitionType = 'return'
  $script:transitionStart = [DateTime]::UtcNow
  $script:transitionDuration = 180
  $script:transitionStartLeft = [double]$script:window.Left
  $script:transitionStartTop = [double]$script:window.Top
  $script:transitionEndLeft = $script:transitionStartLeft
  $script:transitionEndTop = $script:transitionStartTop
  $seat = Get-DockSeatPosition
  if ($seat -ne $null) {
    $script:transitionEndLeft = [double]$seat.Left
    $script:transitionEndTop = [double]$seat.Top
  }
  $script:activePress = $false
  $script:pressMoved = $false
  $script:activeGestureId = ''
  $script:originPhase = 'dock'
  $script:phase = 'return'
  Set-ClickThrough $true
  Write-StatusFile
}

function Start-PetSettle {
  $script:transitionType = 'settle'
  $script:transitionStart = [DateTime]::UtcNow
  $script:transitionDuration = 260
  $script:phase = 'settle'
  $script:activePress = $false
  $script:pressMoved = $false
  $script:activeGestureId = ''
  Start-JellyRelease
  Write-StatusFile
}

function Invoke-PetPress($cmd) {
  $dockRect = Convert-DockRectValue $cmd.dockRect
  if ($null -ne $dockRect) { $script:dockRect = $dockRect }
  if ($cmd.autoOutfit -and ($script:outfitNames -contains [string]$cmd.autoOutfit)) {
    $script:autoOutfit = [string]$cmd.autoOutfit
  } elseif ($cmd.outfit -and ($script:outfitNames -contains [string]$cmd.outfit)) {
    $script:autoOutfit = [string]$cmd.outfit
  }
  if ($null -ne $cmd.modelName) { $script:modelLabel = [string]$cmd.modelName }
  if ($null -ne $cmd.providerName) { $script:providerLabel = [string]$cmd.providerName }
  Update-DisplayedOutfit
  if ($script:phase -ne 'dock') { return }

  $pointer = Convert-PointerValue $cmd.pointer
  if ($pointer -eq $null) {
    $cursor = Get-CursorDipPoint
    $pointer = @{ X = [double]$cursor.X; Y = [double]$cursor.Y }
  }
  $script:originPhase = 'dock'
  $script:activeGestureId = [string]$cmd.gestureId
  $script:pointer = $pointer
  $script:pressStartPointer = $pointer
  $script:pressMoved = $false
  $script:activePress = $true
  $script:hostPressButtonDown = (([PetNative.LayeredWindow]::GetAsyncKeyState(0x01) -band 0x8000) -ne 0)
  $script:hostPressStartedAt = [DateTime]::UtcNow
  $script:phase = 'press'
  Set-PetWindowAtPointer $pointer
  Show-PetWindow
  Set-ClickThrough $false
  Write-StatusFile
}

function Invoke-PetRelease($cmd) {
  $pointer = Convert-PointerValue $cmd.pointer
  if ($pointer -eq $null) {
    $cursor = Get-CursorDipPoint
    $pointer = @{ X = [double]$cursor.X; Y = [double]$cursor.Y }
  }
  $script:pointer = $pointer
  if ($script:phase -eq 'press') {
    if ($script:originPhase -eq 'desktop') {
      Complete-DesktopPress
      return
    }
    Start-PetReturn 'release-noop'
    return
  }
  if ($script:phase -eq 'air') {
    if (Test-PointInDock ([double]$pointer.X) ([double]$pointer.Y) 18.0) {
      Start-PetReturn 'release-snap-return'
    } else {
      Start-PetSettle
    }
    return
  }
}

function Invoke-PetCancel($cmd) {
  if ($script:phase -eq 'press' -or $script:phase -eq 'air') {
    if ($script:originPhase -eq 'desktop') {
      $script:window.Left = $script:desktopAnchorLeft
      $script:window.Top = $script:desktopAnchorTop
      $script:phase = 'desktop'
      $script:activePress = $false
      $script:pressMoved = $false
      $script:activeGestureId = ''
      Start-JellyRelease
      Write-StatusFile
      return
    }
    Start-PetReturn 'cancel'
    return
  }
  if ($script:phase -eq 'settle' -or $script:phase -eq 'return') {
    if ($script:originPhase -eq 'desktop') {
      $script:window.Left = $script:desktopAnchorLeft
      $script:window.Top = $script:desktopAnchorTop
      $script:phase = 'desktop'
      $script:activePress = $false
      $script:pressMoved = $false
      $script:activeGestureId = ''
      Write-StatusFile
      return
    }
    Start-PetReturn 'cancel'
  }
}

function Complete-DesktopPress {
  $cursor = Get-CursorDipPoint
  $pointer = @{ X = [double]$cursor.X; Y = [double]$cursor.Y }
  $script:pointer = $pointer
  $moved = [bool]$script:pressMoved
  $script:activePress = $false
  $script:pressMoved = $false
  $script:activeGestureId = ''
  if (-not $moved) {
    $script:phase = 'desktop'
    $script:window.Left = $script:desktopAnchorLeft
    $script:window.Top = $script:desktopAnchorTop
    if ($null -ne $script:scaleTransform) {
      $script:scaleTransform.ScaleX = 1.05
      $script:scaleTransform.ScaleY = 0.90
    }
    Start-JellyRelease
    Write-StatusFile
    return
  }
  if (Test-PointInDock ([double]$pointer.X) ([double]$pointer.Y) 18.0) {
    Start-PetReturn 'drag-back-return'
  } else {
    Start-PetSettle
  }
}

function Update-PetTransition {
  if ($script:transitionType -eq '' -or $script:transitionDuration -le 0) { return }
  $elapsed = ([DateTime]::UtcNow - $script:transitionStart).TotalMilliseconds
  if ($script:transitionType -eq 'return') {
    if ($elapsed -ge $script:transitionDuration) {
      $script:phase = 'dock'
      $script:originPhase = 'dock'
      $script:transitionType = ''
      $script:activePress = $false
      $script:pressMoved = $false
      $script:activeGestureId = ''
      Hide-PetWindow
      Set-ClickThrough $true
      Write-StatusFile
      return
    }
    $progress = [Math]::Min(1.0, [Math]::Max(0.0, $elapsed / $script:transitionDuration))
    $ease = 1.0 - [Math]::Pow(1.0 - $progress, 3.0)
    $script:window.Left = $script:transitionStartLeft + (($script:transitionEndLeft - $script:transitionStartLeft) * $ease)
    $script:window.Top = $script:transitionStartTop + (($script:transitionEndTop - $script:transitionStartTop) * $ease)
    return
  }
  if ($script:transitionType -eq 'settle') {
    if ($elapsed -ge $script:transitionDuration) {
      $script:phase = 'desktop'
      $script:originPhase = 'desktop'
      $script:transitionType = ''
      Write-StatusFile
    }
  }
}

function Update-PetHostDrag {
  if (-not $script:activePress -or $script:originPhase -ne 'dock') { return }
  if ($script:phase -ne 'press' -and $script:phase -ne 'air') { return }
  $cursor = Get-CursorDipPoint
  $pointer = @{ X = [double]$cursor.X; Y = [double]$cursor.Y }
  $script:pointer = $pointer
  if ($script:phase -eq 'press') {
    $dx = [double]$pointer.X - [double]$script:pressStartPointer.X
    $dy = [double]$pointer.Y - [double]$script:pressStartPointer.Y
    $distance = [Math]::Sqrt(($dx * $dx) + ($dy * $dy))
    $leftDock = -not (Test-PointInDock ([double]$pointer.X) ([double]$pointer.Y) 0.0)
    if ($distance -ge 6.0 -or $leftDock) {
      $script:pressMoved = $true
      $script:phase = 'air'
      Write-StatusFile
    }
  }
  Set-PetWindowAtPointer $pointer
  if ($script:hostPressButtonDown) {
    $elapsed = ([DateTime]::UtcNow - $script:hostPressStartedAt).TotalMilliseconds
    $down = (([PetNative.LayeredWindow]::GetAsyncKeyState(0x01) -band 0x8000) -ne 0)
    if ($elapsed -gt 80 -and -not $down) {
      $script:hostPressButtonDown = $false
      $script:pointer = $pointer
      if ($script:phase -eq 'press') {
        Start-PetReturn 'release-fallback-noop'
      } elseif (Test-PointInDock ([double]$pointer.X) ([double]$pointer.Y) 18.0) {
        Start-PetReturn 'release-fallback-snap'
      } else {
        Start-PetSettle
      }
    }
  }
}

function Update-PetDesktopPress {
  if (-not $script:activePress -or $script:originPhase -ne 'desktop') { return }
  if ($script:phase -ne 'press' -and $script:phase -ne 'air') { return }
  $cursor = Get-CursorDipPoint
  $pointer = @{ X = [double]$cursor.X; Y = [double]$cursor.Y }
  $script:pointer = $pointer
  if ($script:phase -eq 'press') {
    $dx = [double]$pointer.X - [double]$script:pressStartPointer.X
    $dy = [double]$pointer.Y - [double]$script:pressStartPointer.Y
    if ([Math]::Sqrt(($dx * $dx) + ($dy * $dy)) -ge 6.0) {
      $script:pressMoved = $true
      $script:phase = 'air'
      Write-StatusFile
    }
  }
  $position = [System.Windows.Forms.Cursor]::Position
  $scale = $script:pressDpiScale
  if ($scale -le 0) { $scale = 1.0 }
  $script:window.Left = $script:desktopAnchorLeft + (([double]$position.X - [double]$script:pressCursorPhysical.PhysicalX) / $scale)
  $script:window.Top = $script:desktopAnchorTop + (([double]$position.Y - [double]$script:pressCursorPhysical.PhysicalY) / $scale)
  $down = (([PetNative.LayeredWindow]::GetAsyncKeyState(0x01) -band 0x8000) -ne 0)
  if (-not $down) {
    Complete-DesktopPress
  }
}

function Process-PetCommands {
  if (-not (Test-Path -LiteralPath $script:CommandDir)) { return }
  $files = @()
  try {
    $files = [System.IO.Directory]::GetFiles($script:CommandDir, 'cmd-*.json')
  } catch {
    return
  }
  if ($files.Length -eq 0) { return }
  [Array]::Sort($files, [System.StringComparer]::Ordinal)
  $changed = $false
  foreach ($file in $files) {
    $cmd = $null
    try {
      $raw = [System.IO.File]::ReadAllText($file)
      $cmd = $raw | ConvertFrom-Json
    } catch {
      $cmd = $null
    } finally {
      try { [System.IO.File]::Delete($file) } catch {}
    }
    if ($cmd -eq $null) { continue }
    [long]$seq = 0
    try {
      if ($null -ne $cmd.seq) { $seq = [long]$cmd.seq }
    } catch {
      $seq = 0
    }
    if ($seq -le $script:lastCommandSeq) { continue }
    $script:lastCommandSeq = $seq
    $changed = $true
    try {
      switch ([string]$cmd.type) {
        'press' { Invoke-PetPress $cmd }
        'release' { Invoke-PetRelease $cmd }
        'cancel' { Invoke-PetCancel $cmd }
      }
    } catch {
      try { [Console]::Error.WriteLine('pet command error: ' + $_.Exception.Message) } catch {}
    }
  }
  if ($changed) { Write-StatusFile }
}

function Start-Pet {
  Add-Type -AssemblyName PresentationFramework
  Add-Type -AssemblyName PresentationCore
  Add-Type -AssemblyName WindowsBase
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing
  Add-NativeTypes

  try { [void][PetNative.LayeredWindow]::SetProcessDpiAwarenessContext([IntPtr](-4)) } catch {}
  try { [void][PetNative.LayeredWindow]::SetProcessDPIAware() } catch {}

  foreach ($name in $script:outfitNames) {
    [void](Get-OutfitBitmap $name)
  }

  $window = New-Object System.Windows.Window
  $window.WindowStyle = [System.Windows.WindowStyle]::None
  $window.AllowsTransparency = $true
  $window.Background = [System.Windows.Media.Brushes]::Transparent
  $window.ResizeMode = [System.Windows.ResizeMode]::NoResize
  $window.ShowInTaskbar = $false
  $window.Topmost = $true
  $window.ShowActivated = $false
  $window.WindowStartupLocation = [System.Windows.WindowStartupLocation]::Manual
  $window.SizeToContent = [System.Windows.SizeToContent]::Manual
  $window.Opacity = 0
  $window.UseLayoutRounding = $true
  $window.Left = 0
  $window.Top = 0

  $image = New-Object System.Windows.Controls.Image
  $image.Stretch = [System.Windows.Media.Stretch]::Uniform
  $image.HorizontalAlignment = [System.Windows.HorizontalAlignment]::Stretch
  $image.VerticalAlignment = [System.Windows.VerticalAlignment]::Stretch
  $image.SnapsToDevicePixels = $true
  $script:scaleTransform = New-Object System.Windows.Media.ScaleTransform(1, 1)
  $image.RenderTransform = $script:scaleTransform
  $image.RenderTransformOrigin = [System.Windows.Point]::new(0.5, 1.0)
  try {
    [System.Windows.Media.RenderOptions]::SetBitmapScalingMode($image, [System.Windows.Media.BitmapScalingMode]::HighQuality)
  } catch {}
  $canvas = New-Object System.Windows.Controls.Canvas
  $canvas.Background = $null
  $window.Content = $canvas
  [void]$canvas.Children.Add($image)
  $script:window = $window
  $script:image = $image
  $script:canvas = $canvas

  $entry = Get-OutfitBitmap 'deepseek'
  if ($entry -eq $null) { throw 'DeepSeek outfit image is missing.' }
  $script:currentWidth = [int]$entry.Width
  $script:currentHeight = [int]$entry.Height
  $script:currentPixels = $entry.Pixels
  $image.Source = $entry.Bitmap
  $script:currentOutfit = 'deepseek'
  Update-PetLayout

  $menu = New-PetMenu
  $window.ContextMenu = $menu
  $script:menu = $menu

  $image.Add_MouseLeftButtonDown({
    param($sender, $eventArgs)
    if ($script:closing -or $script:activePress) { return }
    if ($script:phase -ne 'desktop' -and $script:phase -ne 'settle') { return }
    if ($eventArgs.ButtonState -ne [System.Windows.Input.MouseButtonState]::Pressed) { return }
    $point = $eventArgs.GetPosition($script:window)
    if (-not (Test-ImageAlpha $point.X $point.Y)) { return }
    if ($script:phase -eq 'settle') {
      $script:transitionType = ''
      $script:transitionStart = [DateTime]::MinValue
      $script:transitionDuration = 0
    }
    $cursor = Get-CursorDipPoint
    $script:originPhase = 'desktop'
    $script:activeGestureId = 'pet-' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $script:pressStartPointer = @{ X = [double]$cursor.X; Y = [double]$cursor.Y }
    $script:pointer = @{ X = [double]$cursor.X; Y = [double]$cursor.Y }
    $script:desktopAnchorLeft = [double]$script:window.Left
    $script:desktopAnchorTop = [double]$script:window.Top
    $script:pressCursorPhysical = $cursor
    $script:pressDpiScale = [double]$cursor.Scale
    $script:pressMoved = $false
    $script:activePress = $true
    $script:phase = 'press'
    $script:jellyActive = $false
    $script:scaleTransform.ScaleX = 1.0
    $script:scaleTransform.ScaleY = 1.0
    Set-ClickThrough $false
    Write-StatusFile
    $eventArgs.Handled = $true
  })

  $window.Add_SourceInitialized({
    try {
      Set-ClickThrough $true
    } catch {
    }
  })

  $window.Add_Loaded({
    if ($script:initialized) { return }
    $script:initialized = $true
    try {
      Read-StateFile
      Read-ControlFile
      Update-DisplayedOutfit
      $script:phase = 'dock'
      $script:originPhase = 'dock'
      Hide-PetWindow
      $script:window.Opacity = 1.0
      $script:window.Topmost = $true
      Update-PetTooltip
      Write-StatusFile
      Write-ReadyFile 'ready'
    } catch {
      $position = ''
      if ($_.InvocationInfo -ne $null) {
        $position = ' @ line ' + [string]$_.InvocationInfo.ScriptLineNumber + ': ' + [string]$_.InvocationInfo.Line.Trim()
      }
      Write-ReadyFile ('error:' + $_.Exception.Message + $position)
      Close-Pet
      return
    }
  })

  $timer = New-Object System.Windows.Threading.DispatcherTimer
  $timer.Interval = [TimeSpan]::FromMilliseconds(16)
  $timer.Add_Tick({
    if ($script:closing) { return }
    $now = [DateTime]::UtcNow
    try {
      Process-PetCommands
      Update-PetTransition
      Update-PetHostDrag
      Update-PetDesktopPress
      Update-PetJelly
      if (($now - $script:lastStateRead).TotalMilliseconds -ge 500) {
        $script:lastStateRead = $now
        Read-StateFile
        Read-ControlFile
      }
      if (($now - $script:lastParentCheck).TotalMilliseconds -ge 1000) {
        $script:lastParentCheck = $now
        if (-not (Test-ParentAlive)) {
          Close-Pet
          return
        }
      }
      if (($now - $script:lastTickClickThrough).TotalMilliseconds -ge 30) {
        $script:lastTickClickThrough = $now
        Update-ClickThrough
      }
    } catch {
      try { [Console]::Error.WriteLine('pet tick error: ' + $_.Exception.Message) } catch {}
    }
  })
  $timer.Start()
  $script:timer = $timer

  $window.Add_Closed({
    if ($script:timer -ne $null) { $script:timer.Stop() }
  })

  $app = New-Object System.Windows.Application
  $app.ShutdownMode = [System.Windows.ShutdownMode]::OnMainWindowClose
  [void]$app.Run($window)
}

try {
  if (-not (Test-Path -LiteralPath $OutfitDir)) {
    throw ('Outfit directory not found: ' + $OutfitDir)
  }
  Start-Pet
} catch {
  Write-ReadyFile ('error:' + $_.Exception.Message)
  exit 1
}
