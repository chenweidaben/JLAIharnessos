/**
 * S62-C5 历史 `/api/v1` 前缀字面量收敛 codemod：纯函数边界
 *
 * 锁死的语义：
 *  - 只改「确实走请求层」的调用点第一实参；
 *  - `/api/v1` 必须是独立段（`/api/v1x` 不动）；
 *  - 直连绝对路径 `fetch('/api/v1/...')` 不动（本来就是对的）；
 *  - 幂等：第二遍命中为 0。
 */

import { describe, expect, test } from 'bun:test';

import {
  collectRequestBindings,
  findLegacyRequestLiterals,
  rewriteLegacyRequestLiterals,
  stripLegacyPrefix,
} from '../../scripts/ci/legacyApiPrefixCodemod';

const SERVICE_IMPORT = 'import { get, post } from "@/services/request";\n';
const CLIENT_IMPORT = 'import { get as g } from "@/api/client";\n';

describe('S62-C5 legacy api prefix codemod', () => {
  test('stripLegacyPrefix：只剥独立前缀段', () => {
    expect(stripLegacyPrefix('/api/v1/patient-profile/report-v2')).toBe('/patient-profile/report-v2');
    expect(stripLegacyPrefix('/api/v1')).toBe('/');
    expect(stripLegacyPrefix('/api/v1?x=1')).toBe('/?x=1');
    expect(stripLegacyPrefix('/api/v10/foo')).toBeNull();
    expect(stripLegacyPrefix('/api/v1x')).toBeNull();
    expect(stripLegacyPrefix('/api/v2/foo')).toBeNull();
    expect(stripLegacyPrefix('https://h/api/v1/a')).toBeNull();
    expect(stripLegacyPrefix('patient-profile/report-v2')).toBeNull();
  });

  test('collectRequestBindings：具名/别名/默认实例都识别', () => {
    const b = collectRequestBindings(
      `${SERVICE_IMPORT}${CLIENT_IMPORT}import request from "@/services/request";\nimport other from "somewhere-else";\n`,
    );
    expect(b.named).toContain('get');
    expect(b.named).toContain('post');
    expect(b.named).toContain('g');
    expect(b.instances).toContain('request');
    expect(b.instances).not.toContain('other');
  });

  test('collectRequestBindings：不被前置的其它 import 语句串味（回归：惰性量词跨行吞并）', () => {
    const src =
      `import { useEffect, useState } from "react";\n` +
      `import { Card, Col } from "antd";\n` +
      `import { get } from "@/services/request";\n`;
    const b = collectRequestBindings(src);
    expect(b.named).toEqual(['get']);
    expect(b.named).not.toContain('useEffect');
  });

  test('findLegacyRequestLiterals：泛型调用/双引号/模板串/查询串都命中', () => {
    const src =
      `${SERVICE_IMPORT}` +
      `const a = await get<Resp>("/api/v1/academic-exchange");\n` +
      `const b = await post('/api/v1/admin-muse-usage?adminId=a1', {});\n` +
      'const c = await get(`/api/v1/adr-reporting/${id}`);\n';
    const hits = findLegacyRequestLiterals(src, collectRequestBindings(src));
    expect(hits.map((h) => h.after)).toEqual([
      '/academic-exchange',
      '/admin-muse-usage?adminId=a1',
      '/adr-reporting/${id}',
    ]);
    expect(hits[0]?.line).toBe(2);
  });

  test('未引请求层 / 直连 fetch / 非独立前缀：一律不动', () => {
    const noImport = `const r = await get<Resp>("/api/v1/x");\n`;
    expect(findLegacyRequestLiterals(noImport, collectRequestBindings(noImport))).toEqual([]);

    const withFetch =
      `${SERVICE_IMPORT}` +
      `const a = await fetch("/api/v1/patient-profile/P100001");\n` + // 直连绝对路径
      `const b = await get("/api/v1x");\n` + // 非独立段
      `const c = await get("patient-profile/report-v2");\n`; // 已是资源路径
    expect(findLegacyRequestLiterals(withFetch, collectRequestBindings(withFetch))).toEqual([]);
  });

  test('默认实例形态（实例.动词）也被收敛', () => {
    const src = `import request from "@/services/request";\nrequest.get("/api/v1/anchor-review");\n`;
    const { text, hits } = rewriteLegacyRequestLiterals(src, collectRequestBindings(src));
    expect(hits).toHaveLength(1);
    expect(text).toContain('request.get("/anchor-review")');
  });

  test('改写幂等：第二遍命中为 0，且只动字面量不动其它内容', () => {
    const src =
      `${SERVICE_IMPORT}` +
      `// 注释里的 /api/v1 不该被动\n` +
      `const a = await get<Resp>("/api/v1/academic-exchange");\n` +
      `const b = await post('/api/v1/x/y', { n: 1 });\n`;
    const first = rewriteLegacyRequestLiterals(src, collectRequestBindings(src));
    expect(first.hits).toHaveLength(2);
    expect(first.text).toContain('// 注释里的 /api/v1 不该被动');
    expect(first.text).toContain('get<Resp>("/academic-exchange")');
    expect(first.text).toContain("post('/x/y', { n: 1 })");

    const bindings2 = collectRequestBindings(first.text);
    expect(findLegacyRequestLiterals(first.text, bindings2)).toEqual([]);
    const second = rewriteLegacyRequestLiterals(first.text, bindings2);
    expect(second.hits).toHaveLength(0);
    expect(second.text).toBe(first.text);
  });
});
