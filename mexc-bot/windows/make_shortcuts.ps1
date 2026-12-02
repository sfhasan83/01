# Creates desktop shortcuts for the MEXC bot scripts in this folder.
$desktop = [Environment]::GetFolderPath('Desktop')
$shell = New-Object -ComObject WScript.Shell
foreach ($name in @('Signals Dashboard', 'Start Paper Trading', 'Backtest Report', 'Bot Log')) {
    $lnk = $shell.CreateShortcut((Join-Path $desktop "MEXC Bot - $name.lnk"))
    $lnk.TargetPath = Join-Path $PSScriptRoot "$name.bat"
    $lnk.WorkingDirectory = $PSScriptRoot
    $lnk.Save()
}
Write-Host "Shortcuts created on $desktop"
