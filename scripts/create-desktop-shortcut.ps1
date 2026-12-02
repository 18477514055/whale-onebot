<#
.SYNOPSIS
  在当前 Windows 用户桌面创建 Whale OneBot 桌面端快捷方式（指向已打包的便携版 .exe）。
#>
param(
  [Parameter(Mandatory=$true)][string]$TargetExe,
  [string]$IconPath = "",
  [string]$ShortcutName = "Whale OneBot.lnk"
)

$ErrorActionPreference = "Stop"
$desktop = [Environment]::GetFolderPath("Desktop")
$lnkPath = Join-Path $desktop $ShortcutName
if (Test-Path $lnkPath) { Remove-Item -Force $lnkPath }
$ws = New-Object -ComObject WScript.Shell
$sc = $ws.CreateShortcut($lnkPath)
$sc.TargetPath = (Resolve-Path $TargetExe).Path
$sc.WorkingDirectory = Split-Path -Parent $sc.TargetPath
$sc.Description = "Whale OneBot 跨端桌面控制台（支持本机 WSL2 免配对与多端 P2P 并控）"
if (-not $IconPath) {
  $repoIcons = Join-Path (Split-Path -Parent $PSScriptRoot) "desktop\icons\whale-onebot-app.ico"
  if (Test-Path $repoIcons) { $IconPath = $repoIcons }
}
if ($IconPath -and (Test-Path $IconPath)) {
  $sc.IconLocation = "$((Resolve-Path $IconPath).Path),0"
}
$sc.Save()

# 强制通知 Windows Explorer 刷新图标缓存（清理旧占位图缓存）
try {
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class WhaleShellNotify {
    [DllImport("shell32.dll", CharSet = CharSet.Auto, SetLastError = true)]
    public static extern void SHChangeNotify(uint wEventId, uint uFlags, IntPtr dwItem1, IntPtr dwItem2);
    public static void Refresh(string lnk) {
        IntPtr ptr = Marshal.StringToHGlobalUni(lnk);
        try { SHChangeNotify(0x00002000, 0x0005, ptr, IntPtr.Zero); } finally { Marshal.FreeHGlobal(ptr); }
        SHChangeNotify(0x08000000, 0x0000, IntPtr.Zero, IntPtr.Zero);
    }
}
"@ -ErrorAction SilentlyContinue
  [WhaleShellNotify]::Refresh($lnkPath)
} catch {}
try { & "$env:SystemRoot\System32\ie4uinit.exe" -show 2>$null | Out-Null } catch {}
Write-Output "SHORTCUT_CREATED: $lnkPath -> $($sc.TargetPath) [Icon=$($sc.IconLocation)]"
