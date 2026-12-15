param([string]$Destination = (Join-Path ([IO.Path]::GetTempPath()) 'arkpets-poc-amiya'))

$ErrorActionPreference = 'Stop'
$modelRevision = 'e65fb9147846b64bcf2df956b8cd8da77a51b9b8'
$baseUrl = "https://raw.githubusercontent.com/isHarryh/Ark-Models/$modelRevision/models/002_amiya"
New-Item -ItemType Directory -Force -Path $Destination | Out-Null
$modelDirectory = (Resolve-Path $Destination).Path
$files = @('build_char_002_amiya.atlas', 'build_char_002_amiya.skel', 'build_char_002_amiya.png')
foreach ($file in $files) {
    $target = Join-Path $modelDirectory $file
    if (Test-Path $target) { throw "目标文件已存在，请使用空目录：$target" }
}
if (Test-Path (Join-Path $modelDirectory 'config.json')) { throw '目标目录已有 config.json，请使用空目录。' }
foreach ($file in $files) {
    Invoke-WebRequest "$baseUrl/$file" -OutFile (Join-Path $modelDirectory $file) -TimeoutSec 60
}
$config = Get-Content (Join-Path $PSScriptRoot '../../assets/ArkPetsConfigDefault.json') -Raw | ConvertFrom-Json
$config.character_asset = $modelDirectory
$config.character_files = @{'.atlas'=$files[0]; '.skel'=$files[1]; '.png'=@($files[2])}
$config.character_label = 'PoC Amiya'
$config.enable_telemetry = $false
$config.logging_level = 'DEBUG'
$configPath = Join-Path $modelDirectory 'config.json'
[IO.File]::WriteAllText($configPath, ($config | ConvertTo-Json -Depth 8), [Text.UTF8Encoding]::new($false))
Write-Host "模型来源：isHarryh/Ark-Models@$modelRevision"
Write-Host "配置路径：$configPath"
