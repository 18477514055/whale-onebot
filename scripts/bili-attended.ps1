# Interactive Windows entry for the one-shot DM smoke. Secrets are never command arguments.
[CmdletBinding()]
param([switch]$Reply)
$ErrorActionPreference = 'Stop'
Push-Location (Join-Path $PSScriptRoot '..')
try {
    $env:BILI_SELF_ID = Read-Host 'Bilibili test bot UID'
    $env:BILI_PEER_ID = Read-Host 'Consenting test peer UID'
    if ($Reply) {
        $env:BILI_DEVICE_ID = Read-Host 'Installation UUIDv4 (Enter to generate one)'
        if (-not $env:BILI_DEVICE_ID) {
            $env:BILI_DEVICE_ID = [guid]::NewGuid().ToString()
            Write-Host ('Installation UUID (not secret; reuse next time): ' + $env:BILI_DEVICE_ID)
        }
    }
    $secret = Read-Host 'Test account Cookie (hidden, not saved)' -AsSecureString
    try { $env:BILI_COOKIE = [Net.NetworkCredential]::new('', $secret).Password } finally { $secret.Dispose() }
    if ($Reply) { & node scripts/bili-dm-smoke.mjs --reply } else { & node scripts/bili-dm-smoke.mjs }
    $code = $LASTEXITCODE
} finally {
    Remove-Item Env:BILI_COOKIE -ErrorAction SilentlyContinue
    Pop-Location
}
exit $code
