/**
 * 健澜AI原生医院操作系统OS - BFF 启动就绪与优雅停机（可注入依赖，可单测）
 *
 * 背景（src/bff/server.ts 原实现的两个生命周期缺口）：
 *  1. 就绪：Bun.serve 在数据库连接 / 迁移 / 审计自检完成之前就已监听端口，编排层的
 *     readinessProbe 探测 /ready 得到 200，流量在迁移窗口内进入未就绪实例。
 *  2. 停机：收到 SIGTERM 后固定 500ms 强制 process.exit(0)，在途请求（全局超时
 *     允许到 10s）与 closeDb() 均被截断；重复信号没有「立即退出」通道。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

/* ------------------------------------------------------------------ */
/* 就绪门                                                               */
/* ------------------------------------------------------------------ */

export type StartupPhase = 'starting' | 'ready' | 'failed';
export type CheckState = 'pending' | 'ok' | 'failed';

/**
 * 多项启动检查的汇聚门：全部必需检查通过才对外报告 ready。
 * 任一必需检查失败即 failed（fail-closed），不因其它检查成功而放行。
 */
export class ReadinessGate {
  private readonly checks = new Map<string, CheckState>();

  constructor(requiredChecks: readonly string[]) {
    for (const name of requiredChecks) this.checks.set(name, 'pending');
  }

  mark(name: string, ok: boolean): void {
    if (!this.checks.has(name)) return;
    this.checks.set(name, ok ? 'ok' : 'failed');
  }

  get phase(): StartupPhase {
    let allOk = true;
    for (const state of this.checks.values()) {
      if (state === 'failed') return 'failed';
      if (state !== 'ok') allOk = false;
    }
    return allOk ? 'ready' : 'starting';
  }

  snapshot(): { phase: StartupPhase; checks: Record<string, CheckState> } {
    const checks: Record<string, CheckState> = {};
    for (const [name, state] of this.checks) checks[name] = state;
    return { phase: this.phase, checks };
  }
}

/* ------------------------------------------------------------------ */
/* 优雅停机                                                             */
/* ------------------------------------------------------------------ */

export const DEFAULT_SHUTDOWN_GRACE_MS = 10_000;
export const MIN_SHUTDOWN_GRACE_MS = 500;
export const MAX_SHUTDOWN_GRACE_MS = 30_000;

/** 解析 SHUTDOWN_GRACE_MS；缺省或非法回默认值（与请求级 10s 超时对齐），夹取到 [0.5s, 30s]。 */
export function resolveShutdownGraceMs(env: Record<string, string | undefined>): number {
  const raw = env.SHUTDOWN_GRACE_MS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_SHUTDOWN_GRACE_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_SHUTDOWN_GRACE_MS;
  return Math.min(Math.max(Math.floor(n), MIN_SHUTDOWN_GRACE_MS), MAX_SHUTDOWN_GRACE_MS);
}

export interface ShutdownControllerDeps {
  graceMs: number;
  /** 释放资源：停定时器、关 WebSocket、停止接收新连接、关数据库等。 */
  drain: () => Promise<void>;
  /** 终止进程（生产注入 process.exit，测试注入桩）。 */
  exit: (code: number) => void;
  /** 日志钩子（可选）。 */
  log?: (message: string) => void;
}

/**
 * 单次触发的停机控制器。
 *  - 首次 trigger：记录信号 → 发起 drain；drain 完成或宽限期到 → exit(0)
 *  - 再次 trigger：不再等待，立即 exit(130)（运维强制退出的逃生通道）
 *  - drain 抛错不影响退出（已进入停机，失败只记录）
 */
export class ShutdownController {
  private signal: string | null = null;
  private exiting = false;
  private readonly deps: ShutdownControllerDeps;

  constructor(deps: ShutdownControllerDeps) {
    this.deps = deps;
  }

  get isShuttingDown(): boolean {
    return this.signal !== null;
  }

  /** 仅首次调用生效；返回是否为首次触发。 */
  trigger(signal: string): boolean {
    if (this.signal !== null) {
      this.exit(130);
      return false;
    }
    this.signal = signal;
    this.deps.log?.(`[jianlan-bff] 收到 ${signal}，开始优雅停机（宽限期 ${this.deps.graceMs}ms）`);
    const timer = setTimeout(() => {
      this.deps.log?.('[jianlan-bff] 停机宽限期已到，强制退出');
      this.exit(0);
    }, this.deps.graceMs);
    Promise.resolve()
      .then(() => this.deps.drain())
      .then(
        () => this.exit(0),
        (err: unknown) => {
          this.deps.log?.(`[jianlan-bff] 停机排空阶段出错：${err instanceof Error ? err.message : String(err)}`);
          this.exit(0);
        },
      )
      .finally(() => clearTimeout(timer));
    return true;
  }

  private exit(code: number): void {
    if (this.exiting) return;
    this.exiting = true;
    this.deps.exit(code);
  }
}
