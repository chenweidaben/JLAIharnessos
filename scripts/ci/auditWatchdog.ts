/**
 * 审计写入看门狗（S49-C1 / r68）—— 把「本轮到底有没有写库」从口号变成运行态证据
 *
 * 背景：r67 取证证明 3 次 `gate:all` + 1 次复刻实验向院内主库 `jlmedaios` 的
 * `audit."events"` 写入 809 行。事后复盘只有一条结论值得记住：
 * **代码层隔离只能证明代码，运行态证据才证明现场。**
 *
 * 因此本模块在编排器里做最朴素也最可靠的一件事：每一步**前后**各读一次
 * `select coalesce(max(seq),0) from audit.events`（只读，会话级
 * `default_transaction_read_only=on`），有增量就把该步判红并立刻中止整条流水线，
 * 同时打印增量的 seq 区间与步名。开跑前先落一份基线快照（`audit-watch-<ts>.json`）。
 *
 * 只读手段是「服务端强制只读」而不是「我保证只写 select」：即便本模块被改坏
 * 成写语句，PG 也会直接拒绝。
 *
 * 环境变量：
 *  - `GATE_AUDIT_WATCH=off`        显式关闭看门狗（仅用于没有 psql 的机器；关闭会被打印并写进摘要）
 *  - `GATE_AUDIT_WATCH_DSN=...`    监视目标连接串（默认本机 loopback 院内主库，只读）
 *  - `GATE_PSQL_BIN=...`           psql 可执行文件路径（默认 `C:\\postgres\\pgsql\\bin\\psql.exe`）
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { spawnSync } from 'node:child_process';
import { PgClientTargetError, resolveExplicitUser } from './pgClientTarget';

export const AUDIT_WATCH_SCHEMA = 'audit-watch/v1';

/** 默认监视目标：本机 loopback 院内主库（无口令；只读会话，写入会被服务端拒绝） */
export const DEFAULT_WATCH_DSN = 'postgres://postgres@127.0.0.1:5433/jlmedaios';

/** 默认 psql 路径（与 runbook 的 PG 操作口径一致） */
export const DEFAULT_PSQL_BIN = 'C:\\postgres\\pgsql\\bin\\psql.exe';

export const AUDIT_WATCH_CODES = [
  'WATCH_OK',
  'WATCH_INCREMENT',
  'WATCH_DISABLED',
  'WATCH_UNAVAILABLE',
] as const;

export type AuditWatchCode = (typeof AUDIT_WATCH_CODES)[number];

export interface WatchConfig {
  enabled: boolean;
  psqlBin: string;
  dsn: string;
  /** 关闭原因（enabled=false 时非空，必须打印，不许静默） */
  reason: string;
}

export interface MaxSeqReading {
  ok: boolean;
  /** `select coalesce(max(seq),0)` 的读数；不可用时为 null（**不许填 0 假装读过**） */
  value: number | null;
  code: AuditWatchCode;
  detail: string;
}

export interface StepWatchVerdict {
  hit: boolean;
  code: AuditWatchCode;
  /** 增量 seq 区间（如 `3704..3705`）；无增量或不可用时为 null */
  range: string | null;
  before: number | null;
  after: number | null;
}

export function resolveWatchConfig(env: Readonly<Record<string, string | undefined>> = process.env): WatchConfig {
  const psqlBin = env.GATE_PSQL_BIN?.trim() || DEFAULT_PSQL_BIN;
  const dsn = env.GATE_AUDIT_WATCH_DSN?.trim() || DEFAULT_WATCH_DSN;
  if (env.GATE_AUDIT_WATCH?.trim() === 'off') {
    return { enabled: false, psqlBin, dsn, reason: 'GATE_AUDIT_WATCH=off（显式关闭：本轮没有运行态零写证据）' };
  }
  return { enabled: true, psqlBin, dsn, reason: '' };
}

/**
 * 落盘/打印用：把连接串的用户信息整段抹成 `***`（主机、端口、库名保留，便于事后核对
 * 看门狗盯的是哪个库），遵守"不回显凭据"的纪律。无用户信息时原样返回。
 */
export function redactDsn(dsn: string | null | undefined): string | null {
  if (!dsn) return null;
  return dsn.replace(/:\/\/[^@/]*@/, '://***@');
}

/**
 * 读一次 `max(seq)`。会话级只读 + 短超时：读不动就如实报 `WATCH_UNAVAILABLE`，
 * 绝不返回 0 冒充「没写过」。
 */
export function readMaxSeq(config: WatchConfig, timeoutMs = 10_000): MaxSeqReading {
  if (!config.enabled) {
    return { ok: false, value: null, code: 'WATCH_DISABLED', detail: config.reason };
  }
  // r71 / S52-C1：目标身份守卫 —— 连接串里没有 user 时**直接判不可用**，不交给 libpq 去回落 OS 用户名。
  // 否则 psql 会以 OS 账号连库、被 PG 以「角色不存在」拒绝，而 psql 的 exit≠0 又会被读成"环境不可用"，
  // 把"配置缺失"伪装成"环境故障"。这里先 fail-closed，并点明缺哪一项（不回显连接串）。
  try {
    resolveExplicitUser({ conninfo: config.dsn, env: process.env });
  } catch (error) {
    if (error instanceof PgClientTargetError) {
      return {
        ok: false,
        value: null,
        code: 'WATCH_UNAVAILABLE',
        detail: `看门狗目标缺少 user（缺失项：${error.missing.join('、')}）：libpq 会回落 OS 用户名并触发「角色不存在」，读数不可信；请把 GATE_AUDIT_WATCH_DSN 写成 scheme://user@host:port/db`,
      };
    }
    throw error;
  }
  const result = spawnSync(
    config.psqlBin,
    ['-d', config.dsn, '-A', '-t', '-c', 'select coalesce(max(seq),0) from audit.events'],
    {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      env: { ...process.env, PGOPTIONS: '-c default_transaction_read_only=on', PGSSLMODE: 'disable' },
    },
  );
  if (result.error) {
    return { ok: false, value: null, code: 'WATCH_UNAVAILABLE', detail: `无法执行 psql：${result.error.message}` };
  }
  const raw = (result.stdout ?? '').trim();
  if (result.status !== 0) {
    return {
      ok: false,
      value: null,
      code: 'WATCH_UNAVAILABLE',
      detail: `psql exit=${String(result.status)}：${((result.stderr ?? '').trim().split(/\r?\n/)[0] ?? '').slice(0, 200)}`,
    };
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    return { ok: false, value: null, code: 'WATCH_UNAVAILABLE', detail: `读数不可解析：${raw.slice(0, 120)}` };
  }
  return { ok: true, value: parsed, code: 'WATCH_OK', detail: `max(seq)=${parsed}` };
}

/** 比较前后两次读数（纯函数：单测直接喂数值，不碰 psql） */
export function evaluateStepWatch(before: number | null, after: number | null): StepWatchVerdict {
  if (before === null || after === null) {
    return { hit: false, code: 'WATCH_UNAVAILABLE', range: null, before, after };
  }
  if (after === before) {
    return { hit: false, code: 'WATCH_OK', range: null, before, after };
  }
  if (after < before) {
    // 变小只可能是「别人删了行」或读数穿越，两种都不许当成零写
    return { hit: false, code: 'WATCH_UNAVAILABLE', range: `${after}..${before}（读数回退）`, before, after };
  }
  return { hit: true, code: 'WATCH_INCREMENT', range: `${before + 1}..${after}`, before, after };
}
