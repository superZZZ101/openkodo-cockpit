param(
  [Parameter(Mandatory = $true)][string]$StatePath,
  [Parameter(Mandatory = $true)][string]$ControlPath,
  [Parameter(Mandatory = $true)][int]$ParentPid,
  [Parameter(Mandatory = $true)][string]$ReadyPath,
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
$script:ParentPid = $ParentPid
$script:OutfitDir = $OutfitDir
$script:BaseHeight = [Math]::Max(100, $BaseHeight)
$script:closing = $false
$script:menuOpen = $false
$script:dragging = $false
$script:clickThrough = $null
$script:window = $null
$script:image = $null
$script:menu = $null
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
$script:pressActive = $false
$script:pressCursor = $null
$script:pressLeft = 0
$script:pressTop = 0
$script:pressDpiScale = 1.0
$script:jellyActive = $false
$script:jellyStart = [DateTime]::MinValue
$script:lastParentCheck = [DateTime]::MinValue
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
  $hwnd = [System.Windows.Interop.WindowInteropHelper]::new($script:window).Handle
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
  if ($script:window -eq $null -or $script:closing -or $script:menuOpen -or $script:dragging -or $script:jellyActive) { return }
  $opaque = Test-CursorOpaque
  Set-ClickThrough (-not $opaque)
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

function Update-PetDragFromCursor {
  if (-not $script:pressActive -or $script:window -eq $null) { return }
  $cursor = [System.Windows.Forms.Cursor]::Position
  if ($script:pressCursor -eq $null) { return }
  $scale = $script:pressDpiScale
  if ($scale -le 0) { $scale = 1.0 }
  $script:window.Left = $script:pressLeft + (($cursor.X - $script:pressCursor.X) / $scale)
  $script:window.Top = $script:pressTop + (($cursor.Y - $script:pressCursor.Y) / $scale)
}

function Stop-PetPress {
  if (-not $script:pressActive) { return }
  $script:pressActive = $false
  $script:dragging = $false
  try {
    [void]$script:window.ReleaseMouseCapture()
  } catch {
  }
  $script:jellyStart = [DateTime]::UtcNow
  $script:jellyActive = $true
  Update-ClickThrough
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
    Close-Pet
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

function Place-NearCursor {
  if ($script:window -eq $null) { return }
  $hwnd = [System.Windows.Interop.WindowInteropHelper]::new($script:window).Handle
  $dpi = [PetNative.LayeredWindow]::GetDpiForWindow($hwnd)
  if ($dpi -le 0) { $dpi = 96 }
  $scale = $dpi / 96.0
  $cursor = [System.Windows.Forms.Cursor]::Position
  $screen = [System.Windows.Forms.Screen]::FromPoint([System.Drawing.Point]::new($cursor.X, $cursor.Y))
  $area = $screen.WorkingArea
  $width = [double]$script:window.Width
  $height = [double]$script:window.Height
  $left = ($cursor.X / $scale) - ($width / 2.0)
  $anchorY = $script:marginTop + ($script:visibleHeight * 0.45)
  $top = ($cursor.Y / $scale) - $anchorY
  $minLeft = $area.Left / $scale
  $maxLeft = ($area.Right / $scale) - $width
  $minTop = $area.Top / $scale
  $maxTop = ($area.Bottom / $scale) - $height
  if ($maxLeft -lt $minLeft) { $maxLeft = $minLeft }
  if ($maxTop -lt $minTop) { $maxTop = $minTop }
  $script:window.Left = [Math]::Min([Math]::Max($left, $minLeft), $maxLeft)
  $script:window.Top = [Math]::Min([Math]::Max($top, $minTop), $maxTop)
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
    if ($script:pressActive) { return }
    if ($eventArgs.ButtonState -ne [System.Windows.Input.MouseButtonState]::Pressed) { return }
    $point = $eventArgs.GetPosition($script:window)
    if (-not (Test-ImageAlpha $point.X $point.Y)) { return }
    $hwnd = [System.Windows.Interop.WindowInteropHelper]::new($script:window).Handle
    $dpi = [PetNative.LayeredWindow]::GetDpiForWindow($hwnd)
    if ($dpi -le 0) { $dpi = 96 }
    $script:pressActive = $true
    $script:dragging = $true
    $script:pressCursor = [System.Windows.Forms.Cursor]::Position
    $script:pressLeft = [double]$script:window.Left
    $script:pressTop = [double]$script:window.Top
    $script:pressDpiScale = $dpi / 96.0
    Set-ClickThrough $false
    $script:jellyActive = $false
    $script:scaleTransform.ScaleX = 1.06
    $script:scaleTransform.ScaleY = 0.86
    $eventArgs.Handled = $true
  })

  $window.Add_MouseMove({
    param($sender, $eventArgs)
    if (-not $script:pressActive) { return }
    if ($eventArgs.LeftButton -ne [System.Windows.Input.MouseButtonState]::Pressed) {
      Stop-PetPress
      return
    }
    Update-PetDragFromCursor
  })

  $window.Add_MouseLeftButtonUp({
    param($sender, $eventArgs)
    if (-not $script:pressActive) { return }
    Stop-PetPress
    $eventArgs.Handled = $true
  })

  $window.Add_SourceInitialized({
    try {
      Set-ClickThrough $true
    } catch {
    }
  })

  $window.Add_Loaded({
    try {
      Read-StateFile
      Read-ControlFile
      Update-DisplayedOutfit
      Place-NearCursor
      $script:window.Opacity = 1
      Update-PetTooltip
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
  $timer.Interval = [TimeSpan]::FromMilliseconds(30)
  $timer.Add_Tick({
    if ($script:closing) { return }
    Update-PetJelly
    if ($script:pressActive) {
      $pressed = ([PetNative.LayeredWindow]::GetAsyncKeyState(0x01) -band 0x8000) -ne 0
      if (-not $pressed) {
        Stop-PetPress
      } else {
        Update-PetDragFromCursor
      }
    }
    $now = [DateTime]::UtcNow
    if (($now - $script:lastParentCheck).TotalMilliseconds -ge 1000) {
      $script:lastParentCheck = $now
      if (-not (Test-ParentAlive)) {
        Close-Pet
        return
      }
      Read-StateFile
      Read-ControlFile
    }
    Update-ClickThrough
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
