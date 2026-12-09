param(
    [ValidateSet("Enable", "Disable", "Status", "Run")]
    [string]$Mode = "Status"
)

$ErrorActionPreference = "Stop"
$workspaceRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..")).Path
$registryPath = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
$entryName = "SpielkisteWeb"
$startupCommand = 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $PSCommandPath + '" -Mode Run'

if ($Mode -eq "Run") {
    $nodePath = (Get-Command node.exe -ErrorAction Stop).Source
    $serviceScript = Join-Path $PSScriptRoot "sfx-service.mjs"
    $logDirectory = Join-Path $workspaceRoot ".output\web-service"
    New-Item -ItemType Directory -Path $logDirectory -Force | Out-Null
    $env:PORT = "4320"
    $env:SFX_OPEN_BROWSER = "0"
    $env:SFX_FORCE_REFRESH = "0"
    Start-Process -FilePath $nodePath -ArgumentList @(('"' + $serviceScript + '"')) -WorkingDirectory $workspaceRoot -WindowStyle Hidden -RedirectStandardOutput (Join-Path $logDirectory "supervisor.log") -RedirectStandardError (Join-Path $logDirectory "supervisor.err.log") | Out-Null
    exit 0
}

if ($Mode -eq "Enable") {
    if ($startupCommand.Length -gt 260) { throw "Workspace path is too long for the Windows sign-in startup entry." }
    if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot "sfx-service.mjs"))) { throw "Missing Spielkiste web service." }
    Get-Command node.exe -ErrorAction Stop | Out-Null
    New-Item -Path $registryPath -Force | Out-Null
    New-ItemProperty -Path $registryPath -Name $entryName -PropertyType String -Value $startupCommand -Force | Out-Null
    $desktopPath = [Environment]::GetFolderPath("Desktop")
    $webShortcutName = 'Spielkiste ' + [char]0x7F51 + [char]0x9875 + [char]0x7248 + '.lnk'
    $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $desktopPath $webShortcutName))
    $shortcut.TargetPath = Join-Path $workspaceRoot "Spielkiste.bat"
    $shortcut.WorkingDirectory = $workspaceRoot
    $shortcut.Description = "Start or reopen the local Spielkiste web workspace"
    $shortcut.WindowStyle = 7
    $shortcut.IconLocation = Join-Path $workspaceRoot "src\ui\public\assets\spielkiste.ico"
    $shortcut.Save()
}

if ($Mode -eq "Disable") {
    Remove-ItemProperty -Path $registryPath -Name $entryName -ErrorAction SilentlyContinue
}

$installed = (Get-ItemProperty -Path $registryPath -Name $entryName -ErrorAction SilentlyContinue).$entryName
[pscustomobject]@{
    enabled = ($installed -eq $startupCommand)
    command = $installed
    url = "http://127.0.0.1:4320/sfx?new=1"
    serviceState = Join-Path $workspaceRoot ".output\web-service\4320\state.json"
} | ConvertTo-Json
