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
import { resolveFhirMappingMode } from '../agents/healthProfileEnforce.js';
import { assertSnapshotMatchesContract, buildProfileContractEnvelope } from '../agents/healthProfileContract.js';
import {
  buildProfileAccessEvent,
  emitProfileAccessEvent,
  type ProfileAccessOutcome,
  type ProfileAccessSink,
  resolveProfileAccessLogMode,
} from '../agents/profileAccessLog.js';
import { PROFILE_LABEL_REGISTRY_VERSION } from '../agents/healthProfileLabels.js';
import { getProfileReadMetricsReport, recordProfileReadOutcome } from '../agents/profileReadMetrics.js';
import { getFhirTransportReport } from '../agents/healthProfileFhirTransportMetrics.js';
import { describeProfileSource } from '../agents/healthProfileSourceDescriptor.js';
import {
  classifyProfileReadFailure,
  type HealthProfileSource,
  resolveHealthProfileSource,
} from '../agents/healthProfileSource.js';
import { requirePermissionCode } from '../middleware/auth.js';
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

/** 惰性解析数据源（失败即抛错，不静默降级为内存源） */
export function defaultHealthProfileSource(): HealthProfileSource {
  if (cachedSource !== null) return cachedSource;
  cachedSource = resolveHealthProfileSource({
    source: process.env.HEALTH_PROFILE_SOURCE,
    testDatabaseUrl: process.env.TEST_DATABASE_URL,
    envFileText: loadEnvFileText(),
  });
  return cachedSource;
}

/** 测试用：注入数据源并清空缓存 */
export function _setHealthProfileSourceForTest(source: HealthProfileSource | null): void {
  cachedSource = source;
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
      try {
        const source = defaultHealthProfileSource();
        const read = await source.read(patientRef);
        const asOf = new Date().toISOString();
        recordProfileReadOutcome('OK', asOf);
        const snapshot = buildHealthProfile(read.bundle, {
          asOf,
          mapping: mappingMode,
        });
        assertSnapshotMatchesContract(snapshot);
        recordProfileAccess(c, {
          patientRef,
          outcome: 'OK',
          occurredAt: asOf,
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
            },
            'ok',
            c.traceId,
          ),
        );
      } catch (e) {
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
        const code = failure.businessCode === 'SERVICE_NOT_READY' ? ErrorCode.SERVICE_UNAVAILABLE : ErrorCode.INTERNAL_ERROR;
        return json(fail(code, `画像快照生成失败[${failure.reason}]：${failure.detail}`, c.traceId), status);
      }
    },
  },
];

/** 契约探针端点：不需要患者数据即可校验契约信封（同一权限码） */
export const healthProfileContractRoutes: RouteDef[] = [
  /**
   * S34-C1：数据源 descriptor 只读端点（独立端点，理由见 `healthProfileSourceDescriptor.ts` 头注释）。
   * 恒定 200；配置不可用时 `configured=false` + 稳定 `reasonCode`，绝不回显 token / 连接串原文。
   * 必须注册在 `:patientRef` 之前（静态路径优先，否则会被当成患者引用）。
   */
  {
    method: 'GET',
    path: '/api/v1/patient-profile/source',
    auth: true,
    handle: (c: Ctx): Response => {
      const denied = requirePermissionCode(c, HEALTH_PROFILE_PERMISSIONS.READ);
      if (denied) return denied;
      return json(
        ok(
          describeProfileSource({
            source: process.env.HEALTH_PROFILE_SOURCE,
            testDatabaseUrl: process.env.TEST_DATABASE_URL,
            envFileText: loadEnvFileText(),
            fhirBaseUrl: process.env.FHIR_GATEWAY_BASE_URL,
            fhirToken: process.env.FHIR_GATEWAY_TOKEN,
          }),
          'ok',
          c.traceId,
        ),
      );
    },
  },
  /**
   * S34-C2：FHIR 传输层可观测（独立端点；理由见 `healthProfileFhirTransportMetrics.ts` 头注释）。
   * 未装配 / 无样本时 `available=false` + 固定原因码 + `window=null`，绝不补零。
   */
  {
    method: 'GET',
    path: '/api/v1/patient-profile/transport',
    auth: true,
    handle: (c: Ctx): Response => {
      const denied = requirePermissionCode(c, HEALTH_PROFILE_PERMISSIONS.READ);
      if (denied) return denied;
      return json(ok(getFhirTransportReport(), 'ok', c.traceId));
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
      return json(ok(buildProfileContractEnvelope(), 'ok', c.traceId));
    },
  },
];

export const allHealthProfileRoutes: RouteDef[] = [...healthProfileContractRoutes, ...healthProfileRoutes];
