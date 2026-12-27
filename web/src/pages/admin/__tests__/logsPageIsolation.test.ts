/**
 * 守卫：`web/src/pages/admin/Logs` 是**存在但未入库、无路由引用**的历史页
 *
 * 背景（r81/S62 第 10 批发现、第 11 批登记）：
 *  - 该页已按第三批口径迁到 `@/api/client`，但 `web/.gitignore` 的 `logs` 规则把整个目录忽略，
 *    因此它只存在于本机工作树，**其他克隆里没有这个文件**；
 *  - 一旦有人给它挂上路由（lazy import、`import.meta.glob`、或手写 `element={<LogsPage/>}`），
 *    本机能跑、别人克隆会 404 / 构建失败 —— 这类「本机绿、远端红」必须被机检挡住。
 *
 * 判据（本用例只做一件事，不猜产品意图）：
 *  1) `web/src` 下除该页自身与其测试外，任何文件都不得引用 `pages/admin/Logs`；
 *  2) 路由目录 `web/src/router` 内不得出现 `admin/Logs` 字面量（含 glob 通配写法之外的显式引用）。
 *
 * 该页的最终处置（修 `.gitignore` 入档 / 确认废弃删除）属待拍板项，本用例对两种结局都成立：
 *  - 若将来入档并挂路由：应同时删掉本用例，并在路由里有可解释的显式 import；
 *  - 若删除：本用例继续通过（文件不存在时同样不引用即通过）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const WEB_SRC = resolve(__dirname, '../../..');
const ROUTER_DIR = join(WEB_SRC, 'router');
const PAGE_DIR = join(WEB_SRC, 'pages', 'admin', 'Logs');

/** 允许出现该引用的位置：页面自身与其同目录测试；以及本守卫文件本身（它必须写出被禁止的字符串） */
function isSelfPath(file: string): boolean {
  return (
    file === resolve(__dirname, 'logsPageIsolation.test.ts') ||
    file === PAGE_DIR ||
    file.startsWith(`${PAGE_DIR}\\`) ||
    file.startsWith(`${PAGE_DIR}/`)
  );
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      walk(full, out);
    } else if (/\.(ts|tsx)$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

const SELF_REFERENCE_RE = /pages\/admin\/Logs|['"]\.\/Logs['"]|['"]\.\.\/Logs['"]/;

describe('pages/admin/Logs 未入库页不得被挂路由', () => {
  it('web/src 下除该页自身外无人引用它（防止本机绿、其他克隆 404）', () => {
    const offenders = walk(WEB_SRC)
      .filter((file) => !isSelfPath(file))
      .filter((file) => SELF_REFERENCE_RE.test(readFileSync(file, 'utf8')))
      .map((file) => relative(WEB_SRC, file));

    expect(
      offenders,
      `以下文件引用了未入库页面 pages/admin/Logs（该页被 web/.gitignore 的 logs 规则忽略，其他克隆不存在）：${offenders.join(', ')}`,
    ).toEqual([]);
  });

  it('路由目录内不得出现 admin/Logs 显式引用或 glob 通配挂载', () => {
    const routeFiles = walk(ROUTER_DIR);
    expect(routeFiles.length).toBeGreaterThan(0);

    const offenders = routeFiles
      .filter((file) => /admin\/Logs/.test(readFileSync(file, 'utf8')))
      .map((file) => relative(WEB_SRC, file));

    expect(offenders, `路由文件引用了未入库页面：${offenders.join(', ')}`).toEqual([]);
  });

  it('反证：守卫正则能识别真实引用形态（防止假绿）', () => {
    expect(SELF_REFERENCE_RE.test("const P = lazy(() => import('@/pages/admin/Logs'));")).toBe(true);
    expect(SELF_REFERENCE_RE.test("import Logs from '../../../pages/admin/Logs';")).toBe(true);
    expect(SELF_REFERENCE_RE.test("const P = lazy(() => import('@/pages/admin/DataMartDeep'));")).toBe(false);
  });
});
