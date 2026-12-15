/**
 * 健澜AI原生医院操作系统OS - P5-5 WORM 段存储后端抽象
 *
 * - MemoryWormStore：纯内存（默认）
 * - FileWormStore：每段一个 JSON 文件，写完只读，重启后从磁盘加载
 * - 路径穿越防护：segmentId 白名单正则 + path.resolve 仍在 store 目录内
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { platform } from 'node:process';
import type { WormSegment } from './wormArchiveAggregator.js';

export const SEGMENT_ID_RE = /^(WORM-\d{4}-[a-z0-9]+|VERIFY-PROBE-\d+-[a-z0-9]+)$/;

/** 只读模式：`chmod`（默认，同步打标）/ `off`（不打标，仅测试临时目录） */
export type WormReadonlyMode = 'chmod' | 'off';

/**
 * r31 稳定性治理：只读加固从 `attrib +R` 子进程改为 `fs.chmodSync(0o444)`。
 *
 * 实测（同一台机器、同一文件）：
 *  - `attrib +R` 经 `execSync`：Node 270–650ms / Bun ≈ 4.4s（同步子进程在 Bun+Windows 上开销异常），
 *    且杀软/文件扫描下可能挂起 → WORM 单测被压到 5s 超时边缘；
 *  - `fs.chmodSync(0o444)`：Bun 1–3ms / Node 1–2ms，Windows 上等价于置 `FILE_ATTRIBUTE_READONLY`，
 *    `fs.statSync().mode & 0o200 === 0` 可断言，`fs.rmSync(force)` 仍可回收。
 * 结论：打标不再依赖子进程与超时兜底，既保留「写完只读」的合规语义，又消除 flaky 与性能抖动。
 */
export function wormReadonlyMode(): WormReadonlyMode {
  const raw = (process.env.WORM_READONLY_MODE ?? '').trim().toLowerCase();
  return raw === 'off' ? 'off' : 'chmod';
}

/** 把已落盘的段文件置为只读（best-effort：失败不阻断落盘，仅记录既不 throw） */
function markReadonly(p: string): void {
  if (platform !== 'win32') return;
  if (wormReadonlyMode() === 'off') return;
  try {
    chmodSync(p, 0o444);
  } catch { /* best-effort：只读属性是加固而非正确性前提 */ }
}

export function isValidSegmentId(id: string): boolean {
  return SEGMENT_ID_RE.test(id);
}

export interface WormStore {
  readonly kind: 'memory' | 'fs';
  put(segment: WormSegment): void;
  get(segmentId: string): WormSegment | null;
  list(): WormSegment[];
  count(): number;
  /** P5-10：按 signerKeyId 倒排统计，O(1)；索引在 put/refresh 时维护 */
  countBySigner(keyId: string): number;
  /**
   * P5-11b：可选的全量重扫。仅文件后端需要；内存后端天然一致，不实现。
   * 供破坏性操作（purge 判定）在索引 0 命中时强制校准，避免窄窗口漏检。
   */
  refresh?(): void;
  /**
   * 异步模式下的只读打标收尾：等所有后台 `attrib +R` 任务结束（成功/失败/超时都 resolve）。
   * 事件驱动、不依赖 sleep；内存后端与 `sync` 模式天然没有待办，直接 resolve。
   */
  readonlySettled?(): Promise<void>;
}

/**
 * P5-15 异步 WORM 存储接口，专用于网络后端（如 S3）。
 *
 * 现有同步 WormStore 只适配本地 fs/内存；S3 是网络 IO，天生异步。
 * 真正接入 S3 前需把 wormArchiveAggregator 调用链改为 async；本切片只到 mock 契约层。
 */
export interface AsyncWormStore {
  put(segment: WormSegment): Promise<void>;
  get(segmentId: string): Promise<WormSegment | null>;
  list(): Promise<WormSegment[]>;
  countBySigner(keyId: string): Promise<number>;
  refresh(): Promise<void>;
  newestSeq(): Promise<number>;
}

/** 把同步 WormStore 包成 AsyncWormStore，供契约测试用同一套用例跑两种实现。 */
export function toAsyncStore(sync: WormStore): AsyncWormStore {
  return {
    async put(segment) { sync.put(segment); },
    async get(segmentId) { return sync.get(segmentId); },
    async list() { return sync.list(); },
    async countBySigner(keyId) { return sync.countBySigner(keyId); },
    async refresh() { sync.refresh?.(); },
    async newestSeq() {
      const list = sync.list();
      return list.length === 0 ? 0 : Math.max(...list.map((s) => s.seq));
    },
  };
}

export class MemoryWormStore implements WormStore {
  readonly kind = 'memory' as const;
  private map = new Map<string, WormSegment>();
  private bySigner = new Map<string, number>();

  put(segment: WormSegment): void {
    if (this.map.has(segment.segmentId)) throw new Error('duplicate-segment');
    this.map.set(segment.segmentId, segment);
    const k = segment.signerKeyId ?? '';
    this.bySigner.set(k, (this.bySigner.get(k) ?? 0) + 1);
  }
  get(segmentId: string): WormSegment | null {
    return this.map.get(segmentId) ?? null;
  }
  list(): WormSegment[] {
    return Array.from(this.map.values()).sort((a, b) => a.seq - b.seq);
  }
  count(): number { return this.map.size; }
  countBySigner(keyId: string): number { return this.bySigner.get(keyId) ?? 0; }
  __clear(): void {
    this.map.clear();
    this.bySigner.clear();
  }
  delete(segmentId: string): void {
    const seg = this.map.get(segmentId);
    if (!seg) return;
    this.map.delete(segmentId);
    const k = seg.signerKeyId ?? '';
    const n = (this.bySigner.get(k) ?? 0) - 1;
    if (n <= 0) this.bySigner.delete(k);
    else this.bySigner.set(k, n);
  }
}

export class FileWormStore implements WormStore {
  readonly kind = 'fs' as const;
  readonly dir: string;
  private segments: WormSegment[] = [];
  private byId = new Map<string, WormSegment>();
  private bySigner = new Map<string, number>();
  // P5-11：目录变更自动检测
  private lastScanMtimeMs = 0;
  private lastFileCount = 0;

  constructor(dir?: string) {
    this.dir = path.resolve(dir ?? process.env.WORM_STORE_DIR ?? path.join('logs', 'worm-store'));
    mkdirSync(this.dir, { recursive: true });
    this.refresh();
  }

  /**
   * 轻量变更检测：statSync(dir) 比 mtimeMs，O(微秒)。
   * mtime 变化时才 readdirSync 计数；不一致才 refresh()。
   * 不在每次调用都 readdirSync。
   */
  private autoDetect(): void {
    try {
      const st = statSync(this.dir);
      if (st.mtimeMs === this.lastScanMtimeMs) return;
      const names = readdirSync(this.dir).filter((n: string) => n.endsWith('.json'));
      if (st.mtimeMs !== this.lastScanMtimeMs || names.length !== this.lastFileCount) {
        this.refresh();
      }
    } catch { /* ignore */ }
  }

  /**
   * 重新扫目录重建内存索引（含 bySigner 倒排）。
   * 显式调用供确定性场景使用；日常读路径由 autoDetect() 轻量检测。
   */
  refresh(): void {
    this.segments = [];
    this.byId.clear();
    this.bySigner.clear();
    let names: string[] = [];
    try { names = readdirSync(this.dir); } catch { return; }
    let fileCount = 0;
    for (const n of names) {
      if (!n.endsWith('.json')) continue;
      fileCount++;
      const id = n.slice(0, -5);
      if (!isValidSegmentId(id)) continue;
      try {
        const seg = JSON.parse(readFileSync(path.join(this.dir, n), 'utf8')) as WormSegment;
        this.segments.push(seg);
        this.byId.set(seg.segmentId, seg);
        const k = seg.signerKeyId ?? '';
        this.bySigner.set(k, (this.bySigner.get(k) ?? 0) + 1);
      } catch { /* 损坏文件跳过 */ }
    }
    this.segments.sort((a, b) => a.seq - b.seq);
    try { this.lastScanMtimeMs = statSync(this.dir).mtimeMs; } catch { /* ignore */ }
    this.lastFileCount = fileCount;
  }

  private safePath(segmentId: string): string {
    if (!isValidSegmentId(segmentId)) throw new Error('invalid-segment-id');
    const p = path.join(this.dir, `${segmentId}.json`);
    const resolved = path.resolve(p);
    if (!resolved.startsWith(path.resolve(this.dir) + path.sep) && resolved !== path.resolve(this.dir)) {
      throw new Error('invalid-segment-id');
    }
    return resolved;
  }

  put(segment: WormSegment): void {
    const p = this.safePath(segment.segmentId);
    if (existsSync(p)) throw new Error('duplicate-segment');
    writeFileSync(p, JSON.stringify(segment, null, 2), 'utf8');
    markReadonly(p);
    this.segments.push(segment);
    this.byId.set(segment.segmentId, segment);
    const k = segment.signerKeyId ?? '';
    this.bySigner.set(k, (this.bySigner.get(k) ?? 0) + 1);
    this.segments.sort((a, b) => a.seq - b.seq);
  }

  /**
   * 只读打标收尾钩子：chmod 打标在本进程内同步完成，因此天然已 settled。
   * 保留该接口是为了让上层（seal / 合规导出）能显式表达「等待加固完成」而不必关心实现，
   * 也避免调用方向抽象接口里塞平台判断。
   */
  readonlySettled(): Promise<void> {
    return Promise.resolve();
  }

  get(segmentId: string): WormSegment | null {
    const cached = this.byId.get(segmentId);
    if (cached) return cached;
    const p = this.safePath(segmentId);
    if (!existsSync(p)) return null;
    try {
      const raw = readFileSync(p, 'utf8');
      const seg = JSON.parse(raw) as WormSegment;
      this.byId.set(segmentId, seg);
      this.segments.push(seg);
      const k = seg.signerKeyId ?? '';
      this.bySigner.set(k, (this.bySigner.get(k) ?? 0) + 1);
      this.segments.sort((a, b) => a.seq - b.seq);
      return seg;
    } catch {
      return null;
    }
  }

  list(): WormSegment[] {
    this.autoDetect();
    return this.segments.slice();
  }

  count(): number {
    this.autoDetect();
    return this.segments.length;
  }

  countBySigner(keyId: string): number {
    this.autoDetect();
    return this.bySigner.get(keyId) ?? 0;
  }

  /** P5-17 分层 store 补传成功后从 local 删除段 */
  delete(segmentId: string): void {
    const p = this.safePath(segmentId);
    try { unlinkSync(p); } catch { /* 已删忽略 */ }
    const seg = this.byId.get(segmentId);
    if (seg) {
      this.byId.delete(segmentId);
      this.segments = this.segments.filter((s) => s.segmentId !== segmentId);
      const k = seg.signerKeyId ?? '';
      const n = (this.bySigner.get(k) ?? 0) - 1;
      if (n <= 0) this.bySigner.delete(k);
      else this.bySigner.set(k, n);
    }
  }
}

let _store: WormStore | null = null;
let _loggedBackend = false;

/**
 * 缺省 WORM 落盘目录的**唯一**解析入口（S47 单一真相收口）。
 *
 * 此前自动调度 / 检索索引用 `store instanceof FileWormStore ? store.dir : path.join('logs','worm-store')`
 * 各自兜底，绕过了 `WORM_STORE_DIR`：memory 后端（单测与 CLI 的缺省后端）下
 * 写入的是仓库内 `logs/worm-store`，而读侧（`getWormBackendInfo`、工厂）解析的是
 * `WORM_STORE_DIR`——同一个逻辑存储目录存在两套解析结果，导致
 * 「写 A 目录、读/清理 B 目录」，`_history.json` / `_index.json` 越积越多。
 * 统一为：环境变量优先，未设才落仓库缺省 `logs/worm-store`（生产缺省语义不变）。
 */
export function resolveDefaultWormStoreDir(): string {
  return process.env.WORM_STORE_DIR ?? path.join('logs', 'worm-store');
}
export function getWormBackendInfo(): { backend: 'fs' | 'memory' | 's3'; dir: string } {
  const backend = process.env.WORM_BACKEND ?? 'memory';
  if (backend === 'fs') {
    const dir = path.resolve(resolveDefaultWormStoreDir());
    return { backend: 'fs', dir };
  }
  if (backend === 's3') {
    const bucket = process.env.S3_BUCKET ?? '(missing S3_BUCKET)';
    const dir = path.resolve(resolveDefaultWormStoreDir());
    return { backend: 's3', dir: `s3://${bucket} + local fs ${dir}` };
  }
  return { backend: 'memory', dir: '(in-process memory; not persisted)' };
}

/**
 * P5-13 安全自检：audit=pg + worm=memory 是最危险组合。
 * production 抛错拒绝启动；其他环境 console.error 但不阻断（E2E/单测跑在 memory 上）。
 */
export function assertWormAuditCombo(
  auditKind: 'pg' | 'memory',
  wormBackend: 'fs' | 'memory',
  nodeEnv: string,
): { ok: boolean; message: string } {
  if (auditKind === 'pg' && wormBackend === 'memory') {
    const msg = '审计事件已持久化到 PG，但 WORM 段仅在内存。重启后 lastArchivedSeq 归零，'
      + '会把已归档事件重复归档并覆盖旧段。请设置 WORM_BACKEND=fs。';
    if (nodeEnv === 'production') {
      return { ok: false, message: `[worm] unsafe combo: ${msg}` };
    }
    console.error(`[worm] unsafe combo: ${msg}`);
    return { ok: true, message: msg };
  }
  return { ok: true, message: '' };
}
export function getWormStore(): WormStore {
  if (process.env.WORM_BACKEND === 's3') {
    // s3 是异步后端，同步路径一律不接 Memory shim（P5-17 教训：读写分裂比明确不可用更危险）。
    // 所有读/写必须走 wormArchiveAggregator.store() → createWormStore()（async）。
    // 任何新代码想在同步上下文读 WORM 段，必须自己改 async 或走 HTTP handler。
    throw new Error(
      'WORM_BACKEND=s3: sync getWormStore() is not available. '
      + 'Use wormArchiveAggregator async store() path (which wires createWormStore with layered(S3, fs)).',
    );
  }
  if (!_store) {
    if (process.env.WORM_BACKEND === 'fs') {
      _store = new FileWormStore();
    } else {
      _store = new MemoryWormStore();
    }
  }
  if (!_loggedBackend) {
    _loggedBackend = true;
    const info = getWormBackendInfo();
    if (info.backend === 'fs') {
      console.info(`[worm] backend=fs dir=${info.dir}`);
    } else if (info.backend === 'memory') {
      console.warn(`[worm] backend=memory — segments are NOT persisted; restart will re-archive already-sealed events and BREAK the cross-segment chain. Set WORM_BACKEND=fs for production.`);
    }
  }
  return _store;
}
export function __resetWormStore(): void {
  if (_store instanceof MemoryWormStore) _store.__clear();
  _store = null;
}

