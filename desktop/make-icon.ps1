$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
function New-PereletImage([int]$Size) {
    $image = [Drawing.Bitmap]::new($Size,$Size)
    $graphics = [Drawing.Graphics]::FromImage($image)
    $graphics.SmoothingMode = [Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $graphics.PixelOffsetMode = [Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $graphics.ScaleTransform($Size / 256.0,$Size / 256.0)
    $path = [Drawing.Drawing2D.GraphicsPath]::new()
    foreach ($corner in @(@(4,4,180),@(140,4,270),@(140,140,0),@(4,140,90))) {
        $path.AddArc($corner[0],$corner[1],112,112,$corner[2],90)
    }
    $path.CloseFigure()
    $sky = [Drawing.Drawing2D.LinearGradientBrush]::new(
        [Drawing.Point]::new(68,-32),[Drawing.Point]::new(186,285),
        [Drawing.Color]::FromArgb(54,180,255),[Drawing.Color]::FromArgb(32,59,202))
    $graphics.FillPath($sky,$path)
    function Add-PereletWing([string]$Color, [int[]]$Points) {
        [Drawing.Point[]]$polygon = for ($i=0; $i -lt $Points.Count; $i+=2) {
            [Drawing.Point]::new($Points[$i],$Points[$i+1])
        }
        $brush = [Drawing.SolidBrush]::new([Drawing.ColorTranslator]::FromHtml($Color))
        $graphics.FillPolygon($brush,$polygon)
        $brush.Dispose()
    }
    Add-PereletWing '#1144a4' @(37,129, 224,58, 158,211, 116,181, 82,199, 89,150)
    Add-PereletWing '#88ceff' @(91,137, 224,55, 85,188)
    Add-PereletWing '#387dda' @(85,188, 112,150, 148,155)
    Add-PereletWing '#ffffff' @(31,115, 224,55, 91,138)
    Add-PereletWing '#e4f6ff' @(111,150, 224,55, 158,201)
    Add-PereletWing '#c0e8ff' @(111,150, 224,55, 136,177)
    $stream = [IO.MemoryStream]::new()
    $image.Save($stream,[Drawing.Imaging.ImageFormat]::Png)
    $data = $stream.ToArray()
    $stream.Dispose()
    $sky.Dispose()
    $graphics.Dispose()
    $path.Dispose()
    $image.Dispose()
    return ,$data
}
$sizes = @(16,24,32,48,64,128,256)
$writer = [IO.BinaryWriter]::new([IO.File]::Create((Join-Path $PSScriptRoot 'icon.ico')))
try {
    $writer.Write([uint16]0)
    $writer.Write([uint16]1)
    $writer.Write([uint16]$sizes.Count)
    $offset = 6 + 16 * $sizes.Count
    $frames = @{}
    foreach ($size in $sizes) {
        $bytes = New-PereletImage $size
        $frames[$size] = $bytes
        $writer.Write([byte]($size % 256))
        $writer.Write([byte]($size % 256))
        $writer.Write([uint16]0)
        $writer.Write([uint16]1)
        $writer.Write([uint16]32)
        $writer.Write([uint32]$bytes.Length)
        $writer.Write([uint32]$offset)
        $offset += $bytes.Length
    }
    foreach ($size in $sizes) { $writer.Write([byte[]]$frames[$size]) }
    [IO.File]::WriteAllBytes((Join-Path $PSScriptRoot 'renderer/mark.png'),$frames[256])
} finally {
    $writer.Dispose()
}
