#!/usr/bin/env bash
# ============================================================================
# 健澜科技 jlmedaios - 本地 Web 工作台一键启动 / 停止
#
# 用法：
#   bash scripts/dev-workbench.sh start    启动 BFF(8080) + Vite(5173)
#   bash scripts/dev-workbench.sh stop     停止两个服务
#   bash scripts/dev-workbench.sh status   查看运行状态与健康检查
#   bash scripts/dev-workbench.sh restart  重启
#
# 运行模式：读取仓库根 .env。当前本机 .env 为 DEMO_MODE=1（内存演示数据，
#   不连 PostgreSQL，无需 Docker）；如需连真实 PG，把 DEMO_MODE 置 0 并确保
#   DATABASE_URL 可达。
#
# 访问地址：http://127.0.0.1:5173
# 演示账号：admin / Demo@Admin1（登录页图形验证码按右侧图片输入，不区分大小写）
#
# 实现说明：真正的进程分离由 scripts/dev-workbench-launcher.mjs 完成
#   （Node spawn detached + unref）。Git Bash 下 nohup/& 启动的后台进程会随
#   父 shell 退出被 SIGTERM 带走，cmd start /b 会阻塞——两者都不可靠。
#
# Copyright (c) 2026 杭州健澜科技有限公司
# ============================================================================
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LAUNCHER="$ROOT/scripts/dev-workbench-launcher.mjs"

if [ ! -f "$LAUNCHER" ]; then
  echo "[error] 找不到启动器：$LAUNCHER" >&2
  exit 1
fi

case "${1:-start}" in
  start|stop|status)
    node "$LAUNCHER" "$1"
    ;;
  restart)
    node "$LAUNCHER" stop
    sleep 2
    node "$LAUNCHER" start
    ;;
  *)
    echo "用法: $0 {start|stop|restart|status}" >&2
    exit 2
    ;;
esac
