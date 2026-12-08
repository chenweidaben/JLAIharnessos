# 健澜AI原生医院操作系统OS - 本地 CI 质量门禁（PowerShell 入口）
# Copyright (c) 2026 健澜科技有限公司. Licensed under Apache-2.0.
#
# PowerShell 侧只做转发：门禁的步骤、判定口径与基线全部以 scripts/ci.sh 为单一事实来源，
# 避免 PowerShell 与 Bash 两套脚本各自演化后判定不一致（旧版本地脚本调用 lint:ci /
# format:check，在基线上必然失败，从未跑通）。
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File scripts/ci.ps1            # 全部门禁
#   powershell -ExecutionPolicy Bypass -File scripts/ci.ps1 -Fast      # 跳过前端 vitest
#
# 可选环境变量（与 scripts/ci.sh 一致）：
#   CI_WITH_DOCKER=1   拉起 PG/Redis 容器并运行 tests/integration
#   CI_SKIP_PYTHON=1   跳过 services-python 的 pytest

param(
    [switch]$Fast
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$bash = Get-Command bash -ErrorAction SilentlyContinue
if (-not $bash) {
    Write-Host "[CI] 未找到 bash（需安装 Git for Windows 并确保其 usr\bin 在 PATH 中）" -ForegroundColor Red
    exit 2
}

$args = @('scripts/ci.sh')
if ($Fast) { $args += '--fast' }

Write-Host "[CI] 健澜AI原生医院操作系统OS - 本地 CI 质量门禁（转发到 scripts/ci.sh）" -ForegroundColor Green
& $bash.Source @args
exit $LASTEXITCODE
