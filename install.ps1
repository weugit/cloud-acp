# One-line Windows Installer for cloud-acp
# Run in PowerShell:
#   irm https://raw.githubusercontent.com/weugit/cloud-acp/main/install.ps1 | iex

$ErrorActionPreference = "Stop"
$ReleaseUrl = "https://github.com/weugit/cloud-acp/releases/latest/download/cloud-acp.tgz"

Write-Host ""
Write-Host "=== Installing cloud-acp from GitHub Releases ===" -ForegroundColor Cyan

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host "Error: Node.js (>= 18.18) is required. Install from https://nodejs.org/" -ForegroundColor Red
    exit 1
}

Write-Host "Downloading & installing latest release..." -ForegroundColor Yellow
npm install -g $ReleaseUrl

Write-Host ""
Write-Host "=== Installation complete! ===" -ForegroundColor Green
Write-Host "Opening Visual Browser Login Dashboard (`cloud-acp setup`)..." -ForegroundColor Cyan
Write-Host "Next step in T3 Code -> Settings -> Providers -> Local ACP command:" -ForegroundColor White
Write-Host "  Executable: cloud-acp" -ForegroundColor Gray
Write-Host "  Arguments:  --vendor" -ForegroundColor Gray
Write-Host "              smart-router" -ForegroundColor Gray
Write-Host ""

cloud-acp setup
