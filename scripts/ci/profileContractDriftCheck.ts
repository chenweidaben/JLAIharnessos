/**
 * scripts/ci/profileContractDriftCheck.ts — 前端 ↔ 后端契约漂移机检（双向，r81）
 *
 * 目标：防止「后端改了字段、前端类型静默变空值」。机检分两层：
 *
 *  1) 声明层双向比对（前端接口成员 ↔ 契约键集合）
 *     - 前端声明 / 读取了契约里不存在的键 → 红（frontend-only）；
 *     - 契约必需键前端完全未引用（声明与源码读取都没有）→ 必须登记在豁免表，
 *       否则红（contract-unreferenced）；豁免表是棘轮：条数与内容只许减不许增，
 *       基准（count + 键集 + sha256）在本文件写死并可比对。
 *  2) 源码扫描（web/src 内对画像对象的字段读取）
 *     - 读取路径上的段若不在对应接口成员集合内（绕过类型的漂移，如 `snapshot.fooBar`）
 *       → 红（bypass-typed-member）；
 *     - 无法解析画像对象归属的读取、计算属性访问、JS 内建方法、测试夹具文件一律排除，
 *       排除规则留痕。
 *
 * 只读契约与基线：契约文档 `docs/api/health-profile-contract.generated.md` 与
 * `tests/fixtures/health-profile-r43-baseline.json` 本脚本只读，绝不修改。
 *
 * 契约键口径：
 *  - 快照（snapshot）嵌套键取自冻结基线 JSON 的真实结构；
 *  - 信封 / 读指标 / 数据源 / 传输 / 证据桶段键取自后端契约结构化快照
 *    （`healthProfileContractCompat.buildContractSnapshot()`，只读参考其键口径）。
 *
 * 用法：
 *   bun run scripts/ci/profileContractDriftCheck.ts --check
 *   bun run scripts/ci/profileContractDriftCheck.ts --json=reports/ci/profile-contract-drift-r81.json
 *   bun run scripts/ci/profileContractDriftCheck.ts --inject-drift=snapshot.demographics.fooBar
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import ts from 'typescript';

import { buildContractSnapshot, type ContractSnapshot } from './healthProfileContractCompat';

// ────────────────────────────────────────────────────────────────────────────
// 路径与冻结口径（只读契约 / 基线）
// ────────────────────────────────────────────────────────────────────────────

export const FRONTEND_TYPE_FILE = 'web/src/api/healthProfile.ts';
export const BASELINE_FILE = 'tests/fixtures/health-profile-r43-baseline.json';
export const CONTRACT_DOC_FILE = 'docs/api/health-profile-contract.generated.md';

export const EXPECTED_LINES = 366;
export const PREFIX_LINE_COUNT = 177;
export const EXPECTED_PREFIX_SHA256 =
  '256ffe67c32f20a659b00de699a52230dba440bfec2bbdbfad2661d4f3723701';

/** 源码扫描根（排除测试夹具与非画像源码目录） */
export const SCAN_ROOT = 'web/src';
const SCAN_EXCLUDED_DIRS = new Set(['__tests__']);
const SCAN_EXCLUDED_FILE_RE = /\.(test|spec)\.(ts|tsx)$/;

/**
 * 前端类型中有意保留、后端契约不含的声明（已评审登记，不算漂移）。
 *  - `envelope.completenessValues`：前端类型遗留的完整性取值枚举声明；后端信封 9 键不含，
 *    仅测试夹具使用，运行期不读取；
 *  - `envelope.readQuery.*`：`/contract` 追加段（readQuery.params / lookbackRange / ...），
 *    快照响应信封本体 9 键不含，属契约 §13 追加面。
 */
const ACCEPTED_FRONTEND_EXTENSIONS: readonly string[] = [
  'envelope.completenessValues',
  'envelope.readQuery',
];

/** JS 内建数组 / 对象方法：不是画像字段，读取到不判漂移 */
const BUILTIN_METHODS = new Set([
  'filter', 'map', 'length', 'join', 'push', 'slice', 'find', 'some', 'every', 'forEach',
  'includes', 'reduce', 'flat', 'flatMap', 'toString', 'keys', 'values', 'entries', 'has',
  'concat', 'indexOf', 'lastIndexOf', 'pop', 'shift', 'unshift', 'splice', 'reverse', 'sort',
  'fill', 'at', 'with', 'toSorted', 'toReversed', 'copyWithin', 'of', 'isArray',
]);

// ────────────────────────────────────────────────────────────────────────────
// 前端接口模型（TS 编译器 API 解析）
// ────────────────────────────────────────────────────────────────────────────

type MemberTypeRef =
  | { readonly kind: 'scalar' }
  | { readonly kind: 'object'; readonly name: string }
  | { readonly kind: 'array'; readonly element: MemberTypeRef }
  | { readonly kind: 'record'; readonly value: MemberTypeRef }
  | { readonly kind: 'inline'; readonly members: readonly TypeMember[] }
  | { readonly kind: 'union'; readonly members: readonly MemberTypeRef[] };

export interface TypeMember {
  readonly name: string;
  readonly optional: boolean;
  readonly type: MemberTypeRef;
}

export interface ParsedInterfaces {
  readonly names: ReadonlySet<string>;
  readonly members: ReadonlyMap<string, readonly TypeMember[]>;
}

/** 表面映射：前端接口 → 路径前缀 → 后端契约结构化快照表面名 */
export interface SurfaceRule {
  readonly iface: string;
  readonly prefix: string;
  readonly contractSurface: string;
}

export const SURFACES: readonly SurfaceRule[] = [
  { iface: 'HealthProfileSnapshot', prefix: 'snapshot.', contractSurface: 'profileSnapshot' },
  { iface: 'ProfileContractEnvelope', prefix: 'envelope.', contractSurface: 'contractEnvelope' },
  { iface: 'ProfileReadMetricsReport', prefix: 'metrics.', contractSurface: 'readMetricsReport' },
  { iface: 'ProfileReadMetricsWindow', prefix: 'metrics.window.', contractSurface: 'readMetricsWindow' },
  { iface: 'ProfileSourceDescriptorView', prefix: 'source.', contractSurface: 'sourceDescriptor' },
  { iface: 'ProfileFhirTransportReport', prefix: 'transport.', contractSurface: 'transportReport' },
  { iface: 'ProfileFhirTransportWindow', prefix: 'transport.window.', contractSurface: 'transportWindow' },
  { iface: 'ProfileEvidenceBucketView', prefix: 'transport.evidenceBuckets.', contractSurface: 'evidenceBuckets' },
];

/** 数组元素 / 嵌套接口 → 容器路径前缀（源码读取归一化用） */
const ELEMENT_INTERFACE_PREFIX: Readonly<Record<string, string>> = {
  ProfileDemographics: 'snapshot.demographics.',
  ProfileDiagnosis: 'snapshot.diagnoses[].',
  ProfileMedication: 'snapshot.medications[].',
  ProfileLab: 'snapshot.labs[].',
  ProfileFollowup: 'snapshot.followups[].',
  ProfileRisk: 'snapshot.risk.',
  ProfileMissing: 'snapshot.missing[].',
};

/** 加载结果联合类型 → 内层报告接口（源码扫描沿 `.report` / `.payload` 下钻） */
const LOAD_RESULT_INNER: Readonly<Record<string, string>> = {
  ProfileMetricsLoadResult: 'ProfileReadMetricsReport',
  ProfileSourceLoadResult: 'ProfileSourceDescriptorView',
  ProfileTransportLoadResult: 'ProfileFhirTransportReport',
  ProfileLoadResult: 'PatientProfileResponse',
};

/** 响应信封上的访问器 → 下钻接口（仅用于源码读取路径解析） */
const RESPONSE_ACCESSOR_INNER: Readonly<Record<string, string>> = {
  snapshot: 'HealthProfileSnapshot',
  contract: 'ProfileContractEnvelope',
  read: 'readStats',
  lookback: 'ProfileLookbackStats',
};

// ────────────────────────────────────────────────────────────────────────────
// 豁免登记表（棘轮：条数与内容只许减不许增）
// ────────────────────────────────────────────────────────────────────────────

export interface ExemptionEntry {
  readonly key: string;
  readonly reason: string;
  readonly addedAt: string;
}

/**
 * 当前登记的豁免键（契约必需但前端声明/源码均未引用，经评审允许暂缓）。
 * 新增豁免必须同步上调 `EXEMPTION_BASELINE`；机检棘轮不允许静默加条目。
 */
export const EXEMPTIONS: readonly ExemptionEntry[] = [
  {
    key: 'envelope.dimensions',
    reason:
      '后端信封契约含 dimensions（六维维度名清单），前端信封类型未声明、消费方也未读取；' +
      '该清单由服务端 dimensionFields 派生，前端展示不依赖独立 dimensions 键，登记暂缓补齐。',
    addedAt: '2026-12-16',
  },
];

/** 棘轮基准：与 `EXEMPTIONS` 同源写死；current 必须是 baseline 的子集，条数相等时内容哈希必须一致。 */
export const EXEMPTION_BASELINE: Readonly<{
  count: number;
  keys: readonly string[];
  sha256: string;
}> = {
  count: 1,
  keys: ['envelope.dimensions'],
  // canonical = 键集排序后以 '|' 拼接；当前基准仅含 envelope.dimensions
  sha256: '656ce20b82749a702062d6d87d40397d561e00c3d9b9eb318bd990de066059ad',
};

// ────────────────────────────────────────────────────────────────────────────
// 类型解析与路径展开
// ────────────────────────────────────────────────────────────────────────────

function resolveTypeNode(node: ts.TypeNode | undefined, names: ReadonlySet<string>): MemberTypeRef {
  if (!node) return { kind: 'scalar' };

  if (ts.isParenthesizedTypeNode(node)) return resolveTypeNode(node.type, names);

  if (ts.isUnionTypeNode(node) || ts.isIntersectionTypeNode(node)) {
    const members = node.types.map((t) => resolveTypeNode(t, names));
    return { kind: 'union', members };
  }

  if (ts.isArrayTypeNode(node)) {
    return { kind: 'array', element: resolveTypeNode(node.elementType, names) };
  }

  if (ts.isTypeLiteralNode(node)) {
    const members: TypeMember[] = node.members.flatMap((member) => {
      if (!ts.isPropertySignature(member) || !member.name) return [];
      return [
        {
          name: member.name.getText(),
          optional: member.questionToken !== undefined,
          type: resolveTypeNode(member.type, names),
        },
      ];
    });
    return { kind: 'inline', members };
  }

  if (ts.isTypeReferenceNode(node)) {
    const name = node.typeName.getText();
    const args = node.typeArguments ?? [];
    if (name === 'Array' && args.length === 1) {
      return { kind: 'array', element: resolveTypeNode(args[0], names) };
    }
    if (name === 'Record' && args.length === 2) {
      return { kind: 'record', value: resolveTypeNode(args[1], names) };
    }
    if (names.has(name)) return { kind: 'object', name };
    return { kind: 'scalar' };
  }

  return { kind: 'scalar' };
}

/** 解析前端类型文件，收集接口成员（两遍：先收接口名，再解析成员类型） */
export function parseProfileInterfaces(sourceText: string): ParsedInterfaces {
  const source = ts.createSourceFile(
    FRONTEND_TYPE_FILE,
    sourceText,
    ts.ScriptTarget.ES2022,
    true,
    ts.ScriptKind.TS,
  );

  const names = new Set<string>();
  const visitNames = (node: ts.Node): void => {
    if (ts.isInterfaceDeclaration(node)) names.add(node.name.getText(source));
    ts.forEachChild(node, visitNames);
  };
  visitNames(source);

  const members = new Map<string, TypeMember[]>();
  const visitMembers = (node: ts.Node): void => {
    if (ts.isInterfaceDeclaration(node)) {
      const list: TypeMember[] = [];
      for (const member of node.members) {
        if (ts.isPropertySignature(member) && member.name) {
          list.push({
            name: member.name.getText(source),
            optional: member.questionToken !== undefined,
            type: resolveTypeNode(member.type, names),
          });
        }
      }
      members.set(node.name.getText(source), list);
    }
    ts.forEachChild(node, visitMembers);
  };
  visitMembers(source);

  return { names, members };
}

/** 取联合类型里的对象/数组下钻目标接口名（剔除 null / undefined / 标量分支） */
function unionTargetInterface(type: MemberTypeRef, depth: number): string | null {
  if (depth > 6) return null;
  switch (type.kind) {
    case 'object':
      return type.name;
    case 'array':
      return type.element.kind === 'object' ? type.element.name : null;
    case 'union':
      for (const inner of type.members) {
        const target = unionTargetInterface(inner, depth + 1);
        if (target !== null) return target;
      }
      return null;
    default:
      return null;
  }
}

function emitMember(
  name: string,
  prefix: string,
  type: MemberTypeRef,
  parsed: ParsedInterfaces,
  depth: number,
  out: Set<string>,
): void {
  if (depth > 8) return;
  const path = `${prefix}${name}`;
  switch (type.kind) {
    case 'scalar':
    case 'record':
      out.add(path);
      return;
    case 'object':
      out.add(path);
      expandInterface(type.name, `${path}.`, parsed, depth + 1, out);
      return;
    case 'array':
      // 数组容器本身只记成员路径；元素字段走 `[]` 嵌套展开（不记独立 `[]` 标记键）
      out.add(path);
      if (type.element.kind === 'object') {
        expandInterface(type.element.name, `${path}[].`, parsed, depth + 1, out);
      }
      return;
    case 'inline':
      out.add(path);
      for (const member of type.members) {
        emitMember(member.name, `${path}.`, member.type, parsed, depth + 1, out);
      }
      return;
    case 'union':
      for (const inner of type.members) {
        emitMember(name, prefix, inner, parsed, depth + 1, out);
      }
  }
}

function expandInterface(
  iface: string,
  prefix: string,
  parsed: ParsedInterfaces,
  depth: number,
  out: Set<string>,
): void {
  const members = parsed.members.get(iface);
  if (!members || depth > 8) return;
  for (const member of members) {
    emitMember(member.name, prefix, member.type, parsed, depth + 1, out);
  }
}

/** 从前述类型文件提取全部路径化前端键集合 */
export function extractFrontendKeys(parsed: ParsedInterfaces): Set<string> {
  const out = new Set<string>();
  for (const surface of SURFACES) {
    expandInterface(surface.iface, surface.prefix, parsed, 0, out);
  }
  return out;
}

// ────────────────────────────────────────────────────────────────────────────
// 契约键集合（冻结基线 JSON + 后端契约结构化快照，只读）
// ────────────────────────────────────────────────────────────────────────────

function walkBaseline(value: unknown, path: string, out: Set<string>): void {
  if (Array.isArray(value)) {
    if (value.length > 0) {
      const base = path.endsWith('.') ? path.slice(0, -1) : path;
      walkBaseline(value[0], `${base}[].`, out);
    }
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      const next = `${path}${key}`;
      out.add(next);
      walkBaseline(child, `${next}.`, out);
    }
  }
}

/** 从冻结基线 JSON 提取快照嵌套键集合 */
export function contractKeysFromBaseline(baseline: unknown): Set<string> {
  const out = new Set<string>();
  walkBaseline(baseline, 'snapshot.', out);
  return out;
}

/** 组装契约键集合：快照取自基线；其余表面取自后端契约结构化快照 */
export function buildContractKeys(snapshot: ContractSnapshot, baseline: unknown): Set<string> {
  const out = contractKeysFromBaseline(baseline);
  for (const surface of SURFACES) {
    if (surface.contractSurface === 'profileSnapshot') continue;
    const order = snapshot.surfaces[surface.contractSurface]?.order ?? [];
    for (const key of order) out.add(`${surface.prefix}${key}`);
  }
  return out;
}

// ────────────────────────────────────────────────────────────────────────────
// 源码扫描：画像对象字段读取路径（绕过类型漂移拦截）
// ────────────────────────────────────────────────────────────────────────────

export interface SourceRead {
  readonly file: string;
  readonly chain: string;
  readonly line: number;
}

export interface ScanExclusion {
  readonly file: string;
  readonly rule: 'computed-access' | 'unresolved-root' | 'non-profile-type' | 'builtin-method';
  readonly detail: string;
}

export interface SourceScanResult {
  readonly reads: readonly SourceRead[];
  readonly exclusions: readonly ScanExclusion[];
  readonly scannedFiles: number;
}

interface Chain {
  readonly root: string;
  readonly segments: readonly string[];
}

function extractChain(expr: ts.PropertyAccessExpression): Chain | null {
  const segments: string[] = [];
  let current: ts.Node = expr;
  while (ts.isPropertyAccessExpression(current)) {
    segments.unshift(current.name.getText());
    current = current.expression;
  }
  if (!ts.isIdentifier(current)) return null;
  return { root: current.getText(), segments };
}

/** 注解类型 → 画像接口名（含加载结果联合类型下钻） */
function annotationInterface(node: ts.TypeNode | undefined, parsed: ParsedInterfaces): string | null {
  if (!node) return null;
  const flatten = (n: ts.TypeNode): string[] => {
    if (ts.isUnionTypeNode(n) || ts.isIntersectionTypeNode(n)) return n.types.flatMap(flatten);
    if (ts.isParenthesizedTypeNode(n)) return flatten(n.type);
    if (ts.isTypeReferenceNode(n)) return [n.typeName.getText()];
    return [];
  };
  for (const name of flatten(node)) {
    if (parsed.names.has(name)) return name;
    if (LOAD_RESULT_INNER[name]) return LOAD_RESULT_INNER[name];
  }
  return null;
}

/** 解构绑定元素名 → 下钻接口（响应信封访问器的常用解构名） */
const DESTRUCTURED_INNER: Readonly<Record<string, string>> = {
  payload: 'PatientProfileResponse',
  snapshot: 'HealthProfileSnapshot',
  contract: 'ProfileContractEnvelope',
  read: 'readStats',
  lookback: 'ProfileLookbackStats',
};

interface AccessorStep {
  /** 下钻接口名；null = 标量/记录/内联对象；undefined = 未知成员 */
  readonly target: string | null | undefined;
  readonly isRecord: boolean;
  readonly inlineMembers: readonly TypeMember[] | null;
}

/** 在成员集合中查找访问器；返回下钻目标 */
function stepFromMember(member: TypeMember): AccessorStep {
  let type: MemberTypeRef = member.type;
  if (type.kind === 'union') {
    type =
      type.members.find((inner) => inner.kind === 'inline' || inner.kind === 'object' || inner.kind === 'array') ??
      type.members[0] ??
      type;
  }
  if (type.kind === 'record') return { target: null, isRecord: true, inlineMembers: null };
  if (type.kind === 'inline') return { target: null, isRecord: false, inlineMembers: type.members };
  const target = unionTargetInterface(type, 0);
  return { target, isRecord: false, inlineMembers: null };
}

/** 沿访问器下钻；未知成员返回 target=undefined（漂移） */
function descendAccessor(
  iface: string | null,
  inline: readonly TypeMember[] | null,
  accessor: string,
  parsed: ParsedInterfaces,
): AccessorStep {
  const members = inline ?? (iface !== null ? parsed.members.get(iface) : undefined);
  const member = members?.find((m) => m.name === accessor);
  if (!member) return { target: undefined, isRecord: false, inlineMembers: null };
  return stepFromMember(member);
}

function listSourceFiles(dir: string, out: string[]): void {
  let entries: import('node:fs').Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SCAN_EXCLUDED_DIRS.has(entry.name)) listSourceFiles(full, out);
      continue;
    }
    if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name) && !SCAN_EXCLUDED_FILE_RE.test(entry.name)) {
      out.push(full);
    }
  }
}

interface Scope {
  readonly bindings: Map<string, string>;
  readonly parent: Scope | null;
}

/** 显式 --debug 开关；默认关闭，正常路径 stdout/stderr 不打印调试行 */
let DEBUG_ENABLED = false;
function debugLog(message: string): void {
  if (DEBUG_ENABLED) console.error(`[drift-debug] ${message}`);
}

function scopeLookup(scope: Scope | null, name: string): string | null {
  let current: Scope | null = scope;
  while (current !== null) {
    const hit = current.bindings.get(name);
    if (hit !== undefined) return hit;
    current = current.parent;
  }
  return null;
}

/** 把形参 / 局部声明的画像对象绑定写入作用域表 */
function collectBinding(
  node: ts.VariableDeclaration | ts.ParameterDeclaration,
  bindings: Map<string, string>,
  parsed: ParsedInterfaces,
): void {
  const name = node.name;
  if (ts.isIdentifier(name)) {
    const iface = annotationInterface(node.type, parsed);
    if (iface) {
      bindings.set(name.getText(), iface);
      debugLog(`ident ${name.getText()} → ${iface}`);
    }
    return;
  }
  if (ts.isObjectBindingPattern(name)) {
    for (const element of name.elements) {
      if (ts.isIdentifier(element.name)) {
        const inner = DESTRUCTURED_INNER[element.name.getText()];
        if (inner) {
          bindings.set(element.name.getText(), inner);
          debugLog(`destructure ${element.name.getText()} → ${inner}`);
        }
      }
    }
  }
}

/** 扫描单个文件，返回已解析的画像读取链与排除记录（作用域感知，避免同名局部变量串类型） */
export function scanSourceFile(
  file: string,
  text: string,
  parsed: ParsedInterfaces,
): { reads: SourceRead[]; exclusions: ScanExclusion[] } {
  const reads: SourceRead[] = [];
  const exclusions: ScanExclusion[] = [];
  const scriptKind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true, scriptKind);

  const visit = (node: ts.Node, scope: Scope): void => {
    let childScope: Scope = scope;

    if (
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node)
    ) {
      const bindings = new Map<string, string>(scope.bindings);
      for (const param of node.parameters) collectBinding(param, bindings, parsed);
      childScope = { bindings, parent: scope };
    } else if (ts.isVariableDeclaration(node)) {
      collectBinding(node, scope.bindings, parsed);
    } else if (ts.isPropertyAccessExpression(node)) {
      const chain = extractChain(node);
      if (chain) {
        const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        const rootIface = scopeLookup(scope, chain.root);
        if (rootIface === null) {
          exclusions.push({
            file,
            rule: 'unresolved-root',
            detail: `根标识 ${chain.root} 未解析到画像接口（非画像对象读取，排除）@line${line}`,
          });
        } else {
          let currentIface: string | null = rootIface;
          let currentInline: readonly TypeMember[] | null = null;
          let unresolvedSegment: string | null = null;
          let inRecord = false;
          for (const segment of chain.segments) {
            if (BUILTIN_METHODS.has(segment)) {
              unresolvedSegment = null;
              break;
            }
            if (inRecord) continue; // Record 键名由后端维度枚举决定，不做成员查找
            const step = descendAccessor(currentIface, currentInline, segment, parsed);
            if (step.target === undefined) {
              unresolvedSegment = segment;
              break;
            }
            if (step.isRecord) {
              inRecord = true;
              continue;
            }
            if (step.inlineMembers !== null) {
              currentIface = null;
              currentInline = step.inlineMembers;
            } else if (step.target !== null) {
              currentIface = step.target;
              currentInline = null;
            }
          }
          if (unresolvedSegment !== null) {
            exclusions.push({
              file,
              rule: 'non-profile-type',
              detail: `${chain.root}.${chain.segments.join('.')}：段 ${unresolvedSegment} 不在 ${rootIface} 成员集合内`,
            });
          } else {
            const prefix =
              (currentIface !== null
                ? ELEMENT_INTERFACE_PREFIX[currentIface] ?? surfacePrefixForIface(currentIface, parsed)
                : surfacePrefixForIface(rootIface, parsed));
            reads.push({
              file,
              chain: `${prefix}${chain.segments.join('.')}`,
              line,
            });
          }
        }
      }
    }

    ts.forEachChild(node, (child) => visit(child, childScope));
  };

  visit(source, { bindings: new Map(), parent: null });
  return { reads, exclusions };
}

function surfacePrefixForIface(iface: string, parsed: ParsedInterfaces): string {
  const surface = SURFACES.find((s) => s.iface === iface);
  if (surface) return surface.prefix;
  void parsed;
  return `${iface}.`;
}

/** 全量源码扫描（web/src，排除测试夹具目录与 .test/.spec 文件） */
export function runSourceScan(repoRoot: string, parsed: ParsedInterfaces): SourceScanResult {
  const files: string[] = [];
  listSourceFiles(join(repoRoot, SCAN_ROOT), files);
  const reads: SourceRead[] = [];
  const exclusions: ScanExclusion[] = [];
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    const result = scanSourceFile(relative(repoRoot, file).split('\\').join('/'), text, parsed);
    reads.push(...result.reads);
    exclusions.push(...result.exclusions);
  }
  return { reads, exclusions, scannedFiles: files.length };
}

// ────────────────────────────────────────────────────────────────────────────
// 双向比对 + 棘轮判定（纯函数，便于单测反证）
// ────────────────────────────────────────────────────────────────────────────

export type FindingKind =
  | 'frontend-only'
  | 'contract-unreferenced'
  | 'bypass-typed-member'
  | 'exemption-ratchet';

export interface Finding {
  readonly kind: FindingKind;
  readonly surface: string;
  readonly key: string;
  readonly detail: string;
  readonly red: boolean;
}

export interface DriftInput {
  readonly frontendKeys: ReadonlySet<string>;
  readonly contractKeys: ReadonlySet<string>;
  readonly referencedKeys: ReadonlySet<string>;
  readonly exemptions: readonly ExemptionEntry[];
  readonly baseline: Readonly<{ count: number; keys: readonly string[]; sha256: string }>;
  readonly bypassFindings: readonly Finding[];
  readonly scannedReads: number;
}

export interface DriftResult {
  readonly findings: readonly Finding[];
  readonly counts: {
    readonly frontendKeys: number;
    readonly contractKeys: number;
    readonly pairedOnlyFrontend: number;
    readonly onlyContract: number;
    readonly exempted: number;
    readonly scannedReads: number;
  };
  readonly exemptedKeys: readonly string[];
  readonly ratchet: {
    readonly baseline: { count: number; keys: readonly string[]; sha256: string };
    readonly current: { count: number; keys: readonly string[] };
    readonly verdict: 'PASS' | 'FAIL';
    readonly problems: readonly string[];
  };
  readonly verdict: 'PASS' | 'FAIL';
}

function canonicalHash(keys: readonly string[]): string {
  return createHash('sha256').update([...keys].sort().join('|'), 'utf8').digest('hex');
}

function surfaceOfKey(key: string): string {
  const top = key.split('.')[0] ?? '';
  const surface = SURFACES.find((s) => s.prefix.startsWith(`${top}.`));
  return surface?.contractSurface ?? top;
}

function isAcceptedExtension(key: string): boolean {
  return ACCEPTED_FRONTEND_EXTENSIONS.some(
    (ext) => key === ext || key.startsWith(`${ext}.`),
  );
}

export function compareDrift(input: DriftInput): DriftResult {
  const findings: Finding[] = [];
  const exemptedSet = new Set(input.exemptions.map((e) => e.key));

  // (a) 前端声明了契约里不存在的键 → 红（已登记的有意扩展除外）
  const onlyFrontend = [...input.frontendKeys].filter(
    (key) => !input.contractKeys.has(key) && !isAcceptedExtension(key),
  );
  for (const key of onlyFrontend) {
    findings.push({
      kind: 'frontend-only',
      surface: surfaceOfKey(key),
      key,
      detail: '前端类型声明了契约/基线中不存在的键（后端未下发或已改名）',
      red: true,
    });
  }

  // (b) 契约必需键前端完全未引用 → 未登记即红
  const onlyContract = [...input.contractKeys].filter(
    (key) => !input.frontendKeys.has(key) && !input.referencedKeys.has(key),
  );
  const exempted = onlyContract.filter((key) => exemptedSet.has(key));
  const unresolvedContract = onlyContract.filter((key) => !exemptedSet.has(key));
  for (const key of unresolvedContract) {
    findings.push({
      kind: 'contract-unreferenced',
      surface: surfaceOfKey(key),
      key,
      detail: '契约必需键前端既未声明、源码也未读取，且未登记豁免',
      red: true,
    });
  }

  // 绕过类型的源码读取漂移（扫描层已定位）
  findings.push(...input.bypassFindings);

  // 豁免棘轮：current 必须是 baseline 子集；条数相等时内容哈希必须一致
  const currentKeys = input.exemptions.map((e) => e.key).sort();
  const problems: string[] = [];
  if (currentKeys.length > input.baseline.count) {
    problems.push(`豁免条数 ${currentKeys.length} 超过棘轮基准 ${input.baseline.count}（只许减不许增）`);
  }
  for (const key of currentKeys) {
    if (!input.baseline.keys.includes(key)) {
      problems.push(`豁免键 ${key} 不在棘轮基准键集内（新增豁免必须同步上调基准）`);
    }
  }
  if (currentKeys.length === input.baseline.count) {
    const hash = canonicalHash(currentKeys);
    if (hash !== input.baseline.sha256) {
      problems.push('豁免条目内容被替换/调换，与棘轮基准哈希不一致');
    }
  }
  if (problems.length > 0) {
    findings.push({
      kind: 'exemption-ratchet',
      surface: 'exemption-registry',
      key: 'ratchet',
      detail: problems.join('；'),
      red: true,
    });
  }

  const redCount = findings.filter((f) => f.red).length;
  return {
    findings,
    counts: {
      frontendKeys: input.frontendKeys.size,
      contractKeys: input.contractKeys.size,
      pairedOnlyFrontend: onlyFrontend.length,
      onlyContract: onlyContract.length,
      exempted: exempted.length,
      scannedReads: input.scannedReads,
    },
    exemptedKeys: exempted,
    ratchet: {
      baseline: {
        count: input.baseline.count,
        keys: [...input.baseline.keys],
        sha256: input.baseline.sha256,
      },
      current: { count: currentKeys.length, keys: currentKeys },
      verdict: problems.length === 0 ? 'PASS' : 'FAIL',
      problems,
    },
    verdict: redCount === 0 ? 'PASS' : 'FAIL',
  };
}

// ────────────────────────────────────────────────────────────────────────────
// 契约冻结事实（只读：行数 + 前缀指纹，供证据留痕）
// ────────────────────────────────────────────────────────────────────────────

export interface ContractFacts {
  readonly lines: number;
  readonly prefixSha256: string;
  readonly matchesFreeze: boolean;
}

export function readContractFacts(repoRoot: string): ContractFacts {
  const docText = readFileSync(join(repoRoot, CONTRACT_DOC_FILE), 'utf8');
  const normalized = docText.replace(/\r\n/g, '\n');
  const lines = normalized.endsWith('\n') ? normalized.split('\n').length - 1 : normalized.split('\n').length;
  const lineList = normalized.split('\n');
  const prefix = `${lineList.slice(0, PREFIX_LINE_COUNT).join('\n')}\n`;
  const prefixSha256 = createHash('sha256').update(prefix, 'utf8').digest('hex');
  return {
    lines,
    prefixSha256,
    matchesFreeze: lines === EXPECTED_LINES && prefixSha256 === EXPECTED_PREFIX_SHA256,
  };
}

/** 仓内冻结基线（本轮不执行任何 git 变更；head/branch 来自任务起点核对） */
const FROZEN_GIT = {
  head: 'a347eb1092410c5ae716566e8756812bb74674ca',
  branch: 'consult-agent-m86',
} as const;

function gitContext(): { head: string; branch: string; note: string } {
  return {
    ...FROZEN_GIT,
    note: '本轮未执行任何 git add/commit/push/amend；head/branch 为任务起点核对值',
  };
}

// ────────────────────────────────────────────────────────────────────────────
// 全量执行入口
// ────────────────────────────────────────────────────────────────────────────

export interface DriftEvidence {
  readonly schema: string;
  readonly generatedAt: string;
  readonly runner: string;
  readonly git: { head: string; branch: string; note: string };
  readonly contract: { lines: number; prefixSha256: string; matchesFreeze: boolean };
  readonly counts: DriftResult['counts'];
  readonly findings: readonly Finding[];
  readonly exemptions: readonly ExemptionEntry[];
  readonly ratchet: DriftResult['ratchet'];
  readonly reverseControl: {
    readonly injectedKey: string | null;
    readonly observedRed: boolean;
    readonly exitCode: number;
    readonly findings: readonly Finding[];
  };
  readonly gateIntegration: {
    readonly status: 'enrolled-in-pipeline';
    readonly reason: string;
    readonly registries: readonly string[];
    readonly blockingAssertions: readonly string[];
  };
  readonly verdict: 'PASS' | 'FAIL';
}

export interface RunOptions {
  readonly injectDrift?: string;
  readonly repoRoot?: string;
  readonly debug?: boolean;
}

/** 执行机检；`injectDrift` 仅在内存注入一个前端漂移键，不落仓库文件 */
export function runCheck(options: RunOptions = {}): DriftEvidence {
  DEBUG_ENABLED = options.debug ?? false;
  const repoRoot = resolve(options.repoRoot ?? process.cwd());
  const parsed = parseProfileInterfaces(readFileSync(join(repoRoot, FRONTEND_TYPE_FILE), 'utf8'));
  const baseline = JSON.parse(readFileSync(join(repoRoot, BASELINE_FILE), 'utf8')) as unknown;
  const compatSnapshot = buildContractSnapshot();

  const frontendKeys = extractFrontendKeys(parsed);
  const contractKeys = buildContractKeys(compatSnapshot, baseline);

  const scan = runSourceScan(repoRoot, parsed);
  const referencedKeys = new Set<string>([...frontendKeys, ...scan.reads.map((r) => r.chain)]);

  const bypassFindings: Finding[] = scan.exclusions
    .filter((ex) => ex.rule === 'non-profile-type')
    .map((ex) => ({
      kind: 'bypass-typed-member' as const,
      surface: 'source-scan',
      key: ex.detail.split('：')[0] ?? ex.file,
      detail: ex.detail,
      red: true,
    }));

  const baseInput = {
    contractKeys,
    referencedKeys,
    exemptions: EXEMPTIONS,
    baseline: EXEMPTION_BASELINE,
    bypassFindings,
    scannedReads: scan.reads.length,
  };

  // 干净树结论
  const result = compareDrift({ ...baseInput, frontendKeys });

  // 反向对照：仅在内存注入一个虚构漂移键，不写任何仓库文件；必须判红
  const reverseInjectKey = options.injectDrift ?? 'snapshot.demographics.fooBar';
  const reverseFrontendKeys = new Set(frontendKeys);
  reverseFrontendKeys.add(reverseInjectKey);
  const reverseResult = compareDrift({ ...baseInput, frontendKeys: reverseFrontendKeys });

  const facts = readContractFacts(repoRoot);
  const git = gitContext();
  const exitCode = result.verdict === 'PASS' ? 0 : 1;

  return {
    schema: 'profile-contract-drift-r81/v1',
    generatedAt: new Date().toISOString(),
    runner: 'scripts/ci/profileContractDriftCheck.ts',
    git,
    contract: { lines: facts.lines, prefixSha256: facts.prefixSha256, matchesFreeze: facts.matchesFreeze },
    counts: result.counts,
    findings: result.findings,
    exemptions: EXEMPTIONS,
    ratchet: result.ratchet,
    reverseControl: {
      injectedKey: reverseInjectKey,
      observedRed: reverseResult.verdict === 'FAIL',
      exitCode: reverseResult.verdict === 'PASS' ? 0 : 1,
      findings: reverseResult.findings,
    },
    gateIntegration: {
      status: 'enrolled-in-pipeline',
      reason:
        '已登记为 GATE_STEPS 第 18 条（流水线 id gate-18），由 GATE_PIPELINE_STEPS 从注册表单一来源派生，' +
        '进入 gate:all 流水线与 CI unit-test 作业；步数口径由 pipelineStepCounts() 派生，不手抄魔数。',
      registries: [
        'scripts/ci/ciWorkflowPolicy.ts#GATE_STEPS',
        'scripts/ci/ciWorkflowPolicy.ts#GATE_PIPELINE_STEPS',
        'scripts/ci/ciWorkflowPolicy.ts#pipelineStepCounts',
      ],
      blockingAssertions: [
        'tests/unit/auditChainGateWiring.test.ts: GATE_STEPS.length===pipelineStepCounts().gates / GATE_PIPELINE_STEPS.length===pipelineStepCounts().planned',
        'tests/unit/authzBypassCiStep.test.ts: GATE_STEPS.length===pipelineStepCounts().gates',
        'tests/unit/envIsolation.test.ts: GATE_PIPELINE_STEPS.length===pipelineStepCounts().planned',
        'tests/unit/gateAll.test.ts: gate 步由 GATE_STEPS map 派生，编号 1..N 同源',
        'tests/unit/legacyApiPrefixGateStep.test.ts: ci.yml 内各 gate run 恰好 1 次且排在 test:unit 之前',
      ],
    },
    verdict: result.verdict,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// CLI
// ────────────────────────────────────────────────────────────────────────────

function parseCli(argv: readonly string[]): {
  check: boolean;
  jsonPath: string | null;
  injectDrift: string | null;
  debug: boolean;
} {
  let check = false;
  let jsonPath: string | null = null;
  let injectDrift: string | null = null;
  let debug = false;
  for (const arg of argv) {
    if (arg === '--check') check = true;
    else if (arg === '--debug') debug = true;
    else if (arg.startsWith('--json=')) jsonPath = arg.slice('--json='.length);
    else if (arg.startsWith('--inject-drift=')) injectDrift = arg.slice('--inject-drift='.length);
    else {
      console.error(`[profile-drift] 未知参数：${arg}`);
      process.exit(2);
    }
  }
  return { check, jsonPath, injectDrift, debug };
}

function renderSummary(evidence: DriftEvidence): string {
  const c = evidence.counts;
  const lines: string[] = [
    `[profile-drift] 契约行数=${evidence.contract.lines}｜前缀指纹=${evidence.contract.prefixSha256}｜冻结匹配=${evidence.contract.matchesFreeze}`,
    `[profile-drift] 前端键=${c.frontendKeys}｜契约键=${c.contractKeys}｜前端独有=${c.pairedOnlyFrontend}｜契约未引用=${c.onlyContract}｜已豁免=${c.exempted}｜扫描读取链=${c.scannedReads}`,
    `[profile-drift] 棘轮：基准 ${evidence.ratchet.baseline.count} 条 / 当前 ${evidence.ratchet.current.count} 条 → ${evidence.ratchet.verdict}`,
  ];
  for (const finding of evidence.findings) {
    lines.push(`[profile-drift] ${finding.red ? 'FAIL' : 'INFO'} ${finding.kind}｜${finding.key}｜${finding.detail}`);
  }
  if (evidence.reverseControl.injectedKey !== null) {
    lines.push(
      `[profile-drift] 反向对照：注入键=${evidence.reverseControl.injectedKey}｜observedRed=${evidence.reverseControl.observedRed}｜exit=${evidence.reverseControl.exitCode}`,
    );
  }
  lines.push(`[profile-drift] 结论：${evidence.verdict}`);
  return lines.join('\n');
}

function main(): void {
  const opts = parseCli(process.argv.slice(2));
  const evidence = runCheck({ injectDrift: opts.injectDrift ?? undefined, debug: opts.debug });

  console.log(renderSummary(evidence));

  if (opts.jsonPath !== null) {
    const abs = resolve(process.cwd(), opts.jsonPath);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
    console.log(`[profile-drift] 证据已写入：${abs}`);
  }

  // 显式 `--inject-drift` 走反向对照退出码（注入键判红 → 1）；正常 `--check`/`--json` 走主结论
  const exitCode =
    opts.injectDrift !== null
      ? evidence.reverseControl.exitCode
      : evidence.verdict === 'PASS'
        ? 0
        : 1;
  process.exit(exitCode);
}

if (import.meta.main) {
  main();
}
