/**
 * CI 结构棘轮：单一真相（S20-C3）
 *
 * 为什么抽出来：
 *  - r38/S19 的「authz 旁路扫描 step」与 S17 的「测试库预检 step」原本各写一套断言；
 *  - S20-C3 要求所有**前置门禁 step**（prepended gate）共用同一份结构规则：
 *    唯一性、位置、禁止跳过（`continue-on-error` / `if:` / `|| true`）、依赖链；
 *  - 因此这里定义 GATE_STEPS + checkCiGateSteps，单测与 CLI 都只消费这一份。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { parse } from 'yaml';

export const CI_YML = '.github/workflows/ci.yml';

interface CiStep {
  name?: string;
  run?: string;
  uses?: string;
  if?: string;
  'continue-on-error'?: boolean | string;
  env?: Record<string, string>;
}

interface CiJob {
  needs?: string | string[];
  steps?: CiStep[];
}

interface CiDoc {
  jobs?: Record<string, CiJob>;
}

/** 一条前置门禁 step 的结构契约 */
export interface GateStepRule {
  /** 作业名（ci.yml 顶层 jobs 的 key） */
  job: string;
  /** step 名（必须包含该子串） */
  name: string;
  /** `run:` 的精确命令（整行 trim 后相等；用于唯一性与位置判定） */
  run: string;
  /** 必须排在这些 run 之前（否则拦不住） */
  mustPrecede: string[];
  /**
   * 「环境不可用」的退出码：编排器见到即记 blocked:env（**不计通过**，整体不得 PASS）。
   * 只给真正依赖外部环境（如院内库可达性）的门禁用，不许拿它当绕过红判据的通道。
   */
  blockedExitCodes?: readonly number[];
}

/** 所有前置门禁 step（新增前置 step 必须登记到这里，单测断言 GATE_STEPS.length） */
export const GATE_STEPS: readonly GateStepRule[] = [
  {
    job: 'unit-test',
    name: '权限旁路扫描（authz 单一出口棘轮）',
    run: 'bun run scripts/ci/authz-bypass-scan.ts',
    mustPrecede: ['bun run test:unit'],
  },
  {
    job: 'unit-test',
    name: '画像契约文档同源门禁（生成器 --check，漂移即失败）',
    run: 'bun run scripts/ci/gen-health-profile-contract-doc.ts --check',
    mustPrecede: ['bun run test:unit'],
  },
  {
    job: 'integration-test',
    name: '测试库预检（对象存在性 + 迁移文件一致性，只读）',
    run: 'bun run scripts/ci/check-test-db.ts',
    mustPrecede: ['bun run test:integration'],
  },
  {
    job: 'python-test',
    name: '权限旁路扫描（Python 侧，与 TS 同源策略）',
    run: 'bun run scripts/ci/authz-bypass-scan.ts --only=python',
    mustPrecede: ['cd services-python && pytest tests/ -v'],
  },
  {
    // S35-C3（第 5 条）：切换演练是「切换数据源前必过证据」，必须是真实 step —— 任一项 FAIL 即 exit=1，
    // 且必须排在单测之前（演练坏掉不该等单测跑完 6 分钟才知道）。
    job: 'unit-test',
    name: '数据源切换演练（loopback mock，6 项 PASS 表，任一项 FAIL 即失败）',
    run: 'bun run scripts/ci/healthProfileSwitchDrill.ts',
    mustPrecede: ['bun run test:unit'],
  },
  {
    // S38-C3（第 6 条）：画像访问事件条数比对用「进程内固定夹具」进 CI —— 不读文件、不连库，
    // 只用真实比对核心跑口径回归表；期望值改错即 exit=1。真实 PG 模式（--real）留给手动执行。
    job: 'unit-test',
    name: '画像事件条数比对固定夹具（进程内，不连库）',
    run: 'bun run scripts/ci/profileAccessLogCountCheck.ts --fixture',
    mustPrecede: ['bun run test:unit'],
  },
  {
    // S41-C1（第 7 条）：契约向后兼容门禁 —— 基线 vs 当前代码的结构化快照比对（只许加、不许破）。
    // 与契约文档同源门禁并列：文档管「渲染是否漂移」，本条管「已发布键/类型/枚举/语义是否被破坏」。
    job: 'unit-test',
    name: '画像契约向后兼容门禁（基线只许加不许破，违者列出路径与新旧值）',
    run: 'bun run scripts/ci/healthProfileContractCompat.ts --check',
    mustPrecede: ['bun run test:unit'],
  },
  {
    // S41-C3（第 8 条）：关键不变量轻量 smoke —— CI=1 只跑断言不跑计时（并发/熔断/证据桶/回环），
    // 任一项 FAIL 即 exit=1；它守的是「口径不变量」，与切换演练（守「切换前 6 项证据」）互补。
    // S42-C2 起扩到 13 项（追加 5 项 lookbackDays 窗口边界不变量）；
    // S46-C2 起扩到 14 项（追加「合成 FHIR 源全链路」：分页 → 快照对拍 → 零出网/无 PHI），仍 CI=1 不计时。
    job: 'unit-test',
    name: '画像关键不变量轻量 smoke（14 项断言表，含窗口边界与合成源全链路，任一项 FAIL 即失败）',
    run: 'bun run scripts/ci/healthProfileInvariantSmoke.ts',
    mustPrecede: ['bun run test:unit'],
  },
  {
    // S42-C1（第 9 条）：产物（契约文档 / 兼容基线）必须随生成器同批提交 —— 只看提交图，
    // 补第 7 条（当前工作树兼容性）与文档 --check（当前渲染漂移）都管不到的「历史脱钩入库」。
    job: 'unit-test',
    name: '画像契约产物随生成器同批（提交图机检，缺生成器即失败）',
    run: 'bun run scripts/ci/healthProfileContractBaselineSync.ts',
    mustPrecede: ['bun run test:unit'],
  },
  {
    // S42-C3（第 10 条）：画像敏感字面扫描 —— 六类禁止字面（diagnostic 原文 / details.text /
    // Authorization / `Bearer ` / patientRef 明文拼进 message / token 直出），白名单只认三类
    // （type / outbound-header / test）且必须带 reason（≥8 字、禁占位词），条数按类别双向棘轮。
    // 补第 9 条（提交图）与兼容门禁（结构）都管不到的「凭据/诊断原文随响应或日志外泄」。
    job: 'unit-test',
    name: '画像敏感字面扫描（六类禁止字面 + 分类白名单棘轮，违规即失败）',
    run: 'bun run scripts/ci/healthProfilePiiScan.ts --check',
    mustPrecede: ['bun run test:unit'],
  },
  {
    // S43-C1（第 11 条）：切换闸**决策层** —— 把 runbook「切换数据源前必须过的 6 项」算成可断言的计划对象
    // （逐项 reason 码、缺证据/证据过期/上限越界/非回环/未分类/回滚未证明一律 fail-closed）。
    // 与第 5 条（演练=执行层证据）互补：那条证明「跑得通」，这条证明「该不该切」算得清。
    job: 'unit-test',
    name: '画像切换闸决策层（6 项计划 + 11 场景表，缺证据即失败）',
    run: 'bun run scripts/ci/healthProfileSwitchPlanCheck.ts --check',
    mustPrecede: ['bun run test:unit'],
  },
  {
    // S44-C1（第 12 条）：切换闸**执行层** —— 决策层回答「该不该切」，本条证明「切得安全」：
    // 15 个执行场景表（allow/block/noop × dry-run/apply/rollback × 相位/端点/目标/状态损坏），
    // 并守住「计划未 PASS 即零装配动作」的 fail-closed 不变式（block × 三模式一律不得出现
    // assemble / verify-read / rollback-memory），外加 networkUsed=false 与纯函数性。
    job: 'unit-test',
    name: '画像切换闸执行器（15 场景表 + fail-closed 零装配不变式）',
    run: 'bun run scripts/ci/healthProfileSwitchDispatchCheck.ts --check',
    mustPrecede: ['bun run test:unit'],
  },
  {
    // S45-C1（第 13 条）：PHI 权限面单一来源审计 —— S44-C3 收窄后，「哪个端点忘了挂码」成为主攻击面，
    // 单元测试只对已挂码的端点有效。本条把「PHI 码 → 端点」做成可机器断言的数据面：每个 PHI 端点
    // 恰好 1 处同码门禁 + 0 处旁路码、零内联角色判定、映射表 ↔ 源码双向对齐、码字面仅两处声明、
    // 角色映射不含 PHI 码、判定语义（admin 无码必拒 / 非 PHI 直通不变）全绿，任一不符即 exit=1。
    job: 'unit-test',
    name: 'PHI 权限面单一来源审计（端点门禁唯一 + 表↔源码对齐 + 角色映射零 PHI 码）',
    run: 'bun run scripts/ci/healthProfilePhiAuthzAudit.ts --check',
    mustPrecede: ['bun run test:unit'],
  },
  {
    // S49-C1（第 14 条，r68）：环境隔离前置断言 —— r67 已取证「单测连到院内主库并写入 809 行」。
    // 本条在跑任何单测之前判定「生效 DATABASE_URL 不得指向院内主库」（黑名单 jlmedaios / 非回环 /
    // 未知库 / PG 回退键残留一律 fail，不是 warn、不是 blocked），并自证三处接线在位：
    // 编排器清洗（`sanitizeChildEnv`）、池侧 fail-closed（`src/db/pool.ts`）、
    // 单测执行器自清洗（`scripts/ci/run-unit-tests.mjs`）。
    job: 'unit-test',
    name: '环境隔离前置断言（生效 DATABASE_URL 不得指向院内主库，命中即整条流水线失败）',
    run: 'bun run scripts/ci/envIsolationGuard.ts',
    mustPrecede: ['bun run test:unit'],
  },
  {
    // S53-C3（第 15 条，r72）：PG 客户端身份前置断言 —— r71/S52-C1 取证：libpq 客户端缺 `-U`
    // （或连接串无 userinfo）时回落本机 OS 用户名，探针照样"连上"并写进院内主库。
    // 本条把「缺身份 = 下一次事故模板」从单测自觉升级成门禁：扫 `.github/workflows` / `deploy` /
    // `scripts` / `docs` / `tests` 五处，任一 psql / pg_isready 类命令缺 `-U` 即失败；
    // 自带防伪绿（扫面根缺失、扫面文件数 < 2500 即红），并带反证（植一条缺 `-U` 的命令必红）。
    // 基线变动（显式声明）：GATE_STEPS 14 → 15，GATE_PIPELINE_STEPS 31 → 32。
    job: 'unit-test',
    name: 'PG 客户端身份前置断言（命令缺 -U 或连接串无 userinfo 即失败）',
    run: 'bun run scripts/ci/pgClientTarget.ts --gate',
    mustPrecede: ['bun run test:unit'],
  },
  {
    // r75 / S56-C2（第 16 条）：审计链完整性门禁 —— r73 修好「seq/hash 同源」、r74 证明「同进程写完可重算」、
    // r75 证明「跨进程冷启仍接链头」之后，必须有一道机器闸拦住「代码被改回去 / 基线被改小 / 哈希口径被悄悄改」。
    // 三层离线判据：①基线守卫（sha256 登记 + 行数/seq 下限 + 链头与存量债数字锁定）；
    // ②sealHash 口径棘轮（两个固定 fixture 的 hash 必须与登记一致）；③judgeContinuity 三形态 +
    // auditEventStore 的 prev_hash 来源静态扫描（必须取自库内链头、不得出现内存队尾）。
    // 运行态段（AUDIT_CHAIN_GATE_DB=1，仅本机编排开启）不可达 → exit 3 → 编排器记 blocked:env，
    // **不计通过**、整体不得 PASS；CI 里该 step 不设此变量，只跑离线判据（不替运行态背书）。
    // 基线变动（显式声明）：GATE_STEPS 15 → 16，GATE_PIPELINE_STEPS 32 → 33。
    job: 'unit-test',
    name: '审计链完整性门禁（基线守卫 + 哈希口径棘轮 + 跨进程连续性判据，库不可用记 blocked:env）',
    run: 'bun run scripts/ci/auditChainIntegrityGate.ts --gate',
    mustPrecede: ['bun run test:unit'],
    blockedExitCodes: [3],
  },
  {
    // r81 / S62 第 6 批（第 17 条）：历史 `/api/v1` 前缀字面量门禁 —— 上一批把 web/src 的 1162 处历史写法
    // 一次性收敛到 `web/src/api/apiPath.ts` 单一实现，但只做到「脚本复扫为 0」；人手不复跑就等于没有守门。
    // 本条把它变成每轮 gate:all 自动执行的一步：
    //  ① 自检（防恒真判据）：内存夹具证明判据「会红」且「不越界」（fetch 直连不动、非请求层同名函数不误伤）；
    //  ② 扫面下限：扫到的源文件数低于 4000 即红（根目录写错 / 过滤规则坏了不许冒充「零违规」）；
    //  ③ 候选即红：`web/src` 里任何「走请求层 + 历史前缀」的字面量都让本步 exit=1。
    // 只判定、不改写（--gate 与 --apply 互斥，门禁里绝不改源码）。
    // 基线变动（显式声明）：GATE_STEPS 16 → 17，GATE_PIPELINE_STEPS 34 → 35（计划 35、入表 34 由 pipelineStepCounts() 派生）。
    job: 'unit-test',
    name: '历史 API 前缀字面量门禁（web/src 零直连 /api/v1，自检 + 扫面下限 + 候选即失败）',
    run: 'bun run scripts/ci/legacyApiPrefixCodemod.ts --gate',
    mustPrecede: ['bun run test:unit'],
  },
  {
    // r82（第 18 条）：前后端契约漂移机检 —— 声明层双向比对（前端类型成员 ↔ 契约键集合：前端独有键、
    // 契约未引用键）+ 源码扫描（web/src 画像对象字段读取绕过类型即红）+ 豁免棘轮（条数与内容只许减不许增）。
    // 目的：拦住「后端改了字段、前端类型静默变空值」这类两侧静默脱节。只读契约文档与冻结基线，绝不改写；
    // 失败即中止本作业（不得 continue-on-error / if 跳过 / || true）。规则单源在本文件 GATE_STEPS 第 18 条。
    // 基线变动（显式声明）：GATE_STEPS 17 → 18，GATE_PIPELINE_STEPS 35 → 36（计划 36、入表 35 由 pipelineStepCounts() 派生）。
    job: 'unit-test',
    name: '前后端契约漂移机检（前端类型 ↔ 契约键双向比对 + 源码读取漂移拦截 + 豁免棘轮）',
    run: 'bun run scripts/ci/profileContractDriftCheck.ts --check',
    mustPrecede: ['bun run test:unit'],
  },
];

/** 依赖链：作业内必须出现的步骤（按 uses / run 前缀匹配） */
export const GATE_PREREQUISITES = {
  usesPrefixes: ['actions/checkout@', 'oven-sh/setup-bun@'],
  runPrefixes: ['bun install'],
} as const;

/**
 * 门禁**流水线**步骤（S47-C1）：把「现有全部 CI 前置门禁」（r72 起 15 条）+ 类型检查 / lint / 单测 / 前端定向 /
 * Python / Java / 性能 / golden / 契约冻结 / 简报一致性串成一条可重放流水线。
 *
 * 为什么仍然放在本文件：`GATE_STEPS` 是全部前置门禁的唯一真相（r72 起 15 条），这里**用 map 从它派生**而不是重抄一遍命令 ——
 * 一旦某条门禁的 run 变了，流水线自动跟着变，不存在「第二份步骤清单」。
 * 同文件里再登记「非门禁环节」，计划生成器（`scripts/ci/gatePlan.ts`）只消费这份导出。
 */
export interface PipelineStepRule {
  /** 稳定 id（摘要与简报按 id 对齐，改 id 等于改口径） */
  id: string;
  /** gate：CI 前置门禁（来自 GATE_STEPS）；toolchain：其余必跑环节；blocked：环境阻塞项 */
  kind: 'gate' | 'toolchain' | 'blocked';
  /** 展示名 */
  name: string;
  /** 精确命令（gate 派生自 GATE_STEPS.run，不含运行时参数） */
  run: string;
  /** 执行目录（相对仓库根；缺省即仓库根） */
  cwd?: string;
  /** 运行时需注入的 argv 模板（`{range}` 由计划生成器填真实区间） */
  argTemplate?: string;
  /** 运行期环境变量（只允许非敏感项：库地址/堆上限/JAVA_HOME 这类） */
  env?: Readonly<Record<string, string>>;
  /** 必须已完成的步骤 id */
  dependsOn: readonly string[];
  /** 环境阻塞原因：不为空即 `blocked:env`，计划显式标注、不静默跳过 */
  envBlockedReason?: string;
  /** 是否参与「简报摘要表」渲染（report-sync 自身不入表，避免自指） */
  inReport?: boolean;
  /** 「环境不可用」退出码：编排器见到即记 blocked:env（不计通过），不进 pass 计数 */
  blockedExitCodes?: readonly number[];
}

/** 需要运行时参数注入的门禁：仅第 9 条（契约产物同批机检必须吃真实提交区间） */
const GATE_ARG_TEMPLATES: Readonly<Record<string, string>> = {
  'gate-9': '--range={range}',
};

/** 第 3 条（测试库预检）需要只读库地址；值来自 runbook 的本地 loopback 口径，非凭据 */
const GATE_STEP_ENVS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'gate-3': { TEST_DATABASE_URL: 'postgres://postgres@127.0.0.1:5433/jl_s10_it' },
  // gate-16 的「运行态段」：只在本机编排里开（本机有院内库只读 DSN）；
  // CI 的 ci.yml 该 step 不设此变量 → 只跑离线判据，不替运行态背书。
  'gate-16': { AUDIT_CHAIN_GATE_DB: '1' },
};

const NODE_HEAP_ENV = { NODE_OPTIONS: '--max-old-space-size=4096' } as const;
const MVN = 'C:\\Users\\lenovo\\Tools\\apache-maven-3.9.9\\bin\\mvn.cmd';
const JAVA_HOME_17 = 'C:\\Program Files\\Microsoft\\jdk-17.0.19.10-hotspot';

/**
 * 流水线步骤注册表（**步数的唯一来源**）。
 *
 * r76 / S57-C1（「33 / 32 / 33」三个数字各说各话的事故）之后，口径固定为：
 *  - 本数组长度 = **计划步数**（含自指步 `report-sync`，它自己要读摘要、所以不进摘要的 steps）；
 *  - 摘要 `totals.steps` = **入表步数** = 计划 − 自指（`report-sync` 的 `inReport:false`）；
 *  - 门禁条数 = `GATE_STEPS.length`（本数组里 `kind==='gate'` 的那批由它 map 派生，不是第二份清单）。
 * 恒等式「计划 = 入表 + 自指」由 `gateSummary.validateGateSummary` 在源头校验，
 * 简报里的口径行由 `renderGateSummaryBlock` 渲染；**任何文档 / 简报正文 / 回报都不许手写这些数字**。
 * 说明里的 `31 → 32`、`32 → 33` 是当轮「基线变动显式声明」的历史记录，不是当前口径。
 */
export const GATE_PIPELINE_STEPS: readonly PipelineStepRule[] = [
  {
    id: 'typecheck-root',
    kind: 'toolchain',
    name: '根 tsc --noEmit',
    run: 'node node_modules/typescript/bin/tsc --noEmit',
    env: NODE_HEAP_ENV,
    dependsOn: [],
    inReport: true,
  },
  {
    id: 'typecheck-web',
    kind: 'toolchain',
    name: 'web tsc --noEmit',
    run: 'node ../node_modules/typescript/bin/tsc --noEmit',
    cwd: 'web',
    dependsOn: ['typecheck-root'],
    inReport: true,
  },
  // 全部 CI 前置门禁（r75 起 16 条；r81/S62 第 6 批追加第 17 条历史前缀门禁）：
  // 顺序与 GATE_STEPS 完全一致（编号即简报里的第 N 条）
  ...GATE_STEPS.map((rule, index) => ({
    id: `gate-${index + 1}`,
    kind: 'gate' as const,
    name: rule.name,
    run: rule.run,
    argTemplate: GATE_ARG_TEMPLATES[`gate-${index + 1}`],
    env: GATE_STEP_ENVS[`gate-${index + 1}`],
    blockedExitCodes: rule.blockedExitCodes,
    dependsOn: ['typecheck-root'] as const,
    inReport: true,
  })),
  {
    // r81 / S62-C3：画像 fuzz 证据门禁 —— 只校验已入库的 r81 证据文件（schema / 计数自洽 / 十维铺满 /
    // 零出网零库连 / HEAD 归属），不重跑 fuzz、不 spawn BFF、零出网。证据 HEAD 落后当前 HEAD 仅警告。
    // 本条不是 CI yml 前置门禁（不进 GATE_STEPS、不在 ci.yml 登记），故 kind 取 toolchain：
    // 门禁条数仍由 GATE_STEPS.length 单一来源派生，不存在第二份 gate 清单。
    id: 'profile-fuzz-evidence',
    kind: 'toolchain',
    name: '画像 Fuzz 证据门禁（r81 证据自洽 + 零出网零库连 + HEAD 归属，篡改即判红）',
    run: 'bun run scripts/ci/profileFuzzEvidenceGate.ts',
    dependsOn: ['typecheck-root'],
    inReport: true,
  },
  {
    id: 'lint-baseline',
    kind: 'toolchain',
    name: 'lint 基线（1291 error / 511 文件，只许持平或下降）',
    run: 'node scripts/ci/eslint-gate.mjs',
    dependsOn: ['gate-13'],
    inReport: true,
  },
  {
    id: 'unit-full',
    kind: 'toolchain',
    name: '根全量单测（run-unit-tests.mjs）',
    run: 'node scripts/ci/run-unit-tests.mjs',
    dependsOn: ['lint-baseline'],
    inReport: true,
  },
  {
    id: 'web-vitest-profile',
    kind: 'toolchain',
    name: '前端画像域定向测试（页面级 + 组件级）',
    run: 'bun x vitest run src/pages/patient-profile src/components/healthProfile',
    cwd: 'web',
    dependsOn: ['unit-full'],
    inReport: true,
  },
  {
    id: 'pytest',
    kind: 'toolchain',
    name: 'Python 单测（services-python；解释器不可用记 blocked:env，不算测试失败）',
    // r76 / S57-C2：先用预检把「环境坏了」与「测试红了」分开 —— 预检失败走 exit 3（blockedExitCodes 声明），
    // 测试失败原样透传退出码（真红就是 red）。CI 侧仍是 setup-python + 直接 pytest，不走本包装。
    run: 'bun run scripts/ci/pyPytestStep.ts',
    blockedExitCodes: [3],
    dependsOn: ['unit-full'],
    inReport: true,
  },
  {
    id: 'mvn-compile',
    kind: 'toolchain',
    name: 'Java 编译（services-java，15 模块，JDK17）',
    run: `"${MVN}" -B compile -DskipTests`,
    cwd: 'services-java',
    env: { JAVA_HOME: JAVA_HOME_17 },
    dependsOn: ['unit-full'],
    inReport: true,
  },
  {
    id: 'monolith-compile',
    kind: 'toolchain',
    name: 'monolith clean compile（JDK17）',
    run: `"${MVN}" -B clean compile -DskipTests -Dmaven.compiler.release=17`,
    cwd: 'services-java/jlmedaios-monolith',
    env: { JAVA_HOME: JAVA_HOME_17 },
    dependsOn: ['mvn-compile'],
    inReport: true,
  },
  {
    id: 'monolith-test-compile',
    kind: 'toolchain',
    name: 'monolith test-compile（JDK17）',
    run: `"${MVN}" -B test-compile -DskipTests -Dmaven.compiler.release=17`,
    cwd: 'services-java/jlmedaios-monolith',
    env: { JAVA_HOME: JAVA_HOME_17 },
    dependsOn: ['monolith-compile'],
    inReport: true,
  },
  {
    id: 'contract-freeze',
    kind: 'toolchain',
    name: '契约冻结（366 行 + 前 177 行指纹 + 基线文件未改）',
    run: 'bun run scripts/ci/healthProfileContractFreezeCheck.ts --check',
    dependsOn: ['gate-2'],
    inReport: true,
  },
  {
    id: 'bench-build',
    kind: 'toolchain',
    name: '构建性能断言（3× 基线）',
    run: 'bun run scripts/perf/healthProfileBuildBench.ts --assert',
    dependsOn: ['unit-full'],
    inReport: true,
  },
  {
    id: 'bench-concurrency',
    kind: 'toolchain',
    name: '并发性能断言（8 配置，3× 基线）',
    run: 'bun run scripts/perf/healthProfileConcurrencyBench.ts --assert',
    dependsOn: ['bench-build'],
    inReport: true,
  },
  {
    id: 'golden',
    kind: 'toolchain',
    name: 'golden 评测门禁（P0 阻断）',
    run:
      'bun run eval:golden --dataset evals/golden/clinic-gate-v1.dataset.jsonl --observations evals/golden/clinic-gate-v1.observations.jsonl --baseline evals/golden/clinic-gate-v1.baseline.json',
    dependsOn: ['unit-full'],
    inReport: true,
  },
  // 环境阻塞项：计划里显式标 blocked:env（不许静默跳过、不许写成通过）
  {
    id: 'java-monolith-it',
    kind: 'blocked',
    name: 'java-monolith-it（集成批次）',
    run: `"${MVN}" -B verify -DskipTests=false`,
    cwd: 'services-java',
    env: { JAVA_HOME: JAVA_HOME_17 },
    dependsOn: ['mvn-compile'],
    envBlockedReason: '本机无 JDK21（monolith 集成批次要求 JDK21 运行时），本轮不跑，不得写成通过',
    inReport: true,
  },
  {
    id: 'monolith-mvn-test',
    kind: 'blocked',
    name: 'monolith mvn -B test',
    run: `"${MVN}" -B test`,
    cwd: 'services-java/jlmedaios-monolith',
    env: { JAVA_HOME: JAVA_HOME_17 },
    dependsOn: ['monolith-test-compile'],
    envBlockedReason: '同上：无 JDK21',
    inReport: true,
  },
  {
    // 2026-12-25 纠偏：本步此前登记为 blocked:env，理由是「SAC 拦 plpgsql.dll」。
    // 该理由**不成立** —— 实测 postgres.exe 8,687,616 字节（16.15）、pg_ctl.exe 124,928 字节、
    // 实例在 127.0.0.1/::1:5433 正常监听、gate-3 预检通过、本步 6 pass / 0 fail 实跑通过。
    // 上一轮的「二进制被替换为 1 字节 / 数据目录不存在」是探针查错路径导致的误判，
    // 误判被写进计划后长期掩盖了一条真能跑的门禁，故这里改为**必跑步骤**：
    // 跑红即红（不登记 blockedExitCodes），不再留「环境不可用」的旁路。
    // 实例由用户手工拉起（非 Windows 服务，符合「禁止注册 PG 服务」约束），
    // 因此本步在实例未起时会真红而不是静默跳过 —— 这是有意的。
    id: 'pg-integration',
    kind: 'toolchain',
    name: 'PG 集成批次（anchor-b，真实测试库）',
    run:
      'bun run scripts/ci/run-integration-tests.ts --batch=anchor-b --timeout 20000',
    env: { TEST_DATABASE_URL: 'postgres://postgres@127.0.0.1:5433/jl_s10_it', PGSSLMODE: 'disable' },
    dependsOn: ['gate-3'],
    inReport: true,
  },
  {
    // S49-C1（r68）：`dependsOn` 由「golden」改为空 —— 单步验收（`--only=env-isolation-guard,report-sync`）
    // 需要计划能通过校验，而「report-sync 必须最后一步」由 `validateGatePlan` 的
    // PLAN_REPORT_NOT_LAST 结构性保证（比 dependsOn 更硬：它管的是位置，不是声明）。
    id: 'report-sync',
    kind: 'toolchain',
    name: '简报↔门禁摘要一致性（摘要渲染 + 禁止手抄数字）',
    run: 'bun run scripts/ci/gateSummaryReportCheck.ts --check --latest',
    dependsOn: [],
    inReport: false,
  },
];

/** 门禁 id 前缀（`gate-N`）：用于顺序校验与简报编号对齐 */
export const GATE_ID_PATTERN = /^gate-(\d+)$/;

/**
 * 步数口径派生（唯一算法，测试 / 摘要 / 简报都只许从这里取数，不许手抄魔数）：
 *  - planned      = 注册表条数（含自指步 `report-sync`）；
 *  - inReport     = 入表条数（剔除 `inReport:false` 的自指步）；
 *  - gates        = `kind==='gate'` 条数（必须与 `GATE_STEPS.length` 相等，由 gateStepCounts 棘轮校验）；
 *  - blocked      = `kind==='blocked'` 条数；
 *  - selfReferential = planned − inReport（当前即 `report-sync` 一条）。
 */
export function pipelineStepCounts(): {
  planned: number;
  inReport: number;
  gates: number;
  blocked: number;
  selfReferential: number;
} {
  const planned = GATE_PIPELINE_STEPS.length;
  const inReport = GATE_PIPELINE_STEPS.filter((step) => step.inReport !== false).length;
  const gates = GATE_PIPELINE_STEPS.filter((step) => step.kind === 'gate').length;
  const blocked = GATE_PIPELINE_STEPS.filter((step) => step.kind === 'blocked').length;
  return { planned, inReport, gates, blocked, selfReferential: planned - inReport };
}

export interface CiGateCheckResult {
  ok: boolean;
  problems: string[];
  /** 每个规则在作业内的步骤下标（便于断言「位置」） */
  positions: { rule: GateStepRule; index: number; precedeIndexes: number[] }[];
}

function indexOfRun(steps: CiStep[], run: string): number {
  return steps.findIndex((step) => typeof step.run === 'string' && step.run.trim() === run);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 统计 `run:` 行与给定命令**完全相等**的次数（S21-C3）。
 *
 * 不能用子串计数：`bun run scripts/ci/authz-bypass-scan.ts` 是
 * `bun run scripts/ci/authz-bypass-scan.ts --only=python` 的前缀，
 * 子串计数会把带参数的 step 误算成同一条命令的第 2 次出现。
 */
function countRunOccurrences(text: string, run: string): number {
  const pattern = new RegExp(`^\\s*run:\\s*${escapeRegExp(run)}\\s*$`, 'gm');
  return (text.match(pattern) ?? []).length;
}

/**
 * 检查 ci.yml 的结构约束（只读，不写盘）。
 * 规则：
 *  1) 每个前置门禁 step 必须存在且**唯一**（raw 文本里 run 命令恰好出现 1 次）；
 *  2) step 名必须包含登记的名称；
 *  3) step 必须在 mustPrecede 之前；
 *  4) step 不得带 `if:` / `continue-on-error` / `|| true`（失败必须中止）；
 *  5) 同一作业内 checkout / setup-bun / bun install 必须排在该 step 之前（依赖链）；
 *  6) 作业必须以 typecheck 作为前置。
 */
export function checkCiGateSteps(repoRoot: string): CiGateCheckResult {
  return checkCiGateText(readFileSync(join(repoRoot, CI_YML), 'utf8'));
}

/** 同 checkCiGateSteps，但直接接收 YAML 文本（便于反证用例） */
export function checkCiGateText(text: string): CiGateCheckResult {
  const doc = parse(text) as CiDoc;
  const problems: string[] = [];
  const positions: CiGateCheckResult['positions'] = [];

  for (const rule of GATE_STEPS) {
    const rawCount = countRunOccurrences(text, rule.run);
    if (rawCount !== 1) problems.push(`${rule.job}/${rule.name}: run 命令出现 ${rawCount} 次，必须恰好 1 次`);

    const job = doc.jobs?.[rule.job];
    if (!job) {
      problems.push(`缺少作业 ${rule.job}`);
      continue;
    }
    const steps = job.steps ?? [];
    const index = indexOfRun(steps, rule.run);
    if (index < 0) {
      problems.push(`${rule.job}: 未找到 step「${rule.name}」(${rule.run})`);
      continue;
    }

    const step = steps[index];
    if (!(step.name ?? '').includes(rule.name)) {
      problems.push(`${rule.job}: step 名「${step.name ?? ''}」不含「${rule.name}」`);
    }
    if (step['continue-on-error'] !== undefined) problems.push(`${rule.job}/${rule.name}: 不得使用 continue-on-error`);
    if (step.if !== undefined) problems.push(`${rule.job}/${rule.name}: 不得使用 if: 跳过`);
    if (/\|\|\s*(true|echo)/.test(step.run ?? '')) problems.push(`${rule.job}/${rule.name}: 不得用 || true 吞掉失败`);

    const precedeIndexes = rule.mustPrecede.map((target) => indexOfRun(steps, target));
    for (let i = 0; i < precedeIndexes.length; i += 1) {
      const target = rule.mustPrecede[i];
      const targetIndex = precedeIndexes[i];
      if (targetIndex < 0) problems.push(`${rule.job}: 未找到必须排在其后的步骤 ${target}`);
      else if (!(index < targetIndex)) problems.push(`${rule.job}/${rule.name}: 位置必须在 ${target} 之前`);
    }

    const missingPrereq: string[] = [];
    for (const prefix of GATE_PREREQUISITES.usesPrefixes) {
      const prereq = steps.findIndex((s) => typeof s.uses === 'string' && s.uses.startsWith(prefix));
      if (prereq < 0) missingPrereq.push(prefix);
      else if (prereq > index) missingPrereq.push(`${prefix} 位于 gate step 之后`);
    }
    for (const prefix of GATE_PREREQUISITES.runPrefixes) {
      const prereq = steps.findIndex((s) => typeof s.run === 'string' && s.run.trim().startsWith(prefix));
      if (prereq < 0) missingPrereq.push(prefix);
      else if (prereq > index) missingPrereq.push(`${prefix} 位于 gate step 之后`);
    }
    if (missingPrereq.length > 0) problems.push(`${rule.job}: 依赖链缺失/顺序错误：${missingPrereq.join('、')}`);

    const needs = job.needs;
    const needsList = Array.isArray(needs) ? needs : needs === undefined ? [] : [needs];
    if (!needsList.includes('typecheck')) problems.push(`${rule.job}: needs 必须包含 typecheck`);

    positions.push({ rule, index, precedeIndexes });
  }

  return { ok: problems.length === 0, problems, positions };
}
