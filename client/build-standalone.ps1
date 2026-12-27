param(
  [string]$Out = "client/bin/tcd-client.exe"
)
$ErrorActionPreference = "Stop"

$repoRoot = Resolve-Path (Join-Path $PSScriptRoot "..")
Push-Location $repoRoot
try {
  Write-Host "1/3 Building preview renderers..."
  npm run build:preview

  $embedDir = Join-Path $repoRoot "client/internal/webui/embedded_public"
  if (Test-Path $embedDir) { Remove-Item -Recurse -Force $embedDir }
  Write-Host "2/3 Copying public/ assets for single-binary embed..."
  Copy-Item -Recurse -Force (Join-Path $repoRoot "public") $embedDir

  Write-Host "3/3 Compiling standalone tcd-client (-tags embed_public)..."
  $outPath = if ([System.IO.Path]::IsPathRooted($Out)) { $Out } else { Join-Path $repoRoot $Out }
  go -C client build -tags embed_public -o $outPath ./cmd/tcd-client
  Write-Host "Done: $outPath"
} finally {
  $embedDir = Join-Path $repoRoot "client/internal/webui/embedded_public"
  if (Test-Path $embedDir) { Remove-Item -Recurse -Force $embedDir }
  Pop-Location
}
