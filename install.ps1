param(
    [string]$HomeDir = $env:USERPROFILE,
    [string]$ExtensionsDir = '',
    [string]$UserDataDir = '',
    [switch]$SkipClaude,
    [switch]$SkipVSCode,
    [switch]$SkipMcp,
    [switch]$SkipOptimize,
    [switch]$Optimize,
    [string]$OptimizeChoice = ''
)
# 작업 현황(work-board) 설치: Claude Code 모드, VS Code 하단 탭 확장, Codex·Antigravity용 MCP 서버, Claude Code 최적화(기본 설정·토큰 절약 지침).
# 설치 위치: <홈>\.claude\work-board\app (현황 파일은 같은 폴더의 sessions)
$ErrorActionPreference = 'Continue'
$ExtDisplayName = '작업 현황 (work-board)'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$HomeDir = $HomeDir.TrimEnd('\', '/')
$app = Join-Path $HomeDir '.claude\work-board\app'
if ($HomeDir -ne $env:USERPROFILE.TrimEnd('\', '/')) { $env:CLAUDE_CONFIG_DIR = Join-Path $HomeDir '.claude' }
$result = [ordered]@{}

function Write-Step($t) { Write-Host ''; Write-Host "== $t" -ForegroundColor Cyan }
try { Get-ChildItem -LiteralPath $here -Recurse -File | Unblock-File } catch {}

function Find-Claude {
    $c = Get-Command claude -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($c) { return $c.Source }
    $list = @()
    $p = Join-Path $HomeDir '.local\bin\claude.exe'
    if (Test-Path -LiteralPath $p) { $list += Get-Item -LiteralPath $p }
    foreach ($root in @('.vscode\extensions', '.vscode-insiders\extensions', '.cursor\extensions', '.antigravity\extensions')) {
        $dir = Join-Path $HomeDir $root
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

# 0) 파일 복사
Write-Step '파일 복사'
New-Item -ItemType Directory -Force -Path $app | Out-Null
foreach ($d in @('claude-mod', 'mcp')) {
    $dst = Join-Path $app $d
    if (Test-Path -LiteralPath $dst) { Remove-Item -LiteralPath $dst -Recurse -Force }
    Copy-Item -LiteralPath (Join-Path $here $d) -Destination $dst -Recurse -Force
}
Copy-Item -LiteralPath (Join-Path $here 'uninstall.ps1') -Destination $app -Force
# 설치 폴더 안 제거.cmd: 먼저 TEMP로 옮겨 가 폴더 잠금 없이 app을 지울 수 있게, 한 줄로 끝까지 읽힘
$cmdLine = '@cd /d "%TEMP%" & powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0uninstall.ps1" %* & pause & exit /b'
[IO.File]::WriteAllText((Join-Path $app (-join [char[]](0xC81C, 0xAC70) + '.cmd')), $cmdLine + "`r`n", [Text.Encoding]::ASCII)
Write-Host "복사함: $app"

# 1) Claude Code 모드
if (-not $SkipClaude) {
    Write-Step 'Claude Code 모드(입력창 위 진행 줄, progress 도구)'
    $claude = Find-Claude
    if (-not $claude) {
        $result['Claude Code'] = '건너뜀: claude 실행 파일을 찾지 못함(Claude Code 설치 후 다시 실행)'
    } else {
        Write-Host "claude: $claude"
        if (Test-ForeignMarket $claude (Join-Path $app 'claude-mod')) {
            $result['Claude Code'] = '건너뜀: 같은 이름(work-board-share)의 다른 마켓플레이스가 이미 있음(손대지 않음)'
        } else {
        & $claude plugin uninstall 'work-board@work-board-share' 2>$null | Out-Null
        & $claude plugin marketplace remove 'work-board-share' 2>$null | Out-Null
        & $claude plugin marketplace add (Join-Path $app 'claude-mod')
        $ok1 = ($LASTEXITCODE -eq 0)
        & $claude plugin install 'work-board@work-board-share' --scope user -y
        $ok2 = ($LASTEXITCODE -eq 0)
        $result['Claude Code'] = if ($ok1 -and $ok2) { '설치함(Claude Code를 새로 시작하면 적용)' } else { "실패(marketplace add=$ok1, install=$ok2)" }
        }
    }
}

# 2) VS Code 하단 '작업 현황' 탭
if (-not $SkipVSCode) {
    Write-Step "VS Code 확장(하단 '작업 현황' 탭)"
    $code = Find-Code
    $vsix = Get-ChildItem -LiteralPath (Join-Path $here 'vscode') -Filter '*.vsix' | Select-Object -First 1
    if (Test-ForeignExtension) {
        $result['VS Code'] = '건너뜀: 같은 ID(local.work-board-panel)의 다른 확장이 이미 있음(손대지 않음)'
    } elseif (-not $code) {
        $result['VS Code'] = "건너뜀: code 명령을 찾지 못함(VS Code에서 확장 > ... > VSIX에서 설치로 $($vsix.Name) 선택)"
    } else {
        $a = @('--install-extension', $vsix.FullName, '--force')
        if ($ExtensionsDir) { $a += @('--extensions-dir', $ExtensionsDir) }
        if ($UserDataDir) { $a += @('--user-data-dir', $UserDataDir) }
        & $code @a
        $result['VS Code'] = if ($LASTEXITCODE -eq 0) { '설치함(VS Code 창 다시 로드 후 하단 패널에 작업 현황 탭)' } else { "실패(code 종료 코드 $LASTEXITCODE)" }
    }
}

# 3) Codex·Antigravity용 MCP 서버
if (-not $SkipMcp) {
    Write-Step 'Codex·Antigravity용 MCP 서버(progress 도구)'
    $py = Find-Python
    if (-not $py) {
        $result['Codex·Antigravity'] = '건너뜀: Python 3.8 이상을 찾지 못함(설치 후 다시 실행)'
    } else {
        Write-Host "python: $py"
        $script = Join-Path $app 'mcp\work_board_mcp.py'
        $out = & $py -I (Join-Path $app 'mcp\config_helper.py') install --home $HomeDir --python $py --script $script
        $rc = $LASTEXITCODE
        $out | ForEach-Object { Write-Host $_ }
        $result['Codex·Antigravity'] = if ($rc -eq 0 -and $out) { ($out -join ' / ') } else { "일부 실패(종료 코드 $rc): " + ($out -join ' / ') }
    }
}

# 4) Claude Code 최적화: 기본 설정(모델·추론 강도·VS Code 패널), CLAUDE.md 토큰 절약 지침, 모델 세대 자동 따라가기
# 받는 사람에게 묻고 번호를 직접 입력할 때만 적용(엔터만 누르면 다시 묻고, 3번 비면 적용 안 함). 창 없이 실행하면 -Optimize·-OptimizeChoice가 있을 때만
$items = @()
$follow = $false
function Test-Choice([string]$c) {
    # 0 하나, 또는 1·2·3을 겹치지 않게 1~3개
    if ($c -eq '0') { return $true }
    return ($c -match '^[123]{1,3}$') -and (($c.ToCharArray() | Select-Object -Unique).Count -eq $c.Length)
}
if (-not $SkipOptimize) {
    Write-Step 'Claude Code 최적화(기본 설정·토큰 절약 지침·모델 세대 자동 따라가기)'
    $choice = $OptimizeChoice
    if ($Optimize -and -not $choice) { $choice = '123' }
    if (-not $choice) {
        $interactive = [Environment]::UserInteractive -and -not [Console]::IsInputRedirected
        if ($interactive) {
            Write-Host '만든 사람이 쓰는 Claude Code 최적화도 이 PC에 적용할까요? 번호를 직접 입력해야 적용됩니다.'
            Write-Host '  1) 토큰 절약 지침: Claude Code 사용자 지침(CLAUDE.md) 끝에 짧은 지침 블록 추가'
            Write-Host '  2) 기본 설정: 기본 모델을 Opus(별칭: 새 Opus 세대가 나오면 자동으로 따라감)로, 추론 강도를 high로(지금 정해 둔 기본 모델이 있으면 바뀜).'
            Write-Host '     답이 꼼꼼해지는 대신 사용량이 늘어나고, Opus를 쓸 수 있는 요금제가 필요합니다.'
            Write-Host '     VS Code에서 Claude Code를 아래 패널·새 화면으로 열고 첫 안내 화면을 숨깁니다.'
            Write-Host '  3) 모델 세대 자동 따라가기: Codex 설정(config.toml)의 model이 더 낮은 세대이면, Codex 모델 목록에 새 세대가 올라왔을 때 그 모델로 올림.'
            Write-Host '     내리지 않고, 해석할 수 없는 값은 그대로 둡니다. 12시간에 한 번, Codex·Antigravity가 작업 현황 도구를 켤 때 확인.'
            Write-Host '  제거하면 1·2는 설치 전 값으로 돌아갑니다(그 뒤 직접 바꾼 값은 그대로). 3은 꺼지고, 이미 올린 Codex 모델은 그대로 둡니다.'
            for ($n = 0; $n -lt 3 -and -not $choice; $n++) {
                $ans = ("" + (Read-Host '적용할 번호(123=모두·만든 사람 설정 그대로, 1·2·3 중 고른 조합, 0=적용 안 함)')).Trim().Replace(',', '').Replace(' ', '')
                if (Test-Choice $ans) { $choice = $ans } else { Write-Host '  0 또는 1·2·3을 겹치지 않게 조합한 번호(예: 123, 13)를 입력하세요.' }
            }
            if (-not $choice) { $choice = '0'; Write-Host '  입력이 없어 적용하지 않습니다(나중에 설치.cmd를 다시 실행해 고를 수 있음).' }
        } else { $choice = '0' }
    }
    $choice = ("" + $choice).Trim().Replace(',', '').Replace(' ', '')
    if (-not (Test-Choice $choice)) { Write-Host "  최적화 번호 '$choice'를 알 수 없어 적용하지 않습니다."; $choice = '0' }
    if ($choice.Contains('1')) { $items += 'guide' }
    if ($choice.Contains('2')) { $items += 'settings' }
    $follow = $choice.Contains('3')
}
if ($items.Count -gt 0) {
    if (-not $py) { $py = Find-Python }
    if (-not $py) {
        $result['Claude Code 최적화'] = '건너뜀: Python 3.8 이상을 찾지 못함(설치 후 다시 실행)'
    } else {
        $cfg = if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { Join-Path $HomeDir '.claude' }
        $vsu = if ($UserDataDir) { Join-Path $UserDataDir 'User' } elseif (Test-Path -LiteralPath "$env:APPDATA\Code") { "$env:APPDATA\Code\User" } else { '' }
        $pa = @('-I', (Join-Path $app 'mcp\prefs_helper.py'), 'install', '--claude-dir', $cfg, '--state', (Join-Path $app 'prefs-state.json'), '--items', ($items -join ','))
        if ($vsu) { $pa += @('--vscode-user', $vsu) }
        $out = & $py @pa
        $rc = $LASTEXITCODE
        $out | ForEach-Object { Write-Host $_ }
        $result['Claude Code 최적화'] = if ($rc -eq 0 -and $out) { ($out -join ' / ') } else { "일부 실패(종료 코드 $rc): " + ($out -join ' / ') }
    }
}

if ($follow) {
    if (-not $py) { $py = Find-Python }
    if (-not $py) {
        $result['모델 세대 자동 따라가기'] = '건너뜀: Python 3.8 이상을 찾지 못함(설치 후 다시 실행)'
    } else {
        $out = & $py -I (Join-Path $app 'mcp\model_follow.py') --enable --home $HomeDir
        $rc = $LASTEXITCODE
        $out | ForEach-Object { Write-Host $_ }
        $result['모델 세대 자동 따라가기'] = if ($rc -eq 0 -and $out) { ($out -join ' / ') } else { "실패(종료 코드 $rc): " + ($out -join ' / ') }
    }
}

if (-not $result.Contains('Claude Code 최적화')) { $result['Claude Code 최적화'] = '적용 안 함(선택)' }
if (-not $result.Contains('모델 세대 자동 따라가기')) { $result['모델 세대 자동 따라가기'] = '켜지 않음(선택)' }

Write-Step '결과'
foreach ($k in $result.Keys) { Write-Host ("- {0}: {1}" -f $k, $result[$k]) }
Write-Host ''
Write-Host "제거: $app 의 제거.cmd(또는 압축을 푼 폴더의 제거.cmd)"
