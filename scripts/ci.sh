#!/usr/bin/env bash
# ============================================================================
# 健澜AI原生医院操作系统OS - CI 质量门禁（本地/流水线通用，单一事实来源）
#
# 用法：
#   bash scripts/ci.sh            # 全部门禁
#   bash scripts/ci.sh --fast     # 跳过前端 vitest（节省约 16 分钟）
#
# 门禁项（任一失败即整体失败，退出码非 0）：
#   1. tsc --noEmit            后端全量类型检查
#   2. eslint src              按文件 × 规则的棘轮基线（scripts/ci/eslint-baseline.json，只降不升）
#   3. prettier format:check  格式一致性（当前为建议项，见 R-9）
#   4. 后端单元测试            由 scripts/ci/run-unit-tests.mjs 执行：
#                              - 覆盖 tests/unit 全量（含平铺在根目录的 1967 个文件）
#                              - 文件数对账 + 完整汇总 + 退出码三重判定，杜绝漏跑与假通过
#   5. pytest                  Python AI 服务契约测试
#   6. web vitest              前端单元测试（--fast 时跳过）
#   7. 生产构建
#   8. 金标准回归门禁          scripts/ci/golden-gate.ts（evals/golden 数据集 + 基线指纹比对；
#                              P0 失败 / 数据集漂移 / 准确率回退即 BLOCK。只读校验，禁止更新基线）
#
# 判定纪律：所有步骤一律以「进程退出码」为准。禁止用 grep 输出文本推断成败
# （"1 failed | 27 passed" 同样包含 "passed"，文本匹配会造成假通过）。
#
# 可选集成测试：CI_WITH_DOCKER=1 且 docker 可用时，自动拉起 PG/Redis 容器
# 运行 tests/integration。
# ============================================================================
set -uo pipefail
cd "$(dirname "$0")/.."

FAST=0
[ "${1:-}" = "--fast" ] && FAST=1

BUN="$(command -v bun || echo "$USERPROFILE/.bun/bin/bun.exe")"
NODE="$(command -v node)"
FAILED=()

step() { printf '\n\033[1;36m== [%s] %s\033[0m\n' "$1" "$2"; }
record() { # $1=步骤名 $2=退出码
  if [ "$2" = "0" ]; then echo "PASS $1"; else echo "FAIL $1 (exit=$2)"; FAILED+=("$1"); fi
}

# ---------- 1. 后端类型检查 ----------
step 1/8 "tsc --noEmit"
node_modules/.bin/tsc --noEmit
record tsc $?

# ---------- 2. ESLint（按文件 × 规则的棘轮基线，只降不升） ----------
step 2/8 "eslint src（基线棘轮 scripts/ci/eslint-baseline.json）"
# scripts/ci/eslint-gate.mjs 经 ESLint Node API 取结构化结果并与基线逐文件比对：
# 基线外文件出现 error、或基线内文件某规则计数上升，均判失败。
"$NODE" scripts/ci/eslint-gate.mjs
record eslint $?

# ---------- 3. Prettier ----------
# 当前为「建议项」：存量数千文件未按 prettier 格式化（历史从未执行过），
# 一次性 --write 会与其他在途分支大面积冲突。治理方案见 CODE_REVIEW_REPORT.md R-9，
# 待一次性格式化专项落地后，把下方 ADVISORY 改为硬门禁。
step 3/8 "prettier format:check（建议项，暂不阻断）"
if node_modules/.bin/prettier --check "src/**/*.{ts,tsx,js,jsx,json,md,yml,yaml}" > /dev/null 2>&1; then
  echo "PASS prettier"
else
  echo "WARN prettier（存量格式债未清，见报告 R-9；不阻断本次门禁）"
fi

# ---------- 4. 后端单元测试（全量 + 对账） ----------
step 4/8 "后端单元测试 tests/unit（run-unit-tests.mjs）"
"$NODE" scripts/ci/run-unit-tests.mjs
record bun-unit $?

# ---------- 5. Python 服务测试 ----------
step 5/8 "pytest services-python"
PY="python"
# 解释器路径相对 services-python 目录（下方先 cd 再执行）
if [ -f services-python/.venv/Scripts/python.exe ]; then
  PY=".venv/Scripts/python.exe"
elif [ -x services-python/.venv/bin/python ]; then
  PY=".venv/bin/python"
fi
if [ "${CI_SKIP_PYTHON:-0}" = "1" ]; then
  echo "SKIP pytest（CI_SKIP_PYTHON=1）"
else
  (cd services-python && "$PY" -m pytest tests/ -q)
  record pytest $?
fi

# ---------- 6. 前端测试 ----------
if [ "$FAST" = 1 ]; then
  step 6/8 "web vitest（--fast 跳过）"
else
  step 6/8 "web vitest run（限制并发，避免 jsdom 用例因资源争抢假超时）"
  # 本机 16 逻辑核但可用内存有限，vitest 默认拉满 worker 会让 jsdom 组件用例
  # 集体超过 30s 默认超时；8 worker 仍有约 3 个长流程页偶发超时（单独以 2~4
  # worker 重跑全部通过），故上限收紧到 4，牺牲时长换门禁稳定。
  # CI runner 通常仅 2 核，--maxWorkers=4 只是上限，不会额外增加并发。
  # Windows 本机 Temp 目录曾出现 EPERM：Vitest 的模块代理缓存写入系统 Temp
  # 偶发被 ACL / 杀软拦截（用例全过但 unhandled error 使门禁失败）。
  # 显式把 os.tmpdir() 指向仓库内可写目录，消除对系统 Temp 的依赖。
  VITEST_TMP_DIR_POSIX="$PWD/.ci-tmp/vitest"
  mkdir -p "$VITEST_TMP_DIR_POSIX"
  VITEST_TMP_DIR="$VITEST_TMP_DIR_POSIX"
  # Node 在 Windows 下优先读 TEMP/TMP（忽略 TMPDIR），且只认 Windows 路径
  if command -v cygpath >/dev/null 2>&1; then
    VITEST_TMP_DIR="$(cygpath -w "$VITEST_TMP_DIR_POSIX")"
  fi
  (
    cd web
    TMPDIR="$VITEST_TMP_DIR" TEMP="$VITEST_TMP_DIR" TMP="$VITEST_TMP_DIR" \
      node_modules/.bin/vitest run --silent --minWorkers=1 --maxWorkers=4 --testTimeout=60000
  )
  VITEST_CODE=$?
  rm -rf "$VITEST_TMP_DIR_POSIX"
  record vitest "$VITEST_CODE"
fi

# ---------- 7. 生产构建 ----------
step 7/8 "bun run build"
"$BUN" run build > /dev/null 2>&1
record build $?

# ---------- 8. 金标准回归门禁（只读，禁止更新基线） ----------
# 带 --baseline 比对：P0 失败 / 数据集指纹漂移 / 准确率回退超阈值即 BLOCK（exit 1）；
# 输入非法 exit 2；PASS/WARN exit 0。任一非 0 均计入整体失败。
# --now 注入固定时刻，报告确定性可复现、便于跨次 diff（门禁判定不依赖时间）。
# 严禁 --update-baseline：CI 只验证不改写基线，基线重建须人工复核后显式执行。
step 8/8 "金标准回归门禁（eval:golden，只读）"
"$BUN" run scripts/ci/golden-gate.ts \
  --dataset evals/golden/clinic-gate-v1.dataset.jsonl \
  --observations evals/golden/clinic-gate-v1.observations.jsonl \
  --baseline evals/golden/clinic-gate-v1.baseline.json \
  --now "2026-12-11T10:30:00+08:00" \
  --out reports/eval/golden-gate-latest.md > /dev/null 2>&1
record golden-gate $?

# ---------- 可选：集成测试 ----------
if [ "${CI_WITH_DOCKER:-0}" = "1" ] && command -v docker >/dev/null 2>&1; then
  step + "tests/integration（PG/Redis 容器）"
  docker compose -f docker-compose.yml up -d postgres redis
  "$BUN" test tests/integration/
  record integration $?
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
