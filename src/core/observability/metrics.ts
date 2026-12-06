/**
 * 健澜AI原生医院操作系统OS - 核心可观测性指标原语（零依赖 Prometheus 文本格式）
 *
 * 该模块位于核心层，供编排内核、医疗工具、CDS、人工任务等运行时埋点；
 * BFF 层（src/bff/observability/metrics.ts）复用同一进程级注册中心补充
 * HTTP/WebSocket 指标并统一渲染暴露给 Prometheus。
 *
 * 指标名统一使用 jianlan_ 前缀。标签基数控制：严禁把 patientId、traceId、
 * 自由文本作为标签值，避免时序爆炸。
 *
 * Copyright (c) 2026 健澜科技. Licensed under Apache-2.0.
 */

/** 标签键值对（值一律转为字符串） */
export type Labels = Record<string, string | number | boolean | undefined>;

/** 默认时延桶（秒），覆盖亚毫秒本地调用到秒级外部 HIS 聚合 */
export const DEFAULT_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

function escapeHelp(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\n/g, '\\n');
}

function escapeLabelValue(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n');
}

/** 规范化标签：固定顺序、过滤 undefined，保证同一组标签生成唯一 key */
function normalize(labels: Labels | undefined, names: string[]): string {
  const chosen = names.length ? names : Object.keys(labels ?? {});
  return chosen
    .slice()
    .sort()
    .map((k) => {
      const raw = labels?.[k];
      return `${k}="${escapeLabelValue(raw === undefined ? '' : String(raw))}"`;
    })
    .join(',');
}

function renderLabels(labels: Labels | undefined, names: string[]): string {
  const key = normalize(labels, names);
  return key ? `{${key}}` : '';
}

/** 单调递增计数器 */
export class Counter {
  private readonly values = new Map<string, { labels: Labels; value: number }>();

  constructor(
    public readonly name: string,
    public readonly help: string,
    public readonly labelNames: string[] = [],
  ) {}

  inc(labels?: Labels, value = 1): void {
    const key = normalize(labels, this.labelNames);
    const cur = this.values.get(key);
    if (cur) cur.value += value;
    else this.values.set(key, { labels: labels ?? {}, value });
  }

  /** 读取某组标签当前值（测试/自检用），不存在返回 0 */
  getValue(labels?: Labels): number {
    return this.values.get(normalize(labels, this.labelNames))?.value ?? 0;
  }

  render(): string {
    const lines = [`# HELP ${this.name} ${escapeHelp(this.help)}`, `# TYPE ${this.name} counter`];
    for (const { labels, value } of this.values.values()) {
      lines.push(`${this.name}${renderLabels(labels, this.labelNames)} ${value}`);
    }
    return lines.join('\n');
  }
}

/** 可增可减瞬时值 */
export class Gauge {
  private readonly values = new Map<string, { labels: Labels; value: number }>();

  constructor(
    public readonly name: string,
    public readonly help: string,
    public readonly labelNames: string[] = [],
  ) {}

  set(labels: Labels | undefined, value: number): void {
    const key = normalize(labels, this.labelNames);
    this.values.set(key, { labels: labels ?? {}, value });
  }

  inc(labels?: Labels, value = 1): void {
    const key = normalize(labels, this.labelNames);
    const cur = this.values.get(key);
    if (cur) cur.value += value;
    else this.values.set(key, { labels: labels ?? {}, value });
  }

  dec(labels?: Labels, value = 1): void {
    this.inc(labels, -value);
  }

  getValue(labels?: Labels): number {
    return this.values.get(normalize(labels, this.labelNames))?.value ?? 0;
  }

  render(): string {
    const lines = [`# HELP ${this.name} ${escapeHelp(this.help)}`, `# TYPE ${this.name} gauge`];
    for (const { labels, value } of this.values.values()) {
      lines.push(`${this.name}${renderLabels(labels, this.labelNames)} ${value}`);
    }
    return lines.join('\n');
  }
}

/** 直方图（累积桶 + sum + count） */
export class Histogram {
  private readonly buckets: number[];
  private readonly observations = new Map<
    string,
    { labels: Labels; counts: number[]; sum: number; count: number }
  >();

  constructor(
    public readonly name: string,
    public readonly help: string,
    public readonly labelNames: string[] = [],
    buckets: number[] = DEFAULT_BUCKETS,
  ) {
    this.buckets = [...buckets].sort((a, b) => a - b);
  }

  observe(labels: Labels | undefined, value: number): void {
    const key = normalize(labels, this.labelNames);
    let obs = this.observations.get(key);
    if (!obs) {
      obs = {
        labels: labels ?? {},
        counts: Array.from({ length: this.buckets.length }, () => 0),
        sum: 0,
        count: 0,
      };
      this.observations.set(key, obs);
    }
    obs.sum += value;
    obs.count += 1;
    for (let i = 0; i < this.buckets.length; i++) {
      if (value <= this.buckets[i]) obs.counts[i] += 1;
    }
  }

  /** 计时器：返回结束函数，调用时记录经过秒数并返回 */
  startTimer(labels?: Labels): () => number {
    const start = performance.now();
    return () => {
      const seconds = (performance.now() - start) / 1000;
      this.observe(labels, seconds);
      return seconds;
    };
  }

  render(): string {
    const lines = [`# HELP ${this.name} ${escapeHelp(this.help)}`, `# TYPE ${this.name} histogram`];
    for (const obs of this.observations.values()) {
      const base = renderLabels(obs.labels, this.labelNames);
      // observe 时已对所有 le>=value 的桶递增，故 counts[i] 即累积桶计数，直接输出
      this.buckets.forEach((le, i) => {
        const extra = base.endsWith('}') ? base.slice(0, -1) + `,le="${le}"}` : `{le="${le}"}`;
        lines.push(`${this.name}_bucket${extra} ${obs.counts[i]}`);
      });
      const inf = base.endsWith('}') ? base.slice(0, -1) + ',le="+Inf"}' : '{le="+Inf"}';
      lines.push(`${this.name}_bucket${inf} ${obs.count}`);
      lines.push(`${this.name}_sum${base} ${Number(obs.sum.toFixed(6))}`);
      lines.push(`${this.name}_count${base} ${obs.count}`);
    }
    return lines.join('\n');
  }
}

/** 指标注册中心，集中渲染 */
export class MetricsRegistry {
  private readonly metrics: (Counter | Gauge | Histogram)[] = [];

  register<T extends Counter | Gauge | Histogram>(metric: T): T {
    if (this.metrics.some((m) => m.name === metric.name)) {
      throw new Error(`指标重复注册: ${metric.name}`);
    }
    this.metrics.push(metric);
    return metric;
  }

  render(): string {
    return this.metrics.map((m) => m.render()).join('\n') + '\n';
  }
}

/** 进程级单例（核心运行时与 BFF 共享同一注册中心） */
export const registry = new MetricsRegistry();

/** 业务与运行时指标集合（Grafana / 告警规则以此处指标名为准） */
export const businessMetrics = {
  agentRuns: registry.register(
    new Counter('jianlan_agent_runs_total', '智能体运行次数', ['agent', 'status', 'trigger']),
  ),
  agentRunDuration: registry.register(
    new Histogram(
      'jianlan_agent_run_duration_seconds',
      '智能体运行时长（秒）',
      ['agent', 'trigger'],
    ),
  ),
  toolCalls: registry.register(
    new Counter(
      'jianlan_tool_calls_total',
      '医疗工具调用次数',
      ['tool', 'category', 'risk', 'result'],
    ),
  ),
  humanTasks: registry.register(
    new Counter('jianlan_human_tasks_total', '人工在环任务处理次数', ['outcome']),
  ),
  cdsAlerts: registry.register(
    new Counter('jianlan_cds_alerts_total', 'CDS 临床决策提醒次数', ['kind', 'severity']),
  ),
};

/** 智能体运行结果（status 标签低基数枚举） */
export type AgentRunStatus = 'completed' | 'failed' | 'cancelled' | 'needs_human';
export type ToolCallResult = 'success' | 'error' | 'denied' | 'timeout';
export type HumanTaskOutcome = 'approved' | 'rejected' | 'expired' | 'cancelled';

/** 记录一次智能体运行（含时长） */
export function recordAgentRun(opts: {
  agent: string;
  status: AgentRunStatus | (string & {});
  trigger: string;
  durationSeconds: number;
}): void {
  const common = { agent: opts.agent, trigger: opts.trigger };
  businessMetrics.agentRuns.inc({ ...common, status: opts.status });
  businessMetrics.agentRunDuration.observe(common, opts.durationSeconds);
}

/** 记录一次医疗工具调用 */
export function recordToolCall(opts: {
  tool: string;
  category: string;
  risk: string;
  result: ToolCallResult | (string & {});
}): void {
  businessMetrics.toolCalls.inc(opts);
}

/** 记录一次 CDS 提醒 */
export function recordCdsAlert(opts: { kind: string; severity: string }): void {
  businessMetrics.cdsAlerts.inc(opts);
}

/** 记录一次人工在环任务处置 */
export function recordHumanTask(outcome: HumanTaskOutcome | (string & {})): void {
  businessMetrics.humanTasks.inc({ outcome });
}
