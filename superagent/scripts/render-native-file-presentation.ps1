$ErrorActionPreference = 'Stop'
$projectDirectory = Split-Path -Parent $PSScriptRoot
$base = Join-Path $projectDirectory '.cache\native-file-m23-presentation'
$ownedApplication = -not (Get-Process POWERPNT -ErrorAction SilentlyContinue)
$powerpoint = New-Object -ComObject PowerPoint.Application
try {
  foreach ($version in @('original','updated')) {
    $deckPath = (Resolve-Path -LiteralPath (Join-Path $base ($version + '.pptx'))).Path
    $images = Join-Path $base $version
    New-Item -ItemType Directory -Path $images -Force | Out-Null
    $deck = $powerpoint.Presentations.Open($deckPath, $true, $false, $false)
    try {
      if ($deck.Slides.Count -ne 12) { throw 'Slide count changed.' }
      foreach ($number in @(2,7,9,11)) {
        $deck.Slides.Item($number).Export((Join-Path $images ('slide-' + $number + '.png')), 'PNG', 1600, 900)
      }
    } finally { $deck.Close(); [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($deck) }
  }
} finally {
  if ($ownedApplication) { $powerpoint.Quit() }
  [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($powerpoint)
}
Write-Output 'Rendered original and updated slides 2, 7, 9, 11 without opening a presentation window.'
