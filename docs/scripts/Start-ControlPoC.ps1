param(
    [Parameter(Mandatory = $true)][string]$ConfigPath,
    [ValidateRange(1024, 65535)][int]$Port = 8766
)

$ErrorActionPreference = 'Stop'
if (-not $env:ARKPETS_CONTROL_TOKEN) {
    throw '请先设置 ARKPETS_CONTROL_TOKEN，桥接器使用相同值。'
}
$configFile = (Resolve-Path $ConfigPath).Path
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$tempRoot = Join-Path ([IO.Path]::GetTempPath()) 'opencode'
if (-not (Test-Path $tempRoot)) { $tempRoot = [IO.Path]::GetTempPath() }
$runDirectory = Join-Path $tempRoot ('arkpets-control-poc-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $runDirectory | Out-Null
$initFile = Join-Path $runDirectory 'poc.init.gradle'
# Keeps runtime logs and configuration outside the repository.
$initScript = @'
gradle.projectsEvaluated {
    def desktop = gradle.rootProject.project(':desktop')
    desktop.tasks.register('controlPocRun', JavaExec) {
        dependsOn desktop.tasks.named('classes')
        mainClass = 'cn.harryh.arkpets.EmbeddedLauncher'
        classpath = desktop.sourceSets.main.runtimeClasspath
        workingDir = System.getenv('ARKPETS_POC_RUNTIME')
        args '--config', System.getenv('ARKPETS_POC_CONFIG')
        jvmArgs '-Dfile.encoding=UTF-8'
    }
}
'@
[IO.File]::WriteAllText($initFile, $initScript, [Text.UTF8Encoding]::new($false))
$oldPort = $env:ARKPETS_CONTROL_PORT
$oldRuntime = $env:ARKPETS_POC_RUNTIME
$oldConfig = $env:ARKPETS_POC_CONFIG
try {
    $env:ARKPETS_CONTROL_PORT = "$Port"
    $env:ARKPETS_POC_RUNTIME = $runDirectory
    $env:ARKPETS_POC_CONFIG = $configFile
    Write-Host "PoC 运行目录：$runDirectory"
    Push-Location $repoRoot
    try {
        & './gradlew.bat' --no-daemon --init-script $initFile desktop:controlPocRun
        if ($LASTEXITCODE -ne 0) { throw "桌宠进程退出，Gradle 退出码：$LASTEXITCODE" }
    } finally { Pop-Location }
} finally {
    $env:ARKPETS_CONTROL_PORT = $oldPort
    $env:ARKPETS_POC_RUNTIME = $oldRuntime
    $env:ARKPETS_POC_CONFIG = $oldConfig
}
