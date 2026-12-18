/**
 * r81/S62 只读扫描：web/src 内版本前缀调用点计数（不写代码、不连网）。
 * 口径与简报 1.2 节一致：
 *  - 范围 web/src 下 .ts/.tsx，排除 __tests__ 与 *.test/*.spec；
 *  - api-call：get/post/put/patch/del/request(`/api/v1/...`)；
 *  - fetch-direct：fetch(`/api/v1/...`)（不经 buildUrl，正确写法，未动）。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const ROOT = process.cwd();
const SRC = join(ROOT, 'web', 'src');

const files = [];
function walk(dir) {
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    const st = statSync(abs);
    if (st.isDirectory()) {
      if (name === '__tests__') continue;
      walk(abs);
      continue;
    }
    if (!/\.(ts|tsx)$/.test(name)) continue;
    if (/\.(test|spec)\.(ts|tsx)$/.test(name)) continue;
    files.push(abs);
  }
}
walk(SRC);

const API_CALL_RE = /(?:get|post|put|patch|del|request)\s*(?:<[^>]*>)?\s*\(\s*[`'"]\/api\/v1\//g;
const FETCH_RE = /fetch\s*\(\s*[`'"]\/api\/v1\//g;

/** 剥离块注释与行注释（字符串字面量内的 // 不剥：本仓前缀调用点不落在字符串内） */
function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ');
}

let apiCalls = 0;
let apiFiles = 0;
let fetchDirect = 0;
const apiFileList = [];

for (const abs of files) {
  const text = stripComments(readFileSync(abs, 'utf8'));
  const api = text.match(API_CALL_RE) ?? [];
  const fetch = text.match(FETCH_RE) ?? [];
  if (api.length > 0) {
    apiFiles += 1;
    apiCalls += api.length;
    apiFileList.push(relative(ROOT, abs).split(sep).join('/'));
  }
  fetchDirect += fetch.length;
}

const result = {
  schema: 'prefix-call-scan-r81/v1',
  scope: 'web/src',
  excluded: ['__tests__', '*.test.ts/tsx', '*.spec.ts/tsx'],
  generatedAt: new Date().toISOString(),
  totals: {
    sourceFiles: files.length,
    apiCallFiles: apiFiles,
    apiCallSites: apiCalls,
    fetchDirectSites: fetchDirect,
  },
  apiFiles: apiFileList.sort(),
};
const outArg = process.argv.find((a) => a.startsWith('--out='));
if (outArg) {
  const { writeFileSync } = await import('node:fs');
  writeFileSync(outArg.slice('--out='.length), `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  console.log(`[scan] wrote ${outArg.slice('--out='.length)}：${JSON.stringify(result.totals)}`);
} else {
  console.log(JSON.stringify(result, null, 2));
}
