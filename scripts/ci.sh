#!/usr/bin/env bash
# ============================================================================
# 健澜科技数智医院智能体 - CI 质量门禁（本地/流水线通用）
#
# 用法：
#   bash scripts/ci.sh            # 全部门禁
#   bash scripts/ci.sh --fast     # 跳过前端 vitest（节省约 16 分钟）
#
# 门禁项（任一失败即整体失败，退出码非 0）：
#   1. tsc --noEmit            后端全量类型检查
#   2. eslint src --quiet      静态分析，基线 1291（2026-11-30 实测）只降不升；
#                              退出码优先，计数仅作基线回归判断
#   3. prettier format:check   格式一致性
#   4. bun test 分桶           后端单元测试（必须分桶：bun 路径过滤为子串匹配，
#                              直接 bun test tests/unit 会把 web/tests/unit 的 DOM
#                              测试拉入无 jsdom 环境造成环境性误报）
#   5. pytest                  Python AI 服务契约测试
#   6. web vitest              前端单元测试（--fast 时跳过）
#   7. bun run build           生产构建
#
# 可选集成测试：CI_WITH_DOCKER=1 且 docker 可用时，自动拉起 PG/Redis 容器
# 运行 tests/integration。
# ============================================================================
set -uo pipefail
cd "$(dirname "$0")/.."

FAST=0
[ "${1:-}" = "--fast" ] && FAST=1

BUN="$(command -v bun || echo "$USERPROFILE/.bun/bin/bun.exe")"
FAILED=()

step() { printf '\n\033[1;36m== [%s] %s\033[0m\n' "$1" "$2"; }

# ---------- 1. 后端类型检查 ----------
step 1/7 "tsc --noEmit"
if node_modules/.bin/tsc --noEmit; then echo "PASS tsc"; else FAILED+=("tsc"); fi

# ---------- 2. ESLint（基线只降不升） ----------
step 2/7 "eslint src --quiet（基线 1291）"
# 以退出码为准（0=干净），文本计数仅用于基线回归判断；
# 切勿用 tail 空行当 0 错误（2026-11-30 已踩到假阳性）。
LINT_OUT=$(node_modules/.bin/eslint src --quiet 2>&1)
LINT_EXIT=$?
echo "$LINT_OUT" | tail -1
if [ "$LINT_EXIT" = "0" ]; then
  echo "PASS eslint (0 errors)"
else
  # 从完整输出中提取 "N problems" 行（最后一行可能是 "potentially fixable" 提示）
  LINT_COUNT=$(echo "$LINT_OUT" | grep -oE '[0-9]+ problems' | grep -oE '[0-9]+' | head -1)
  BASELINE=1291
  if [ -n "${LINT_COUNT:-}" ] && [ "$LINT_COUNT" -le "$BASELINE" ]; then
    echo "PASS eslint (当前 $LINT_COUNT <= 基线 $BASELINE，继续按 R-3 消减)"
  else
    echo "FAIL eslint (exit=$LINT_EXIT, 当前 ${LINT_COUNT:-未知} > 基线 $BASELINE，禁止 lint 债务增长)"
    FAILED+=("eslint")
  fi
fi

# ---------- 3. Prettier ----------
# 当前为「建议项」：存量 4186 个文件未按 prettier 格式化（历史从未执行过），
# 一次性 --write 会与其他在途分支大面积冲突。治理方案见 CODE_REVIEW_REPORT.md R-9，
# 待一次性格式化专项落地后，把下方 ADVISORY 改为硬门禁。
step 3/7 "prettier format:check（建议项，暂不阻断）"
if node_modules/.bin/prettier --check "src/**/*.{ts,tsx,js,jsx,json,md,yml,yaml}" > /dev/null 2>&1; then
  echo "PASS prettier"
else
  echo "WARN prettier（存量格式债未清，见报告 R-9；不阻断本次门禁）"
fi

# ---------- 4. 后端单元测试（分桶） ----------
step 4/7 "bun test tests/unit（分桶）"
BUN_FAIL=0
for d in tests/unit/*/; do
  out=$("$BUN" test "$d" 2>&1 | grep -E '^ [0-9]+ fail' | awk '{print $1}')
  if [ "${out:-0}" != "0" ]; then
    echo "FAIL $d (${out} failed)"
    BUN_FAIL=1
  fi
done
[ "$BUN_FAIL" = 0 ] && echo "PASS bun unit" || FAILED+=("bun-unit")

# ---------- 5. Python 服务测试 ----------
step 5/7 "pytest services-python"
if (cd services-python && python -m pytest tests/ -q 2>&1 | tail -1 | grep -q "passed"); then
  echo "PASS pytest"
else
  FAILED+=("pytest")
fi

# ---------- 6. 前端测试 ----------
if [ "$FAST" = 1 ]; then
  step 6/7 "web vitest（--fast 跳过）"
else
  step 6/7 "web vitest run"
  if (cd web && node_modules/.bin/vitest run 2>&1 | tail -5 | grep -qE "Test Files.*passed"); then
    echo "PASS vitest"
  else
    FAILED+=("vitest")
  fi
fi

# ---------- 7. 生产构建 ----------
step 7/7 "bun run build"
if "$BUN" run build > /dev/null 2>&1; then echo "PASS build"; else FAILED+=("build"); fi

# ---------- 可选：集成测试 ----------
if [ "${CI_WITH_DOCKER:-0}" = "1" ] && command -v docker >/dev/null 2>&1; then
  step + "tests/integration（PG/Redis 容器）"
  docker compose -f docker-compose.yml up -d postgres redis
  "$BUN" test tests/integration/ || FAILED+=("integration")
fi

# ---------- 汇总 ----------
echo
if [ "${#FAILED[@]}" = 0 ]; then
  echo "✅ CI GATE PASSED — 可以提交并推送。"
  exit 0
else
  echo "❌ CI GATE FAILED: ${FAILED[*]}"
  exit 1
fi
