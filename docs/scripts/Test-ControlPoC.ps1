param([string]$BaseUrl = 'http://127.0.0.1:8766')

$ErrorActionPreference = 'Stop'
if (-not $env:ARKPETS_CONTROL_TOKEN) { throw '请设置 ARKPETS_CONTROL_TOKEN。' }
$endpoint = [Uri]$BaseUrl
if ($endpoint.Scheme -ne 'http' -or $endpoint.Host -ne '127.0.0.1' -or $endpoint.UserInfo -or $endpoint.Query -or $endpoint.Fragment -or $endpoint.AbsolutePath -ne '/') {
    throw 'BaseUrl 必须是 http://127.0.0.1:<port>。'
}
$BaseUrl = $BaseUrl.TrimEnd('/')
$headers = @{ Authorization = 'Bearer ' + $env:ARKPETS_CONTROL_TOKEN }
function Request-Control([string]$Method, [string]$Path, $Body = $null) {
    $parameters = @{ Uri = "$BaseUrl$Path"; Method = $Method; Headers = $headers; TimeoutSec = 5; MaximumRedirection = 0 }
    if ($null -ne $Body) {
        $parameters.ContentType = 'application/json'
        $parameters.Body = $Body | ConvertTo-Json -Compress
    }
    Invoke-RestMethod @parameters
}
function Wait-Control([scriptblock]$Predicate, [int]$TimeoutMs = 10000) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        $state = Request-Control GET '/state'
        if (& $Predicate $state) { return $state }
        Start-Sleep -Milliseconds 100
    } while ($timer.ElapsedMilliseconds -lt $TimeoutMs)
    throw "状态等待超时：$($state | ConvertTo-Json -Compress)"
}

$initial = Request-Control GET '/state'
if ($initial.mode -ne 'auto') { throw '桌宠已被外部接管，请先释放控制后测试。' }
$actions = (Request-Control GET '/actions').actions
$idle = $actions | Where-Object { $_.type -eq 'idle' -and $_.modes -contains 'hold' } | Select-Object -First 1
$interact = $actions | Where-Object { $_.type -eq 'interact' -and $_.modes -contains 'once' } | Select-Object -First 1
if (-not $idle -or -not $interact) { throw '测试模型需要 idle/hold 和 interact/once。' }
$lease = $null
try {
    $requestId = [Guid]::NewGuid().ToString()
    $command = @{requestId=$requestId; action=$interact.id; mode='once'; leaseMs=15000}
    $accepted = Request-Control POST '/action' $command
    $lease = $accepted.leaseId
    if (-not $lease) { throw '缺少 leaseId。' }
    $command.leaseId = $lease
    $duplicate = Request-Control POST '/action' $command
    if ($duplicate.leaseId -ne $lease) { throw '重复请求改变了租约。' }
    $playing = Wait-Control { param($state) $state.currentAction -eq $interact.id -and $state.mode -eq 'external' -and $state.requestId -eq $requestId -and $state.status -eq 'applied' }
    Write-Host "互动已实际播放：$($playing.currentAction)"
    $settled = Wait-Control { param($state) $state.currentAction -eq $idle.id -and $state.mode -eq 'external' -and $state.requestId -eq $requestId }
    Write-Host "单次动作已回到待机：$($settled.currentAction)"
    Request-Control POST '/control/renew' @{leaseId=$lease; leaseMs=1000} | Out-Null
    $expired = Wait-Control { param($state) $state.mode -eq 'auto' } 4000
    $lease = $null
    Write-Host '租约到期后已恢复自主行为。'
    $holdRequestId = [Guid]::NewGuid().ToString()
    $accepted = Request-Control POST '/action' @{requestId=$holdRequestId; action=$idle.id; mode='hold'; leaseMs=5000}
    $lease = $accepted.leaseId
    if (-not $lease) { throw 'hold 响应缺少 leaseId。' }
    Wait-Control { param($state) $state.mode -eq 'external' -and $state.requestId -eq $holdRequestId -and $state.status -eq 'applied' -and $state.currentAction -eq $idle.id } 4000 | Out-Null
    $released = Request-Control POST '/control/release' @{leaseId=$lease}
    if ($released.released -ne $true) { throw '释放响应未确认成功。' }
    Wait-Control { param($state) $state.mode -eq 'auto' } 3000 | Out-Null
    $lease = $null
    Write-Host '显式释放成功，真实 HTTP/渲染状态检查通过。'
} finally {
    if ($lease) {
        try { Request-Control POST '/control/release' @{leaseId=$lease} | Out-Null }
        catch { Write-Warning "清理未完成，等待租约到期：$($_.Exception.Message)" }
    }
}
