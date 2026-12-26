# Installs the built plugin (dist/plugin) into an Obsidian vault.
# Touches ONLY <vault>\.obsidian\plugins\canvoyage\. Never edits app.json, community-plugins.json, workspace.json or any note.
# An existing copy of the plugin is moved to a timestamped backup folder next to this repository first.
param(
    [string]$Vault = $env:CANVOYAGE_VAULT,
    [string]$PluginId = "canvoyage"
)
$ErrorActionPreference = "Stop"
if ([string]::IsNullOrWhiteSpace($Vault)) { throw "Give the vault folder: -Vault <path> (or set the CANVOYAGE_VAULT environment variable)." }
$repo = Split-Path -Parent $PSScriptRoot
$dist = Join-Path $repo "dist\plugin"
foreach ($f in "main.js", "manifest.json", "styles.css") {
    if (-not (Test-Path -LiteralPath (Join-Path $dist $f))) { throw "Missing $f in $dist. Run: node scripts/build-plugin.mjs" }
}
if (-not (Test-Path -LiteralPath (Join-Path $Vault ".obsidian"))) { throw "Not an Obsidian vault (no .obsidian folder): $Vault" }
$pluginsDir = Join-Path $Vault ".obsidian\plugins"
$target = Join-Path $pluginsDir $PluginId
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
if (Test-Path -LiteralPath $target) {
    $backupRoot = Join-Path $repo "_backups\plugin-before-install"
    New-Item -ItemType Directory -Force -Path $backupRoot | Out-Null
    $backup = Join-Path $backupRoot "$PluginId-$stamp"
    Copy-Item -LiteralPath $target -Destination $backup -Recurse
    "Previous plugin copy saved to: $backup"
}
New-Item -ItemType Directory -Force -Path $target | Out-Null
foreach ($f in "main.js", "manifest.json", "styles.css") {
    Copy-Item -LiteralPath (Join-Path $dist $f) -Destination (Join-Path $target $f) -Force
}
foreach ($f in "main.js", "manifest.json", "styles.css") {
    $a = (Get-FileHash -LiteralPath (Join-Path $dist $f) -Algorithm SHA256).Hash
    $b = (Get-FileHash -LiteralPath (Join-Path $target $f) -Algorithm SHA256).Hash
    if ($a -ne $b) { throw "Hash mismatch after copy: $f" }
}
"Installed to: $target"
"Next (you, in Obsidian): Settings -> Community plugins -> turn off Restricted mode -> enable 'Canvoyage'."
