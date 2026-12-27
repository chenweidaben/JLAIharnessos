/**
 * 健澜科技数智医院智能体
 * Copyright (c) 2026 杭州健澜科技有限公司. All Rights Reserved.
 *
 * 可判定豁免清单守门的正负单测（r81/S62 第 9 批）。
 *
 * 判据必须做到两件事才可信：
 *  ① **会红**：锚点漂移、文件删除、清单外 raw fetch、非法理由码、条数不符 —— 任一都必须判红；
 *  ② **不恒真**：真实清单（仓库现网豁免文件）必须判绿，且不制造假红。
 *
 * 负样本里「锚点漂移」一条为运行时真实构造：写一份临时副本源码后改写其 fetch 字面量，
 * 使清单锚点在副本上不再命中（不是硬编码字符串断言）。
 */

import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'bun:test';

import {
  checkApiClientExemptions,
  API_CLIENT_EXEMPTION_PATH,
  EXEMPTION_SCHEMA,
  type ApiClientExemption,
} from '../../scripts/ci/apiClientExemptionCheck';

const REPO_ROOT = join(import.meta.dir, '..', '..');

const RETAINED_FILE = 'web/src/pages/admin/Backup/index.tsx';
const RETAINED_SOURCE = `import { useState } from 'react';

const handleExport = async () => {
  const a = await fetch('/api/v1/admin/backup/export');
};

const handleImport = async (text: string) => {
  const b = await fetch('/api/v1/admin/backup/import', {
    method: 'POST',
    body: text,
  });
};
`;

const MIGRATED_CLEAN = `import { get } from '@/api/client';

export default function Page() {
  const d = get('/admin/ok');
  return d;
}
`;

interface FixtureDoc {
  schema: string;
  generatedAt: string;
  reasonCodes: readonly string[];
  exemptions: ApiClientExemption[];
}

function exemption(over: Partial<ApiClientExemption> = {}): ApiClientExemption {
  return {
    file: RETAINED_FILE,
    lineHint: 1,
    anchor: "const a = await fetch('/api/v1/admin/backup/export');",
    reasonCode: 'BLOB_DOWNLOAD',
    note: 'fixture',
    ...over,
  };
}

function writeFixture(root: string, files: Record<string, string>, doc: FixtureDoc): void {
  mkdirSync(join(root, 'reports', 'ci'), { recursive: true });
  mkdirSync(join(root, 'web', 'src', 'pages'), { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  writeFileSync(join(root, API_CLIENT_EXEMPTION_PATH), JSON.stringify(doc, null, 2), 'utf8');
}

function makeDoc(exemptions: ApiClientExemption[]): FixtureDoc {
  return {
    schema: EXEMPTION_SCHEMA,
    generatedAt: '2026-12-23T10:30:00.000Z',
    reasonCodes: ['BLOB_DOWNLOAD', 'RAW_BODY_PASSTHROUGH'],
    exemptions,
  };
}

/**
 * 正向样本用现网真实豁免文档：把真实 doc 与其登记的保留文件原样复制到临时根目录，
 * 喂给校验器判绿。全量页面树遍历由门禁 CLI（legacyApiPrefixCodemod --gate）覆盖，
 * 单测不重复跑 3200+ 文件的冷遍历。
 */
function stageRealDoc(): { root: string; listed: number } {
  const root = mkdtempSync(join(tmpdir(), 'jl-exempt-real-'));
  mkdirSync(join(root, 'reports', 'ci'), { recursive: true });
  mkdirSync(join(root, 'web', 'src', 'pages'), { recursive: true });
  const realDoc = JSON.parse(readFileSync(join(REPO_ROOT, API_CLIENT_EXEMPTION_PATH), 'utf8'));
  writeFileSync(join(root, API_CLIENT_EXEMPTION_PATH), JSON.stringify(realDoc, null, 2), 'utf8');
  for (const entry of realDoc.exemptions as ApiClientExemption[]) {
    mkdirSync(join(root, entry.file, '..'), { recursive: true });
    writeFileSync(join(root, entry.file), readFileSync(join(REPO_ROOT, entry.file), 'utf8'), 'utf8');
  }
  // 空清单必须带退役说明：其证据文件也要一并落到临时根目录，否则会因「证据不存在」判红。
  const evidence = (realDoc.retirement as { evidence?: string } | undefined)?.evidence;
  if (evidence) {
    mkdirSync(join(root, evidence, '..'), { recursive: true });
    writeFileSync(join(root, evidence), readFileSync(join(REPO_ROOT, evidence), 'utf8'), 'utf8');
  }
  return { root, listed: realDoc.exemptions.length };
}

describe('豁免清单：真实清单必须判绿', () => {
  it('正向：现网真实豁免文档结构、锚点、理由码、条数全部通过', () => {
    const { root, listed } = stageRealDoc();
    const result = checkApiClientExemptions(root);
    expect(result.ok).toBe(true);
    expect(result.stats.listed).toBe(listed);
    expect(result.stats.matched).toBe(result.stats.listed);
    expect(result.stats.drift).toBe(0);
    // 第 12 批：能力补齐后清单可以合法为空（3 条全迁走），
    // 但「不得静默清空」这条不变量必须仍然成立 —— 空清单必须带退役证据，
    // 由下方两条负向用例（EMPTY_WITHOUT_RETIREMENT / RETIREMENT_MISMATCH）守住。
    if (listed === 0) {
      const doc = JSON.parse(readFileSync(join(root, API_CLIENT_EXEMPTION_PATH), 'utf8'));
      expect(typeof doc.retirement?.reason).toBe('string');
      expect(doc.retirement.reason.length).toBeGreaterThan(0);
    }
  });
});

describe('豁免清单：负向判红', () => {
  it('负向：清单清空但没有退役说明 → EMPTY_WITHOUT_RETIREMENT', () => {
    const root = mkdtempSync(join(tmpdir(), 'jl-exempt-empty-'));
    writeFixture(root, { 'web/src/pages/admin/Migrated/index.tsx': MIGRATED_CLEAN }, makeDoc([]));
    const result = checkApiClientExemptions(root);
    expect(result.ok).toBe(false);
    expect(result.problems.some((p) => p.code === 'EMPTY_WITHOUT_RETIREMENT')).toBe(true);
  });

  it('负向：退役说明的证据文件不存在 → EMPTY_WITHOUT_RETIREMENT', () => {
    const root = mkdtempSync(join(tmpdir(), 'jl-exempt-evidence-'));
    const doc = {
      ...makeDoc([]),
      retirement: { retiredAt: '2026-12-27T09:00:00.000Z', reason: 'fixture', evidence: 'docs/ops/not-there.md' },
    };
    writeFixture(root, { 'web/src/pages/admin/Migrated/index.tsx': MIGRATED_CLEAN }, doc as never);
    const result = checkApiClientExemptions(root);
    expect(result.ok).toBe(false);
    expect(
      result.problems.some((p) => p.code === 'EMPTY_WITHOUT_RETIREMENT' && p.message.includes('证据文件不存在')),
    ).toBe(true);
  });

  it('负向：清单非空却挂着退役说明 → RETIREMENT_MISMATCH', () => {
    const root = mkdtempSync(join(tmpdir(), 'jl-exempt-stale-'));
    const doc = {
      ...makeDoc([exemption()]),
      retirement: { retiredAt: '2026-12-27T09:00:00.000Z', reason: 'fixture', evidence: 'docs/ops/x.md' },
    };
    writeFixture(root, { [RETAINED_FILE]: RETAINED_SOURCE }, doc as never);
    const result = checkApiClientExemptions(root);
    expect(result.ok).toBe(false);
    expect(result.problems.some((p) => p.code === 'RETIREMENT_MISMATCH')).toBe(true);
  });

  it('负向（运行时构造）：临时副本锚点被改写 → EXPIRED 锚点漂移', () => {
    const root = mkdtempSync(join(tmpdir(), 'jl-exempt-drift-'));
    // 运行时真实构造：先写与清单锚点一致的源码，再改写副本里的 import 字面量。
    const driftedSource = RETAINED_SOURCE.replace(
      '/api/v1/admin/backup/export',
      '/api/v1/admin/backup/export/v2',
    );
    writeFixture(
      root,
      { [RETAINED_FILE]: driftedSource, 'web/src/pages/admin/Migrated/index.tsx': MIGRATED_CLEAN },
      makeDoc([exemption()]),
    );
    const result = checkApiClientExemptions(root);
    expect(result.ok).toBe(false);
    expect(result.problems.some((p) => p.code === 'EXPIRED' && p.message.includes('锚点已漂移'))).toBe(true);
  });

  it('负向：清单条目指向的文件已删除 → EXPIRED', () => {
    const root = mkdtempSync(join(tmpdir(), 'jl-exempt-missing-'));
    writeFixture(root, { 'web/src/pages/admin/Migrated/index.tsx': MIGRATED_CLEAN }, makeDoc([exemption()]));
    const result = checkApiClientExemptions(root);
    expect(result.ok).toBe(false);
    expect(result.problems.some((p) => p.code === 'EXPIRED' && p.message.includes('文件不存在'))).toBe(true);
  });

  it('负向：已接入统一层的文件里出现清单外 raw fetch → UNEXEMPTED_RAW_FETCH', () => {
    const root = mkdtempSync(join(tmpdir(), 'jl-exempt-unlisted-'));
    const migratedWithRaw = `import { get } from '@/api/client';

export default function Page() {
  const r = await fetch('/api/v1/admin/secret/raw');
  return r;
}
`;
    writeFixture(
      root,
      { [RETAINED_FILE]: RETAINED_SOURCE, 'web/src/pages/admin/Migrated/index.tsx': migratedWithRaw },
      makeDoc([exemption()]),
    );
    const result = checkApiClientExemptions(root);
    expect(result.ok).toBe(false);
    expect(result.problems.some((p) => p.code === 'UNEXEMPTED_RAW_FETCH')).toBe(true);
  });

  it('负向：理由码不在枚举内 → BAD_REASON_CODE', () => {
    const root = mkdtempSync(join(tmpdir(), 'jl-exempt-reason-'));
    writeFixture(
      root,
      { [RETAINED_FILE]: RETAINED_SOURCE, 'web/src/pages/admin/Migrated/index.tsx': MIGRATED_CLEAN },
      makeDoc([exemption({ reasonCode: 'TURBO_BLOB' as never })]),
    );
    const result = checkApiClientExemptions(root);
    expect(result.ok).toBe(false);
    expect(result.problems.some((p) => p.code === 'BAD_REASON_CODE')).toBe(true);
  });

  it('负向：保留文件点位 2 处但清单只登 1 条 → COUNT_MISMATCH', () => {
    const root = mkdtempSync(join(tmpdir(), 'jl-exempt-count-'));
    // 只登记第一条，漏掉第二条 → 条数不符。
    writeFixture(
      root,
      { [RETAINED_FILE]: RETAINED_SOURCE, 'web/src/pages/admin/Migrated/index.tsx': MIGRATED_CLEAN },
      makeDoc([exemption()]),
    );
    const result = checkApiClientExemptions(root);
    expect(result.ok).toBe(false);
    expect(result.problems.some((p) => p.code === 'COUNT_MISMATCH')).toBe(true);
  });
});

describe('豁免清单：夹具正向（两条登记齐全 → 绿）', () => {
  it('正向：保留文件 2 点位 / 2 条登记，锚点全部命中', () => {
    const root = mkdtempSync(join(tmpdir(), 'jl-exempt-ok-'));
    const second: ApiClientExemption = {
      file: RETAINED_FILE,
      lineHint: 6,
      anchor: "const b = await fetch('/api/v1/admin/backup/import', {",
      reasonCode: 'RAW_BODY_PASSTHROUGH',
      note: 'fixture',
    };
    writeFixture(
      root,
      { [RETAINED_FILE]: RETAINED_SOURCE, 'web/src/pages/admin/Migrated/index.tsx': MIGRATED_CLEAN },
      makeDoc([exemption(), second]),
    );
    const result = checkApiClientExemptions(root);
    expect(result.ok).toBe(true);
    expect(result.stats.listed).toBe(2);
    expect(result.stats.matched).toBe(2);
    expect(result.stats.drift).toBe(0);
  });
});

// 防洗白：现网豁免文件不得在代码里被复制成另一份常数副本（读数以清单文件为唯一来源）。
describe('豁免清单：防洗白', () => {
  it('现网豁免清单可被解析且 schema 正确', () => {
    const doc = JSON.parse(readFileSync(join(REPO_ROOT, API_CLIENT_EXEMPTION_PATH), 'utf8'));
    expect(doc.schema).toBe(EXEMPTION_SCHEMA);
    expect(Array.isArray(doc.exemptions)).toBe(true);
  });
});
