# Prepares a SECOND, throw-away Obsidian vault for trying Canvoyage as "a friend" on the same PC.
# It lives inside this project (default: <repo>\_testvault-friend), is empty except for the plugin, and lists the plugin as enabled in ITS OWN
# .obsidian folder. Your real vault is not touched. Open it in Obsidian with: vault switcher -> "Open folder as vault" -> choose that folder,
# then press "Turn on community plugins" (Obsidian's restricted mode is per vault and cannot be preset from a file).
# Safe to run again: the plugin files are refreshed from dist\plugin, anything you created in the test vault is left alone.
param(
    [string]$Folder = ""
)
$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot
if (-not $Folder) { $Folder = Join-Path $repo "_testvault-friend" }
$dist = Join-Path $repo "dist\plugin"
foreach ($f in "main.js", "manifest.json", "styles.css") {
    if (-not (Test-Path -LiteralPath (Join-Path $dist $f))) { throw "Missing $f in $dist. Run: node scripts/build-plugin.mjs" }
}
$plugin = Join-Path $Folder ".obsidian\plugins\canvoyage"
New-Item -ItemType Directory -Force -Path $plugin | Out-Null
foreach ($f in "main.js", "manifest.json", "styles.css") {
    Copy-Item -LiteralPath (Join-Path $dist $f) -Destination (Join-Path $plugin $f) -Force
}
$obsidian = Join-Path $Folder ".obsidian"
$utf8 = New-Object System.Text.UTF8Encoding($false)
# "Restricted mode" is not a file setting (Obsidian keeps it in its own storage per vault), so it cannot be switched off from here:
# on first open Obsidian asks to turn on community plugins; the list below makes the plugin start by itself right after that.
$enabled = Join-Path $obsidian "community-plugins.json"
if (-not (Test-Path -LiteralPath $enabled)) { [IO.File]::WriteAllText($enabled, '["canvoyage"]', $utf8) }
$welcome = Join-Path $Folder "Welcome.md"
if (-not (Test-Path -LiteralPath $welcome)) {
    [IO.File]::WriteAllText($welcome, "# Test vault for Canvoyage`n`nThis vault is only for trying the plugin as a second person.`n", $utf8)
}
"Test vault ready: $Folder"
"Open it in Obsidian: vault switcher (bottom left) -> 'Open folder as vault' -> choose the folder above."
