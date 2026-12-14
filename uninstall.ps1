param(
    [string]$HomeDir = $env:USERPROFILE,
    [string]$ExtensionsDir = '',
    [string]$UserDataDir = '',
    [switch]$PurgeData
)
# 작업 현황(work-board) 제거: 설치 때 등록한 세 가지, Claude Code 최적화(원래 값으로), 프로그램 파일(<홈>\.claude\work-board\app)을 지운다.
# 현황 기록(sessions)은 남긴다. -PurgeData를 주면 <홈>\.claude\work-board 전체를 지운다. 설정 원본은 *.before-work-board.bak으로 남아 있다.
$ErrorActionPreference = 'Continue'
$ExtDisplayName = '작업 현황 (work-board)'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location -LiteralPath $env:TEMP  # 설치 폴더 안에서 실행해도 그 폴더를 지울 수 있게
$HomeDir = $HomeDir.TrimEnd('\', '/')
$root = Join-Path $HomeDir '.claude\work-board'
$app = Join-Path $root 'app'
if ($HomeDir -ne $env:USERPROFILE.TrimEnd('\', '/')) { $env:CLAUDE_CONFIG_DIR = Join-Path $HomeDir '.claude' }

function Find-Claude {
    $c = Get-Command claude -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($c) { return $c.Source }
    $list = @()
    $p = Join-Path $HomeDir '.local\bin\claude.exe'
    if (Test-Path -LiteralPath $p) { $list += Get-Item -LiteralPath $p }
    foreach ($r in @('.vscode\extensions', '.vscode-insiders\extensions', '.cursor\extensions', '.antigravity\extensions')) {
        $dir = Join-Path $HomeDir $r
        if (Test-Path -LiteralPath $dir) {
            Get-ChildItem -LiteralPath $dir -Directory -Filter 'anthropic.claude-code-*' -ErrorAction SilentlyContinue | ForEach-Object {
                $exe = Join-Path $_.FullName 'resources\native-binary\claude.exe'
                if (Test-Path -LiteralPath $exe) { $list += Get-Item -LiteralPath $exe }
            }
        }
    }
    # 버전 번호 순(2.1.341 > 2.1.9), 같으면 최근 설치 순
    $best = $list | Sort-Object @{ Expression = { $m = [regex]::Match($_.FullName, 'claude-code-(\d+(\.\d+){1,3})'); if ($m.Success) { [version]$m.Groups[1].Value } else { [version]'0.0' } } }, LastWriteTime -Descending | Select-Object -First 1
    if ($best) { return $best.FullName }
    return $null
}

# 받는 PC에 같은 이름의 다른 마켓플레이스·같은 ID의 다른 확장이 있으면 덮어쓰거나 지우지 않는다
function Test-ForeignMarket($claude, $mine) {
    $raw = & $claude plugin marketplace list --json 2>$null | Out-String
    try { $ms = $raw | ConvertFrom-Json } catch { return $false }
    foreach ($m in @($ms)) {
        if ($m.name -eq 'work-board-share') {
            $p = [string]$m.path
            if (-not $p -or ($p.TrimEnd('\', '/') -ne $mine.TrimEnd('\', '/'))) { return $true }
        }
    }
    return $false
}

function Test-ForeignExtension {
    $dir = if ($ExtensionsDir) { $ExtensionsDir } else { Join-Path $HomeDir '.vscode\extensions' }
    if (-not (Test-Path -LiteralPath $dir)) { return $false }
    foreach ($d in (Get-ChildItem -LiteralPath $dir -Directory -Filter 'local.work-board-panel-*' -ErrorAction SilentlyContinue)) {
        $pj = Join-Path $d.FullName 'package.json'
        if (-not (Test-Path -LiteralPath $pj)) { continue }
        try { $pkg = [IO.File]::ReadAllText($pj, [Text.Encoding]::UTF8) | ConvertFrom-Json } catch { return $true }
        if ($pkg.displayName -ne $ExtDisplayName) { return $true }
    }
    return $false
}

function Find-Code {
    $c = Get-Command code -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($c) { return $c.Source }
    foreach ($p in @("$env:LOCALAPPDATA\Programs\Microsoft VS Code\bin\code.cmd", "$env:ProgramFiles\Microsoft VS Code\bin\code.cmd")) {
        if (Test-Path -LiteralPath $p) { return $p }
    }
    return $null
}

function Find-Python {
    # py -3 → PATH의 python·python3 전부 → 기본 설치 위치 순. 실제 실행해 3.8 이상·Store 스텁 아님을 확인
    $tries = @()
    $launcher = Get-Command py -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($launcher) { $tries += , @($launcher.Source, '-3') }
    foreach ($n in @('python', 'python3')) {
        Get-Command $n -CommandType Application -All -ErrorAction SilentlyContinue | ForEach-Object { $tries += , @($_.Source) }
    }
    foreach ($base in @("$env:LOCALAPPDATA\Programs\Python", "$env:ProgramFiles")) {
        if (Test-Path -LiteralPath $base) {
            Get-ChildItem -LiteralPath $base -Directory -Filter 'Python3*' -ErrorAction SilentlyContinue | Sort-Object Name -Descending | ForEach-Object {
                $exe = Join-Path $_.FullName 'python.exe'
                if (Test-Path -LiteralPath $exe) { $tries += , @($exe) }
            }
        }
    }
    foreach ($t in $tries) {
        if ($t[0] -match 'WindowsApps') { continue }
        $a = @()
        if ($t.Length -gt 1) { $a += $t[1] }
        $a += @('-c', 'import sys; print(sys.executable if sys.version_info >= (3, 8) else str())')
        $out = & $t[0] @a 2>$null
        if ($LASTEXITCODE -eq 0 -and $out) {
            $exe = ($out | Select-Object -Last 1).Trim()
            if ($exe -and (Test-Path -LiteralPath $exe) -and ($exe -notmatch 'WindowsApps')) { return $exe }
        }
    }
    return $null
}

$claude = Find-Claude
if ($claude -and (Test-ForeignMarket $claude (Join-Path $app 'claude-mod'))) {
    Write-Host 'Claude Code 모드: 같은 이름의 다른 마켓플레이스라 건너뜀(손대지 않음)'
} elseif ($claude) {
    & $claude plugin uninstall 'work-board@work-board-share'
    & $claude plugin marketplace remove 'work-board-share'
    $cfg = if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { Join-Path $HomeDir '.claude' }
    $cache = Join-Path $cfg 'plugins\cache\work-board-share'
    if (Test-Path -LiteralPath $cache) { Remove-Item -LiteralPath $cache -Recurse -Force }
    Write-Host 'Claude Code 모드: 뺌'
}

$code = Find-Code
if ($code -and (Test-ForeignExtension)) {
    Write-Host 'VS Code 확장: 같은 ID의 다른 확장이라 건너뜀(손대지 않음)'
} elseif ($code) {
    $a = @('--uninstall-extension', 'local.work-board-panel')
    if ($ExtensionsDir) { $a += @('--extensions-dir', $ExtensionsDir) }
    if ($UserDataDir) { $a += @('--user-data-dir', $UserDataDir) }
    & $code @a
    Write-Host 'VS Code 확장: 뺌'
}

$helper = Join-Path $app 'mcp\config_helper.py'
if (-not (Test-Path -LiteralPath $helper)) { $helper = Join-Path $here 'mcp\config_helper.py' }
$py = Find-Python
if ($py -and (Test-Path -LiteralPath $helper)) {
    $tmp = Join-Path $env:TEMP ('work_board_config_helper_' + [IO.Path]::GetRandomFileName().Replace('.', '') + '.py')
    Copy-Item -LiteralPath $helper -Destination $tmp -Force
    & $py -I $tmp remove --home $HomeDir
    Remove-Item -LiteralPath $tmp -Force
}

# Claude Code 최적화 되돌리기: 설치 때 기록한 원래 값으로(그 뒤 사용자가 바꾼 값은 둠), CLAUDE.md는 관리 블록만 뺌
$state = Join-Path $app 'prefs-state.json'
$ph = Join-Path $app 'mcp\prefs_helper.py'
if ($py -and (Test-Path -LiteralPath $state) -and (Test-Path -LiteralPath $ph)) {
    $tmp2 = Join-Path $env:TEMP ('work_board_prefs_helper_' + [IO.Path]::GetRandomFileName().Replace('.', '') + '.py')
    Copy-Item -LiteralPath $ph -Destination $tmp2 -Force
    $out = & $py -I $tmp2 remove --state $state
    $rc = $LASTEXITCODE
    Remove-Item -LiteralPath $tmp2 -Force
    $out | ForEach-Object { Write-Host $_ }
    if ($rc -ne 0) {
        # 되돌리기가 일부 실패하면 기록을 남겨 다시 시도할 수 있게 한다
        Copy-Item -LiteralPath $state -Destination (Join-Path $root 'prefs-state.json') -Force
        Copy-Item -LiteralPath $ph -Destination (Join-Path $root 'prefs_helper.py') -Force
        Write-Host "주의: Claude Code 최적화 되돌리기가 일부 실패했습니다. 기록을 $root 에 남겼습니다(python prefs_helper.py remove --state prefs-state.json로 다시 시도)." -ForegroundColor Yellow
    }
} elseif (Test-Path -LiteralPath $state) {
    Copy-Item -LiteralPath $state -Destination (Join-Path $root 'prefs-state.json') -Force
    if (Test-Path -LiteralPath $ph) { Copy-Item -LiteralPath $ph -Destination (Join-Path $root 'prefs_helper.py') -Force }
    Write-Host "주의: Python을 찾지 못해 Claude Code 최적화를 되돌리지 못했습니다. 기록을 $root 에 남겼습니다." -ForegroundColor Yellow
}

# 모델 세대 자동 따라가기 끄기: 켜짐 기록만 지움(이미 올린 Codex 모델은 새 값 그대로, 원본은 config.toml.before-model-follow.bak)
$mfs = Join-Path $root 'model-follow.json'
if (Test-Path -LiteralPath $mfs) { Remove-Item -LiteralPath $mfs -Force; Write-Host '모델 세대 자동 따라가기: 끔' }

if (Test-Path -LiteralPath $root) {
    $target =if ($PurgeData -and -not (Test-Path -LiteralPath (Join-Path $root 'prefs-state.json'))) { $root } else { $app }
    if (Test-Path -LiteralPath $target) { Remove-Item -LiteralPath $target -Recurse -Force; Write-Host "지움: $target" }
    if (-not $PurgeData) { Write-Host "현황 기록은 남김: $root\sessions (모두 지우려면 uninstall.ps1 -PurgeData)" }
}
Write-Host '제거 끝. 열려 있는 VS Code·Claude Code·Codex·Antigravity는 다시 시작하면 반영됩니다.'
