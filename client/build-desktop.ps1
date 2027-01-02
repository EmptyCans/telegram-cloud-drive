param(
  [string]$OutDesktop = "client/bin/tcd-desktop.exe",
  [string]$OutCLI = "client/bin/tcd-client.exe",
  [switch]$DesktopOnly
)
$ErrorActionPreference = "Stop"

$repoRoot = Resolve-Path (Join-Path $PSScriptRoot "..")
Push-Location $repoRoot
try {
  Write-Host "1/4 Building preview renderers..."
  npm run build:preview
  if ($LASTEXITCODE -ne 0) { throw "npm run build:preview failed with exit code $LASTEXITCODE" }

  $embedDir = Join-Path $repoRoot "client/internal/webui/embedded_public"
  if (Test-Path $embedDir) { Remove-Item -Recurse -Force $embedDir }
  Write-Host "2/4 Copying web/public/ assets for standalone embed..."
  Copy-Item -Recurse -Force (Join-Path $repoRoot "web/public") $embedDir

  $desktopPath = if ([System.IO.Path]::IsPathRooted($OutDesktop)) { $OutDesktop } else { Join-Path $repoRoot $OutDesktop }
  $desktopDir = Split-Path -Parent $desktopPath
  if (-not (Test-Path $desktopDir)) { New-Item -ItemType Directory -Force $desktopDir | Out-Null }
  $oldDesktopPath = "$desktopPath.old"
  if (Test-Path $oldDesktopPath) {
    Remove-Item -Force $oldDesktopPath -ErrorAction SilentlyContinue
  }
  if (Test-Path $desktopPath) {
    try {
      Remove-Item -Force $desktopPath -ErrorAction Stop
    } catch {
      Write-Host "    Note: $desktopPath is currently running; staging existing binary as $oldDesktopPath (restart app to apply update)..."
      Move-Item -Force $desktopPath $oldDesktopPath
    }
  }

  Write-Host "3/4 Compiling standalone tcd-desktop (-tags embed_public -ldflags '-s -w -H=windowsgui')..."
  go -C client build -tags embed_public -ldflags "-s -w -H=windowsgui" -o $desktopPath ./cmd/tcd-desktop
  if ($LASTEXITCODE -ne 0) { throw "tcd-desktop build failed with exit code $LASTEXITCODE" }
  Write-Host "    Built: $desktopPath"

  if (-not $DesktopOnly) {
    $cliPath = if ([System.IO.Path]::IsPathRooted($OutCLI)) { $OutCLI } else { Join-Path $repoRoot $OutCLI }
    Write-Host "4/4 Compiling standalone tcd-client (-tags embed_public)..."
    go -C client build -tags embed_public -ldflags "-s -w" -o $cliPath ./cmd/tcd-client
    if ($LASTEXITCODE -ne 0) { throw "tcd-client build failed with exit code $LASTEXITCODE" }
    Write-Host "    Built: $cliPath"
  }
  Write-Host "Done!"
} finally {
  $embedDir = Join-Path $repoRoot "client/internal/webui/embedded_public"
  if (Test-Path $embedDir) { Remove-Item -Recurse -Force $embedDir }
  Pop-Location
}
