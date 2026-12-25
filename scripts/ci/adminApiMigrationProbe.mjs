/**
 * 健澜科技数智医院智能体
 * Copyright (c) 2026 杭州健澜科技有限公司. All Rights Reserved.
 *
 * 第二批 admin 页面统一层迁移探针（只读取证，不改源码、不发院内库请求）：
 * 对 26 个已迁移端点，逐端点发三列请求并记录 HTTP 状态 / 业务信封 code：
 *   ① noToken：    无 Authorization（裸请求基线，期望 401/40100）；
 *   ② adminBearer：真 Bearer（admin demo-login JWT，期望 200/code=0）；
 *   ③ nurse：      nurse Bearer（角色反证，期望 403/40300；权限码对护士开放的端点除外）。
 * 另附 PHI 反证：`/patient-profile/provenance-summary` admin 200 / nurse 403。
 *
 * 与 `authFallbackProbe.mjs` 的区别：本探针直连 BFF（Node 侧 fetch，不走浏览器反代），
 * 端点全部为只读 GET；证据结构与 `reports/ci/admin-api-migration-batch2-probe-20261223.json` 同构。
 *
 * 用法：
 *   bun run scripts/ci/adminApiMigrationProbe.mjs --json=reports/ci/admin-api-migration-batch2-probe-20261223.json
 * 环境变量：BFF_BASE（默认 http://127.0.0.1:18500）、PROBE_HOST（写入证据 host 字段，默认 local-windows）。
 */

import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPT_DIR = dirname(SCRIPT_PATH);
const REPO_ROOT = resolve(SCRIPT_DIR, '../..');

const BFF_BASE = process.env.BFF_BASE ?? 'http://127.0.0.1:18500';
const PROBE_HOST = process.env.PROBE_HOST ?? 'local-windows';

const JSON_ARG = process.argv.find((a) => a.startsWith('--json='));
const REPORT_REL =
  JSON_ARG === undefined
    ? 'reports/ci/admin-api-migration-batch2-probe-20261223.json'
    : JSON_ARG.slice('--json='.length);

/** 26 个已迁移端点（rel 中的查询参数为演示态取值；与页面源码变量对应关系见批次文档）。 */
const ENDPOINTS = [
  { file: 'web/src/pages/admin/Alerts/index.tsx', rel: '/admin/alerts', method: 'GET' },
  { file: 'web/src/pages/admin/Dashboard/index.tsx', rel: '/admin/dashboard', method: 'GET' },
  { file: 'web/src/pages/admin/Health/index.tsx', rel: '/admin/health', method: 'GET' },
  { file: 'web/src/pages/admin/DataAsset/index.tsx', rel: '/admin/data-asset/inventory', method: 'GET' },
  { file: 'web/src/pages/admin/DataGovernance/index.tsx', rel: '/admin/data/governance', method: 'GET' },
  { file: 'web/src/pages/admin/Errors/index.tsx', rel: '/admin/errors', method: 'GET' },
  { file: 'web/src/pages/admin/FeedbackAnalysis/index.tsx', rel: '/admin/feedback/analysis', method: 'GET' },
  { file: 'web/src/pages/admin/IntelligenceScore/index.tsx', rel: '/admin/intelligence-score?days=30', method: 'GET' },
  { file: 'web/src/pages/admin/InfectionAlerts/index.tsx', rel: '/admin/infection/alerts', method: 'GET' },
  { file: 'web/src/pages/admin/AutoLearn/index.tsx', rel: '/admin/auto-learn/report?days=7', method: 'GET' },
  { file: 'web/src/pages/admin/EmergencyDeep/index.tsx', rel: '/admin/emergency/deep', method: 'GET' },
  { file: 'web/src/pages/admin/Errors/Monitor/index.tsx', rel: '/admin/errors/stats?minutes=60', method: 'GET' },
  { file: 'web/src/pages/admin/AutoLearnDeep/index.tsx', rel: '/admin/auto-learn/deep?days=7', method: 'GET' },
  { file: 'web/src/pages/admin/AuthFix/index.tsx', rel: '/admin/security/auth-verify', method: 'GET' },
  { file: 'web/src/pages/admin/PerfDeep/index.tsx', rel: '/admin/performance/deep-audit', method: 'GET' },
  { file: 'web/src/pages/admin/PerfOptimize/index.tsx', rel: '/admin/performance/deep-optimize', method: 'GET' },
  { file: 'web/src/pages/admin/PerfOptV2/index.tsx', rel: '/admin/performance/v2', method: 'GET' },
  { file: 'web/src/pages/admin/QualityDeep/index.tsx', rel: '/admin/quality/deep?dept=IN', method: 'GET' },
  { file: 'web/src/pages/admin/QualityMonitor/index.tsx', rel: '/admin/quality/monitor', method: 'GET' },
  { file: 'web/src/pages/admin/Roadmap/index.tsx', rel: '/admin/roadmap', method: 'GET' },
  { file: 'web/src/pages/admin/CodeQuality/index.tsx', rel: '/admin/quality/code', method: 'GET' },
  { file: 'web/src/pages/admin/CodeQualityDeep/index.tsx', rel: '/admin/code/deep-quality', method: 'GET' },
  { file: 'web/src/pages/admin/code/Quality/index.tsx', rel: '/admin/code/quality', method: 'GET' },
  { file: 'web/src/pages/admin/QualityGate/index.tsx', rel: '/admin/quality-gate', method: 'GET' },
  { file: 'web/src/pages/admin/QualityGateV2/index.tsx', rel: '/admin/quality-gate/v2', method: 'GET' },
  { file: 'web/src/pages/admin/DataQuality/index.tsx', rel: '/admin/data-quality/report?table=patients&period=today', method: 'GET' },
];

/** PHI 反证端点（需 patient_profile:read；admin(*) 200，nurse 403）。 */
const PHI_ENDPOINT = '/api/v1/patient-profile/provenance-summary?patientRef=P100001';

/** 把响应归一成记录（信封 code 解析在 Node 侧做；非信封 code 保持 null）。 */
async function probe(path, token) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  const res = await fetch(`${BFF_BASE}${path}`, { method: 'GET', headers });
  const text = await res.text();
  let code = null;
  try {
    const json = JSON.parse(text);
    if (typeof json.code === 'number') code = json.code;
  } catch {
    /* 非信封（纯文本/Blob）：code 保持 null */
  }
  return { status: res.status, code, bodyHead: (text ?? '').slice(0, 160) };
}

async function login(role) {
  const res = await fetch(`${BFF_BASE}/api/v1/auth/demo-login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ role }),
  });
  const json = await res.json();
  return json.data?.tokens?.accessToken ?? null;
}

async function main() {
  const adminToken = await login('admin');
  const nurseToken = await login('nurse');
  if (!adminToken) throw new Error('demo-login(admin) 未返回 accessToken');
  if (!nurseToken) throw new Error('demo-login(nurse) 未返回 accessToken');

  const results = [];
  for (const ep of ENDPOINTS) {
    const noToken = await probe(`/api/v1${ep.rel}`, null);
    const adminBearer = await probe(`/api/v1${ep.rel}`, adminToken);
    const nurse = await probe(`/api/v1${ep.rel}`, nurseToken);
    results.push({
      file: ep.file,
      rel: ep.rel,
      method: ep.method,
      adminBearer,
      noToken,
      nurse,
      ok: adminBearer.status === 200 && adminBearer.code === 0 && noToken.status === 401,
    });
  }

  const phiAdmin = await probe(PHI_ENDPOINT, adminToken);
  const phiNurse = await probe(PHI_ENDPOINT, nurseToken);

  const summary = {
    total: results.length,
    adminBearer200Code0: results.filter((r) => r.adminBearer.status === 200 && r.adminBearer.code === 0).length,
    noToken401: results.filter((r) => r.noToken.status === 401).length,
    nurseDenied: results.filter((r) => r.nurse.status === 403 || r.nurse.status === 401).length,
    phiAdminOk: phiAdmin.status === 200 && phiAdmin.code === 0,
    phiNurse403: phiNurse.status === 403,
  };

  const evidence = {
    schema: 'admin-api-migration-batch2-probe@1',
    generatedAt: new Date().toISOString(),
    host: PROBE_HOST,
    dataSource: 'demo-memory',
    realDataSourceConnected: false,
    bff: {
      baseUrl: BFF_BASE,
      demoMode: true,
      auditStore: 'memory',
      databaseConnected: false,
      note: 'DEMO_MODE=1 / AUDIT_STORE=memory / 无 DATABASE_URL；零院内库、零真实出网。',
    },
    endpoints: results,
    counterexamples: {
      noToken: '受保护端点无 Authorization → 401/40100（见各端点 noToken 列）',
      nurseRole: 'nurse 访问 admin 管理端点 → 403/40300 或 401/40100（见各端点 nurse 列）；权限码对护士开放的端点除外',
      phi: {
        endpoint: PHI_ENDPOINT,
        admin: phiAdmin,
        nurse: phiNurse,
        note: 'PHI 需 patient_profile:read；admin(*) 200/code0，nurse 403/40300',
      },
    },
    summary,
    ok: summary.adminBearer200Code0 === summary.total && summary.noToken401 === summary.total,
  };

  const outPath = resolve(REPO_ROOT, REPORT_REL);
  writeFileSync(outPath, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  console.log(`[migration-probe] 端点 ${summary.total}｜admin 200/0=${summary.adminBearer200Code0}｜无令牌 401=${summary.noToken401}｜nurse 拒绝=${summary.nurseDenied}`);
  console.log(`[migration-probe] 证据已落盘：${outPath}`);
}

main().catch((err) => {
  console.error('[migration-probe] 失败：', err);
  process.exit(1);
});
