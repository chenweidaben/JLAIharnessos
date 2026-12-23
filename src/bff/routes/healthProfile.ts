/**
 * 健康画像域 · 只读快照路由（S24）
 *
 * 边界（本轮）：
 *  - **未接真实临床数据源**：默认走内存 Bundle 源（零 IO），只有显式
 *    `HEALTH_PROFILE_SOURCE=test-db-readonly` 才启用 `jl_s10_it` 只读源；
 *  - 院内主库 `jlmedaios` 既不写**也不读**（适配器构造期即拒绝）；
 *  - 权限面：`patient_profile:read` 单一码，判定只经 `requirePermissionCode`（内部即
 *    `authz.ts` 的 `decidePermission`），路由内不出现任何内联角色判断。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { buildHealthProfile } from '../agents/healthProfile.js';
import { buildProfileWithLookback, type ProfileLookbackStats } from '../agents/healthProfileLookback.js';
import { buildProfileReadQueryContract, resolveProfileReadQuery } from '../agents/healthProfileReadQuery.js';
import { resolveFhirMappingMode } from '../agents/healthProfileEnforce.js';
import { assertSnapshotMatchesContract, buildProfileContractEnvelope } from '../agents/healthProfileContract.js';
import {
  buildProfileAccessEndpointEvent,
  buildProfileAccessEvent,
  emitProfileAccessEvent,
  type ProfileAccessOutcome,
  type ProfileAccessSink,
  resolveProfileAccessLogMode,
} from '../agents/profileAccessLog.js';
import { PROFILE_LABEL_REGISTRY_VERSION } from '../agents/healthProfileLabels.js';
import { getProfileReadMetricsReport, recordProfileReadOutcome } from '../agents/profileReadMetrics.js';
import { getAuthzDecisionReport } from '../agents/authzDecisionMetrics.js';
import { getFhirTransportReport } from '../agents/healthProfileFhirTransportMetrics.js';
import { describeProfileSource } from '../agents/healthProfileSourceDescriptor.js';
import {
  gateHealthProfileSource,
  getDefaultProfileReadGate,
  isProfileReadBusyError,
} from '../agents/healthProfileReadConcurrency.js';
import {
  breakerHealthProfileSource,
  getDefaultProfileReadBreaker,
  isProfileReadBreakerOpenError,
} from '../agents/healthProfileReadBreaker.js';
import { asReadSource, resolveHealthProfileSourcePort } from '../agents/healthProfileSourcePort.js';
import {
  classifyProfileReadFailure,
  type HealthProfileSource,
  resolveHealthProfileSource,
} from '../agents/healthProfileSource.js';
import { requirePermissionCode } from '../middleware/auth.js';
import { buildFieldProvenance } from '../agents/healthProfileFieldProvenance.js';
import { buildTrustSummary } from '../agents/healthProfileTrustSummary.js';
import {
  buildDegradedTrendWindow,
  buildTrendReport,
  planTrendWindows,
  projectTrendWindow,
  resolveProfileTrendQuery,
  type TrendWindowView,
} from '../agents/healthProfileTrend.js';
import { evaluatePhiNarrowing, resolvePhiNarrowingMode } from '../agents/profilePhiNarrowing.js';
import { HEALTH_PROFILE_PERMISSIONS } from '../permissions.js';
import { type Ctx, ErrorCode, fail, json, ok, type RouteDef } from '../types.js';

const PATIENT_REF_RE = /^[A-Za-z0-9._:-]{1,64}$/;

function loadEnvFileText(): string | null {
  for (const candidate of [join(process.cwd(), '.env'), join(process.cwd(), '..', '.env')]) {
    try {
      return readFileSync(candidate, 'utf8');
    } catch {
      /* 无 .env：保持 null，交给 parseTestDatabaseUrl 判定 */
    }
  }
  return null;
}

let cachedSource: HealthProfileSource | null = null;

/**
 * 惰性解析数据源（失败即抛错，不静默降级为内存源）。
 *
 * S36-C2 起 `HEALTH_PROFILE_SOURCE=fhir-gateway` 也走真实装配：网关端口（配置自检 fail-closed →
 * 非法配置在装配期抛 `SOURCE_NOT_CONFIGURED`，零请求）经 `asReadSource()` 适配成路由可读源。
 * S36-C1：无论哪个源，读路径都套进程级有界并发闸（默认上限 2，硬上限 8，达上限快失败 503）。
 */
export function defaultHealthProfileSource(): HealthProfileSource {
  if (cachedSource !== null) return cachedSource;
  const mode = (process.env.HEALTH_PROFILE_SOURCE ?? '').trim().toLowerCase();
  if (mode === 'fhir-gateway') {
    const port = resolveHealthProfileSourcePort({
      kind: 'fhir-gateway',
      fhirBaseUrl: process.env.FHIR_GATEWAY_BASE_URL,
      fhirToken: process.env.FHIR_GATEWAY_TOKEN,
    });
    cachedSource = withReadGuards(asReadSource(port));
    return cachedSource;
  }
  cachedSource = withReadGuards(
    resolveHealthProfileSource({
      source: process.env.HEALTH_PROFILE_SOURCE,
      testDatabaseUrl: process.env.TEST_DATABASE_URL,
      envFileText: loadEnvFileText(),
    }),
  );
  return cachedSource;
}

/**
 * 读路径两道护栏的统一装配顺序（S36-C1 并发闸 + S37-C2 熔断）：
 * 熔断在**外层**——熔断打开时连闸都不进，直接零请求快失败；
 * 闸在内层——真正放行的读才占用槽位（槽位不因熔断拒绝而虚占）。
 */
function withReadGuards(source: HealthProfileSource): HealthProfileSource {
  return breakerHealthProfileSource(gateHealthProfileSource(source, getDefaultProfileReadGate()), getDefaultProfileReadBreaker());
}

/** 测试用：注入数据源并清空缓存 */
export function _setHealthProfileSourceForTest(source: HealthProfileSource | null): void {
  cachedSource = source;
}

/**
 * 本路由是否真的持有 `fhir-gateway` 读源（`servingReads` 的唯一判据）。
 * 只读缓存、不触发装配：`/source` 是描述端点，不得因为被查一次就悄悄把网关装配起来。
 */
function isFhirGatewayAssemblyActive(): boolean {
  return cachedSource !== null && cachedSource.kind === 'fhir-gateway';
}

/**
 * 访问审计默认 sink（S27-C3）：只往进程日志写一行 JSON，**不写库、不写 `audit.*`**。
 * 等 seq1647 备份授权到位后，替换 sink 即可接入审计链，口径与调用点不动。
 */
const DEFAULT_PROFILE_ACCESS_SINK: ProfileAccessSink = {
  write: (line: string): void => {
    console.info(line);
  },
};

/** 开关默认 off：off 时整条链路直接返回，不构造事件、不写日志 */
function recordProfileAccess(
  c: Ctx,
  input: {
    patientRef: string;
    outcome: ProfileAccessOutcome;
    occurredAt: string;
    asOf: string;
    source: string;
    mappingMode: string;
  },
): void {
  const mode = resolveProfileAccessLogMode();
  if (mode !== 'on') return;
  if (input.patientRef.trim() === '') return;
  const event = buildProfileAccessEvent({
    patientRef: input.patientRef,
    actorId: c.user?.id ?? null,
    permissionCode: HEALTH_PROFILE_PERMISSIONS.READ,
    outcome: input.outcome,
    occurredAt: input.occurredAt,
    asOf: input.asOf,
    source: input.source,
    mappingMode: input.mappingMode,
    labelRegistryVersion: PROFILE_LABEL_REGISTRY_VERSION,
  });
  emitProfileAccessEvent(mode, event, DEFAULT_PROFILE_ACCESS_SINK);
}

/** /source 与 /transport 的端点标识（S35-C2；审计 `source` 字段写 `endpoint:<path>`） */
const SOURCE_ENDPOINT_PATH = '/api/v1/patient-profile/source';
const TRANSPORT_ENDPOINT_PATH = '/api/v1/patient-profile/transport';

/**
 * S49-C3（r68）/ C3（r69）：PHI 收窄追加闸 —— 在 `patient_profile:read` 码门禁**通过之后**再判一次。
 *
 * 默认 `off`：直接返回 null（**现状一字不变**，`permissions:['*']` 的 admin 仍可读）。
 * 三种收窄模式（`explicit-code` / `admin-phi-role` / `step-up-confirm`）由
 * `MEDMUSE_PROFILE_PHI_NARROWING` 显式打开，未知值一律回落 `off`；判定全部在
 * `agents/profilePhiNarrowing.ts` 的纯函数里完成，本函数只负责把拒绝翻成 HTTP 403。
 *
 * 接线范围：主读端点（`GET /api/v1/patient-profile/:patientRef`）+ 五个只读端点
 * （source / transport / metrics / contract / authz-metrics）；未接线前的既有码门禁口径不变。
 */
function denyPhiNarrowing(c: Ctx): Response | null {
  const decision = evaluatePhiNarrowing({
    mode: resolvePhiNarrowingMode(),
    subject: { roles: c.user?.roles ?? [], permissions: c.user?.permissions ?? [] },
    code: HEALTH_PROFILE_PERMISSIONS.READ,
    stepUpConfirmed: false,
  });
  if (decision.allowed) return null;
  return json(fail(ErrorCode.FORBIDDEN, `PHI 收窄拒绝[${decision.mode}]：${decision.reason}`, c.traceId), 403);
}

/**
 * 读失败 → 响应码的**单一来源表达式**。
 *
 * S33-C3 错误码矩阵机检按下面这条字面逐字比对，并带一条「删掉它必须变红」的反证。
 * 反证只在字面**唯一**时成立：任何一个 handler 各自复制一份，替换第一处后字面仍然存在，反证就失效。
 * r81/S62 第 7 批 P2-A 新增端点时正是复制了一份，被 `unit-full` 当场判红（4 例 fail），
 * 因此收敛到这里：两个 handler 都只调用本函数，字面全文件唯一。
 */
function responseCodeForReadFailure(failure: { businessCode: string }): number {
  return failure.businessCode === 'SERVICE_NOT_READY' ? ErrorCode.SERVICE_UNAVAILABLE : ErrorCode.INTERNAL_ERROR;
}

/** S45-C2：权限判定可观测端点（只读；同一 PHI 权限码，不新立码以保单一来源） */
export const AUTHZ_METRICS_ENDPOINT_PATH = '/api/v1/patient-profile/authz-metrics';

/** r81/S62 第 7 批 P2-A：来源可信度与覆盖度汇总端点（追加只读面，患者引用走 query） */
export const PROVENANCE_SUMMARY_ENDPOINT_PATH = '/api/v1/patient-profile/provenance-summary';

/** r81/S62 第 8 批 P2-C：来源可信度趋势 / 时间轴端点（追加只读面，患者引用与窗口参数走 query） */
export const PROVENANCE_TREND_ENDPOINT_PATH = '/api/v1/patient-profile/provenance-trend';

/**
 * S35-C2：运维只读端点的访问审计（患者维度**不适用**）。
 *
 * 与患者维度事件共用同一套固定字段与结果码字典（`OK` / `PERMISSION_DENIED` /
 * `BAD_REQUEST` / `INTERNAL_ERROR`），但 `patientRefHash` 等三个患者字段写显式
 * `not-applicable`，**绝不伪造 patientRef**；开关仍只认 `MEDMUSE_PROFILE_ACCESS_LOG=on`，
 * off 时零输出（连事件都不构造）。不写库、不写 `audit.*`。
 */
function recordEndpointAccess(c: Ctx, endpointPath: string, outcome: ProfileAccessOutcome): void {
  const mode = resolveProfileAccessLogMode();
  if (mode !== 'on') return;
  const event = buildProfileAccessEndpointEvent({
    endpointPath,
    actorId: c.user?.id ?? null,
    permissionCode: HEALTH_PROFILE_PERMISSIONS.READ,
    outcome,
    occurredAt: new Date().toISOString(),
    mappingMode: resolveFhirMappingMode(),
    labelRegistryVersion: PROFILE_LABEL_REGISTRY_VERSION,
  });
  emitProfileAccessEvent(mode, event, DEFAULT_PROFILE_ACCESS_SINK);
}

export const healthProfileRoutes: RouteDef[] = [
  {
    method: 'GET',
    path: '/api/v1/patient-profile/:patientRef',
    auth: true,
    handle: async (c: Ctx): Promise<Response> => {
      const denied = requirePermissionCode(c, HEALTH_PROFILE_PERMISSIONS.READ);
      if (denied) {
        // 拒绝也要留痕（谁被挡、凭哪个码）——开关 off 时零输出
        recordProfileAccess(c, {
          patientRef: c.params.patientRef ?? '',
          outcome: 'PERMISSION_DENIED',
          occurredAt: new Date().toISOString(),
          asOf: '',
          source: 'unknown',
          mappingMode: 'off',
        });
        return denied;
      }

      // S49-C3：码门禁通过后追加 PHI 收窄判定（默认 off → 恒 null，现状不变）
      const narrowed = denyPhiNarrowing(c);
      if (narrowed) {
        recordProfileAccess(c, {
          patientRef: c.params.patientRef ?? '',
          outcome: 'PERMISSION_DENIED',
          occurredAt: new Date().toISOString(),
          asOf: '',
          source: 'unknown',
          mappingMode: 'off',
        });
        return narrowed;
      }

      const patientRef = c.params.patientRef?.trim() ?? '';
      if (!PATIENT_REF_RE.test(patientRef)) {
        recordProfileAccess(c, {
          patientRef,
          outcome: 'BAD_REQUEST',
          occurredAt: new Date().toISOString(),
          asOf: '',
          source: 'unknown',
          mappingMode: 'off',
        });
        return json(fail(ErrorCode.BAD_REQUEST, 'patientRef 只允许字母数字与 . _ : -，长度 1-64', c.traceId), 400);
      }

      const mappingMode = resolveFhirMappingMode();
      // S40-C1：可选查询参数在**触碰数据源之前**校验（非法入参零请求，loopback mock 计数可反证）。
      // 两个参数都不给时 resolution 为 { asOf: null, lookbackDays: null }，后续走原路径。
      const readQuery = resolveProfileReadQuery(c.query);
      if (!readQuery.ok) {
        recordProfileAccess(c, {
          patientRef,
          outcome: 'BAD_REQUEST',
          occurredAt: new Date().toISOString(),
          asOf: '',
          source: 'unknown',
          mappingMode,
        });
        return json(
          fail(ErrorCode.BAD_REQUEST, `查询参数非法[${readQuery.reason}]：${readQuery.detail}`, c.traceId),
          400,
        );
      }

      try {
        const source = defaultHealthProfileSource();
        const read = await source.read(patientRef);
        const nowIso = new Date().toISOString();
        // 查询给了 asOf → 快照口径取该时点（已校验非未来）；不给 → 仍取请求时刻（与接入前逐字一致）
        const asOf = readQuery.asOf ?? nowIso;
        recordProfileReadOutcome('OK', nowIso);
        // S40-C1：只有真的给了 lookbackDays 才走回溯组合器；否则直接 buildHealthProfile（原路径零旁路）
        let snapshot: ReturnType<typeof buildHealthProfile>;
        let lookback: ProfileLookbackStats | null = null;
        if (readQuery.lookbackDays !== null) {
          const built = buildProfileWithLookback(read.bundle, {
            asOf,
            mapping: mappingMode,
            lookbackDays: readQuery.lookbackDays,
          });
          snapshot = built.snapshot;
          lookback = built.stats;
        } else {
          snapshot = buildHealthProfile(read.bundle, { asOf, mapping: mappingMode });
        }
        assertSnapshotMatchesContract(snapshot);
        recordProfileAccess(c, {
          patientRef,
          outcome: 'OK',
          occurredAt: nowIso,
          asOf,
          source: read.kind,
          mappingMode,
        });
        return json(
          ok(
            {
              source: read.kind,
              realDataSourceConnected: read.realDataSourceConnected,
              contract: buildProfileContractEnvelope(mappingMode),
              // S29-C2：行数统计（服务端算 nearLimit），内存源为 null；快照 12 键与信封 9 键不变
              read: read.stats ?? null,
              snapshot,
              // S40-C1：只有窗口开启时才出现该段（默认路径响应体与接入前逐字相等，不新增任何键）
              ...(lookback === null ? {} : { lookback }),
            },
            'ok',
            c.traceId,
          ),
        );
      } catch (e) {
        // S37-C2：熔断打开（冷却期内）——连数据源都没碰，固定码快失败，**不计入**读指标
        if (isProfileReadBreakerOpenError(e)) {
          recordProfileAccess(c, {
            patientRef,
            outcome: 'INTERNAL_ERROR',
            occurredAt: new Date().toISOString(),
            asOf: '',
            source: 'unknown',
            mappingMode,
          });
          return json(
            fail(ErrorCode.SERVICE_UNAVAILABLE, `画像快照生成失败[${e.reason}]：${e.detail}`, c.traceId),
            503,
          );
        }
        // S36-C1：并发闸拒绝（快失败）。闸拒绝的请求根本没走到数据源，因此**不计入**读指标
        // （byReason 只统计真正到达数据源的读），也不伪造成 TIMEOUT/CONNECTION 六类原因码之一。
        if (isProfileReadBusyError(e)) {
          recordProfileAccess(c, {
            patientRef,
            outcome: 'INTERNAL_ERROR',
            occurredAt: new Date().toISOString(),
            asOf: '',
            source: 'unknown',
            mappingMode,
          });
          return json(
            fail(ErrorCode.SERVICE_UNAVAILABLE, `画像快照生成失败[${e.reason}]：${e.detail}`, c.traceId),
            503,
          );
        }
        // S28-C1：读取异常统一映射到既有失败语义（超时/连接/关闭 → 503；查询/超限 → 500），
        // 路由永不抛、进程永不因数据源异常崩溃。
        const failure = classifyProfileReadFailure(e);
        // S29-C1：失败结局按六类原因码入近窗（超时/截断/已关闭等分别可辨识）
        recordProfileReadOutcome(failure.reason, new Date().toISOString());
        recordProfileAccess(c, {
          patientRef,
          outcome: 'INTERNAL_ERROR',
          occurredAt: new Date().toISOString(),
          asOf: '',
          source: 'unknown',
          mappingMode,
        });
        const status = failure.httpStatus;
        const code = responseCodeForReadFailure(failure);
        return json(fail(code, `画像快照生成失败[${failure.reason}]：${failure.detail}`, c.traceId), status);
      }
    },
  },
];

/** 契约探针端点：不需要患者数据即可校验契约信封（同一权限码） */
export const healthProfileContractRoutes: RouteDef[] = [
  /**
   * r81/S62 第 7 批 P2-A：来源可信度与覆盖度汇总（产品面首次把 provenance 送上运行态）。
   *
   * 为什么是独立端点而不是塞进主读路径：
   *  - 主读路径的响应体必须与接入前**逐字相等**（12 键快照 + 9 键信封 + read/lookback 追加段），
   *    任何新键都会破坏 r79 冻结的契约与前端契约漂移机检；
   *  - 本端点是**追加只读面**，引用同一数据源、同一并发闸、同一熔断器、同一权限码，
   *    因此"能不能读"的判定与主读路径完全同源，不存在第二套授权口径。
   *
   * 语义口径（详见 `agents/healthProfileTrustSummary.ts` 头注释）：
   *  - 只汇总"能证明的"：字段归属来自 BFF 侧 provenance 纯函数，缺失维度写 missing，不补 0；
   *  - 不返回任何字段取值、不含患者标识（patientRef 只用于读数据，不回显）；
   *  - 跨源一致性**不在本端点**：当前读路径是单源读取，没有多源合并就没有冲突可判。
   */
  {
    method: 'GET',
    path: PROVENANCE_SUMMARY_ENDPOINT_PATH,
    auth: true,
    handle: async (c: Ctx): Promise<Response> => {
      const denied = requirePermissionCode(c, HEALTH_PROFILE_PERMISSIONS.READ);
      if (denied) {
        recordEndpointAccess(c, PROVENANCE_SUMMARY_ENDPOINT_PATH, 'PERMISSION_DENIED');
        return denied;
      }
      const narrowed = denyPhiNarrowing(c);
      if (narrowed) {
        recordEndpointAccess(c, PROVENANCE_SUMMARY_ENDPOINT_PATH, 'PERMISSION_DENIED');
        return narrowed;
      }
      // 患者引用走 query 而非路径参数：本端点必须能注册在 `:patientRef` 之前而不与其争夺路径段
      const patientRef = (c.query.get('patientRef') ?? '').trim();
      if (!PATIENT_REF_RE.test(patientRef)) {
        recordEndpointAccess(c, PROVENANCE_SUMMARY_ENDPOINT_PATH, 'BAD_REQUEST');
        return json(fail(ErrorCode.BAD_REQUEST, 'patientRef 只允许字母数字与 . _ : -，长度 1-64', c.traceId), 400);
      }
      const mappingMode = resolveFhirMappingMode();
      const readQuery = resolveProfileReadQuery(c.query);
      if (!readQuery.ok) {
        recordEndpointAccess(c, PROVENANCE_SUMMARY_ENDPOINT_PATH, 'BAD_REQUEST');
        return json(
          fail(ErrorCode.BAD_REQUEST, `查询参数非法[${readQuery.reason}]：${readQuery.detail}`, c.traceId),
          400,
        );
      }
      let evidenceReason: string | null = null;
      try {
        const source = defaultHealthProfileSource();
        const read = await source.read(patientRef);
        const nowIso = new Date().toISOString();
        const asOf = readQuery.asOf ?? nowIso;
        const snapshot =
          readQuery.lookbackDays === null
            ? buildHealthProfile(read.bundle, { asOf, mapping: mappingMode })
            : buildProfileWithLookback(read.bundle, { asOf, mapping: mappingMode, lookbackDays: readQuery.lookbackDays }).snapshot;
        assertSnapshotMatchesContract(snapshot);
        const provenance = buildFieldProvenance({
          snapshot,
          mappingMode,
          labelRegistryVersion: PROFILE_LABEL_REGISTRY_VERSION,
          evidence: { readOk: true, reasonCode: null },
        });
        const summary = buildTrustSummary({
          snapshot,
          provenance,
          mappingMode,
          labelRegistryVersion: PROFILE_LABEL_REGISTRY_VERSION,
          evidence: { readOk: true, reasonCode: null },
        });
        recordProfileAccess(c, {
          patientRef,
          outcome: 'OK',
          occurredAt: nowIso,
          asOf,
          source: read.kind,
          mappingMode,
        });
        return json(ok({ source: read.kind, realDataSourceConnected: read.realDataSourceConnected, summary }, 'ok', c.traceId));
      } catch (e) {
        // 读失败：**不**编造一份"降级汇总"（没有快照就没有字段统计），统一按既有失败语义返回
        if (isProfileReadBreakerOpenError(e)) {
          evidenceReason = e.reason;
        } else if (isProfileReadBusyError(e)) {
          evidenceReason = e.reason;
        }
        if (evidenceReason !== null) {
          recordEndpointAccess(c, PROVENANCE_SUMMARY_ENDPOINT_PATH, 'INTERNAL_ERROR');
          return json(fail(ErrorCode.SERVICE_UNAVAILABLE, `可信度汇总生成失败[${evidenceReason}]`, c.traceId), 503);
        }
        const failure = classifyProfileReadFailure(e);
        recordEndpointAccess(c, PROVENANCE_SUMMARY_ENDPOINT_PATH, 'INTERNAL_ERROR');
        const code = responseCodeForReadFailure(failure);
        return json(fail(code, `可信度汇总生成失败[${failure.reason}]：${failure.detail}`, c.traceId), failure.httpStatus);
      }
    },
  },
  /**
   * r81/S62 第 8 批 P2-C：来源可信度趋势 / 时间轴（独立端点，理由见 `healthProfileTrend.ts` 头注释）。
   *
   * 与汇总端点同一套权限码 / PHI 收窄闸 / 并发闸 / 熔断器 / 失败分类；患者引用与窗口参数走 query。
   * 语义口径：
   *  - 以 `asOf` 为终点向过去取 `windows` 个窗口、每窗口一步长 `stepDays`；窗口读取**串行**，
   *    避免撞读路径并发闸；
   *  - 每窗口复用 `buildTrustSummary` 判定（不另立口径）：有数据 `present`、无数据 `absent`（不补零）、
   *    读取失败 `degraded`（账本 null，不当成 0）；
   *  - 响应零 PHI：不含 patientRef / 姓名 / 字段取值。
   */
  {
    method: 'GET',
    path: PROVENANCE_TREND_ENDPOINT_PATH,
    auth: true,
    handle: async (c: Ctx): Promise<Response> => {
      const denied = requirePermissionCode(c, HEALTH_PROFILE_PERMISSIONS.READ);
      if (denied) {
        recordEndpointAccess(c, PROVENANCE_TREND_ENDPOINT_PATH, 'PERMISSION_DENIED');
        return denied;
      }
      const narrowed = denyPhiNarrowing(c);
      if (narrowed) {
        recordEndpointAccess(c, PROVENANCE_TREND_ENDPOINT_PATH, 'PERMISSION_DENIED');
        return narrowed;
      }
      const patientRef = (c.query.get('patientRef') ?? '').trim();
      if (!PATIENT_REF_RE.test(patientRef)) {
        recordEndpointAccess(c, PROVENANCE_TREND_ENDPOINT_PATH, 'BAD_REQUEST');
        return json(fail(ErrorCode.BAD_REQUEST, 'patientRef 只允许字母数字与 . _ : -，长度 1-64', c.traceId), 400);
      }
      const trendQuery = resolveProfileTrendQuery(c.query);
      if (!trendQuery.ok) {
        recordEndpointAccess(c, PROVENANCE_TREND_ENDPOINT_PATH, 'BAD_REQUEST');
        return json(
          fail(ErrorCode.BAD_REQUEST, `查询参数非法[${trendQuery.reason}]：${trendQuery.detail}`, c.traceId),
          400,
        );
      }
      const mappingMode = resolveFhirMappingMode();
      const plans = planTrendWindows({ asOf: trendQuery.asOf, windows: trendQuery.windows, stepDays: trendQuery.stepDays });

      let source: HealthProfileSource;
      try {
        source = defaultHealthProfileSource();
      } catch (e) {
        // 装配失败：连窗口读都没进；按既有失败语义返回（不编造趋势账本）
        if (isProfileReadBreakerOpenError(e) || isProfileReadBusyError(e)) {
          recordEndpointAccess(c, PROVENANCE_TREND_ENDPOINT_PATH, 'INTERNAL_ERROR');
          return json(fail(ErrorCode.SERVICE_UNAVAILABLE, `趋势读取装配失败[${e.reason}]`, c.traceId), 503);
        }
        const failure = classifyProfileReadFailure(e);
        recordEndpointAccess(c, PROVENANCE_TREND_ENDPOINT_PATH, 'INTERNAL_ERROR');
        const code = responseCodeForReadFailure(failure);
        return json(fail(code, `趋势读取装配失败[${failure.reason}]：${failure.detail}`, c.traceId), failure.httpStatus);
      }

      const series: TrendWindowView[] = [];
      let sourceKind = source.kind;
      let realConnected = false;
      // 串行逐窗口读取：避免并发闸被同一次趋势请求占满；单窗口失败只标 degraded，不拖垮整页
      for (const plan of plans) {
        try {
          const read = await source.read(patientRef);
          sourceKind = read.kind;
          realConnected = read.realDataSourceConnected;
          const snapshot = buildHealthProfile(read.bundle, { asOf: plan.endAt, mapping: mappingMode });
          assertSnapshotMatchesContract(snapshot);
          const provenance = buildFieldProvenance({
            snapshot,
            mappingMode,
            labelRegistryVersion: PROFILE_LABEL_REGISTRY_VERSION,
            evidence: { readOk: true, reasonCode: null },
          });
          const summary = buildTrustSummary({
            snapshot,
            provenance,
            mappingMode,
            labelRegistryVersion: PROFILE_LABEL_REGISTRY_VERSION,
            evidence: { readOk: true, reasonCode: null },
          });
          series.push(projectTrendWindow(plan, summary));
        } catch (e) {
          let degradedReason: string;
          if (isProfileReadBreakerOpenError(e) || isProfileReadBusyError(e)) {
            degradedReason = e.reason;
          } else {
            const failure = classifyProfileReadFailure(e);
            degradedReason = failure.reason;
            // 熔断 / 并发闸拒绝未触达数据源，不计入读指标；其余失败按六类原因入近窗
            recordProfileReadOutcome(failure.reason, new Date().toISOString());
          }
          series.push(buildDegradedTrendWindow(plan, degradedReason));
        }
      }

      recordProfileAccess(c, {
        patientRef,
        outcome: 'OK',
        occurredAt: new Date().toISOString(),
        asOf: trendQuery.asOf,
        source: sourceKind,
        mappingMode,
      });
      const report = buildTrendReport({
        asOf: trendQuery.asOf,
        windows: trendQuery.windows,
        stepDays: trendQuery.stepDays,
        series,
      });
      return json(ok({ source: sourceKind, realDataSourceConnected: realConnected, trend: report }, 'ok', c.traceId));
    },
  },
  /**
   * S34-C1：数据源 descriptor 只读端点（独立端点，理由见 `healthProfileSourceDescriptor.ts` 头注释）。
   * 恒定 200；配置不可用时 `configured=false` + 稳定 `reasonCode`，绝不回显 token / 连接串原文。
   * 必须注册在 `:patientRef` 之前（静态路径优先，否则会被当成患者引用）。
   * S35-C2：`MEDMUSE_PROFILE_ACCESS_LOG=on` 时记一条患者维度「不适用」的访问事件（不伪造 patientRef）。
   */
  {
    method: 'GET',
    path: SOURCE_ENDPOINT_PATH,
    auth: true,
    handle: (c: Ctx): Response => {
      const denied = requirePermissionCode(c, HEALTH_PROFILE_PERMISSIONS.READ);
      if (denied) {
        recordEndpointAccess(c, SOURCE_ENDPOINT_PATH, 'PERMISSION_DENIED');
        return denied;
      }
      // S49-C3/C3：码门禁通过后追加 PHI 收窄判定（默认 off → 恒 null，现状不变）
      const narrowed = denyPhiNarrowing(c);
      if (narrowed) {
        recordEndpointAccess(c, SOURCE_ENDPOINT_PATH, 'PERMISSION_DENIED');
        return narrowed;
      }
      let report: ReturnType<typeof describeProfileSource>;
      try {
        report = describeProfileSource({
          source: process.env.HEALTH_PROFILE_SOURCE,
          testDatabaseUrl: process.env.TEST_DATABASE_URL,
          envFileText: loadEnvFileText(),
          fhirBaseUrl: process.env.FHIR_GATEWAY_BASE_URL,
          fhirToken: process.env.FHIR_GATEWAY_TOKEN,
        });
      } catch {
        // 只回固定文案 + 结果码，绝不把任何配置原文（连接串 / 令牌 / 环境变量值）带进响应
        recordEndpointAccess(c, SOURCE_ENDPOINT_PATH, 'INTERNAL_ERROR');
        return json(fail(ErrorCode.INTERNAL_ERROR, '数据源 descriptor 生成失败（详见服务端日志）', c.traceId), 500);
      }
      // S36-C2：`servingReads` 如实反映「本进程是否真的装配了 fhir-gateway 读源」：
      // 配置合法但还没装配（本路由尚未持有 fhir 源）仍为 false；装配成功后才为 true。
      // 判据取**本路由实际持有的数据源**（`cachedSource.kind`），不依赖传输层全局标记——
      // 后者是进程级计数状态，别的测试/别的配置路径置位后会把本配置的描述说成「在服务」。
      const effective =
        report.kind === 'fhir-gateway' && report.configured && isFhirGatewayAssemblyActive()
          ? { ...report, servingReads: true }
          : report;
      recordEndpointAccess(c, SOURCE_ENDPOINT_PATH, 'OK');
      return json(ok(effective, 'ok', c.traceId));
    },
  },
  /**
   * S34-C2：FHIR 传输层可观测（独立端点；理由见 `healthProfileFhirTransportMetrics.ts` 头注释）。
   * 未装配 / 无样本时 `available=false` + 固定原因码 + `window=null`，绝不补零。
   */
  {
    method: 'GET',
    path: TRANSPORT_ENDPOINT_PATH,
    auth: true,
    handle: (c: Ctx): Response => {
      const denied = requirePermissionCode(c, HEALTH_PROFILE_PERMISSIONS.READ);
      if (denied) {
        recordEndpointAccess(c, TRANSPORT_ENDPOINT_PATH, 'PERMISSION_DENIED');
        return denied;
      }
      // S49-C3/C3：码门禁通过后追加 PHI 收窄判定（默认 off → 恒 null，现状不变）
      const narrowed = denyPhiNarrowing(c);
      if (narrowed) {
        recordEndpointAccess(c, TRANSPORT_ENDPOINT_PATH, 'PERMISSION_DENIED');
        return narrowed;
      }
      const report = getFhirTransportReport();
      recordEndpointAccess(c, TRANSPORT_ENDPOINT_PATH, 'OK');
      return json(ok(report, 'ok', c.traceId));
    },
  },
  /**
   * S29-C1：画像读路径可观测端点（独立端点，理由见 agents/profileReadMetrics.ts 头注释）。
   * 无样本时仍 200，但 `available=false` + `window=null`，绝不返回假零。
   */
  {
    method: 'GET',
    path: '/api/v1/patient-profile/metrics',
    auth: true,
    handle: (c: Ctx): Response => {
      const denied = requirePermissionCode(c, HEALTH_PROFILE_PERMISSIONS.READ);
      if (denied) return denied;
      // S49-C3/C3：码门禁通过后追加 PHI 收窄判定（默认 off → 恒 null，现状不变）
      const narrowed = denyPhiNarrowing(c);
      if (narrowed) {
        recordEndpointAccess(c, '/api/v1/patient-profile/metrics', 'PERMISSION_DENIED');
        return narrowed;
      }
      return json(ok(getProfileReadMetricsReport(), 'ok', c.traceId));
    },
  },
  {
    method: 'GET',
    path: '/api/v1/patient-profile/contract',
    auth: true,
    handle: async (c: Ctx): Promise<Response> => {
      const denied = requirePermissionCode(c, HEALTH_PROFILE_PERMISSIONS.READ);
      if (denied) return denied;
      // S49-C3/C3：码门禁通过后追加 PHI 收窄判定（默认 off → 恒 null，现状不变）
      const narrowed = denyPhiNarrowing(c);
      if (narrowed) {
        recordEndpointAccess(c, '/api/v1/patient-profile/contract', 'PERMISSION_DENIED');
        return narrowed;
      }
      // S40-C1：查询参数面（`asOf` / `lookbackDays` + 400 原因码）作为**追加段**下发。
      // 信封本体仍为 9 键（`buildProfileContractEnvelope()` 不动），因此 §8 冻结句与前 177 行指纹逐字不变。
      return json(
        ok({ ...buildProfileContractEnvelope(), readQuery: buildProfileReadQueryContract() }, 'ok', c.traceId),
      );
    },
  },
  /**
   * S45-C2：权限判定可观测（只读）。回答「403 / 401 为什么」：
   * `byBasis`（explicit / wildcard / admin / report-group / none）+ `byDenyCause`
   * （`phi-admin-bypass-blocked` 即 S44-C3 收窄的预期结果 / `phi-wildcard-exempt` / `no-code` / `unauthenticated`）。
   *
   * 为什么挂 `patient_profile:read` 而不新立权限码：本视图只含**计数**（无主体标识、无患者标识、无 JWT），
   * 语义上仍属「能读画像的人才可看画像授权状况」；新立一个码会让权限注册表与旁路策略各多一处同步点，
   * 违背「单一来源」。契约文档不覆盖本端点（366 行与前 177 行指纹不受影响）。
   */
  {
    method: 'GET',
    path: AUTHZ_METRICS_ENDPOINT_PATH,
    auth: true,
    handle: (c: Ctx): Response => {
      const denied = requirePermissionCode(c, HEALTH_PROFILE_PERMISSIONS.READ);
      if (denied) return denied;
      // S49-C3/C3：码门禁通过后追加 PHI 收窄判定（默认 off → 恒 null，现状不变）
      const narrowed = denyPhiNarrowing(c);
      if (narrowed) {
        recordEndpointAccess(c, AUTHZ_METRICS_ENDPOINT_PATH, 'PERMISSION_DENIED');
        return narrowed;
      }
      return json(ok(getAuthzDecisionReport(), 'ok', c.traceId));
    },
  },
];

export const allHealthProfileRoutes: RouteDef[] = [...healthProfileContractRoutes, ...healthProfileRoutes];
