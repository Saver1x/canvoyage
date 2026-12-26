# Packs the built plugin into one zip for friends: dist\canvoyage-plugin-<version>.zip containing the folder canvoyage\{main.js,manifest.json,styles.css}.
# They unzip it into <their vault>\.obsidian\plugins\ (see docs\FRIENDS-GUIDE.ru.md). Run after: node scripts\build-plugin.mjs
# The entries are written with forward slashes (Compress-Archive in Windows PowerShell 5.1 writes backslashes, which some unzip tools mishandle).
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$repo = Split-Path -Parent $PSScriptRoot
$dist = Join-Path $repo "dist\plugin"
$files = "main.js", "manifest.json", "styles.css"
foreach ($f in $files) {
    if (-not (Test-Path -LiteralPath (Join-Path $dist $f))) { throw "Missing $f in $dist. Run: node scripts/build-plugin.mjs" }
}
$manifest = Get-Content -LiteralPath (Join-Path $dist "manifest.json") -Raw | ConvertFrom-Json
$zipPath = Join-Path $repo ("dist\canvoyage-plugin-" + $manifest.version + ".zip")
if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }
$zip = [IO.Compression.ZipFile]::Open($zipPath, [IO.Compression.ZipArchiveMode]::Create)
try {
    foreach ($f in $files) {
        $entry = $zip.CreateEntry(($manifest.id + "/" + $f), [IO.Compression.CompressionLevel]::Optimal)
        $in = [IO.File]::OpenRead((Join-Path $dist $f))
        $out = $entry.Open()
        try { $in.CopyTo($out) } finally { $out.Dispose(); $in.Dispose() }
    }
} finally {
    $zip.Dispose()
}
"Packed: $zipPath"
"SHA-256: " + (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash
