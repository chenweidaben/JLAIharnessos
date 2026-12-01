/**
 * 健澜AI原生医院操作系统OS — 医学知识图谱纯内存属性图单测
 *
 * 覆盖 `src/knowledge-platform/graph/KnowledgeGraph.ts` 的内存邻接表逻辑：
 *  - 实体 upsert 去重合并（别名 / 编码 / 属性并集）、规范名与别名解析；
 *  - 关系去重建边、缺失端点守卫、同类型同端点权重取大；
 *  - 邻居按关系类型过滤、BFS 多跳扩展、BFS 最短路径；
 *  - 批量导入计数与类型聚合统计。
 *
 * 全部在内存 Map 上操作，不连接数据库、不发起网络请求；id 由 shortId 生成，
 * 断言不依赖具体 id 值，仅依赖解析、数量与结构。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import { KnowledgeGraph } from '@/knowledge-platform/graph/KnowledgeGraph.js';
import type { GraphEntity, SourceProvenance } from '@/knowledge-platform/types.js';

const provenance: SourceProvenance = {
  sourceId: 'probe-kg',
  sourceName: '单测图谱',
  license: 'internal',
  fetchedAt: '2026-12-01T00:00:00.000Z',
};

type EntityInput = Omit<GraphEntity, 'id' | 'provenance'> & { id?: string; provenance?: SourceProvenance };

function entityInput(name: string, type: GraphEntity['type'], extra: Partial<Omit<GraphEntity, 'id' | 'provenance'>> = {}): EntityInput {
  return { name, type, aliases: [], codes: {}, properties: {}, ...extra };
}

function newGraph(): KnowledgeGraph {
  return new KnowledgeGraph();
}

describe('KnowledgeGraph 实体管理', () => {
  it('空图统计实体 / 关系为 0，类型聚合为空', () => {
    const g = newGraph();
    expect(g.stats()).toEqual({ entities: 0, relations: 0, byType: {} });
  });

  it('upsertEntity 新增实体，规范名与别名均可解析，类型计入聚合', () => {
    const g = newGraph();
    const ent = g.upsertEntity(entityInput('高血压', 'disease', { aliases: ['原发性高血压'], codes: { icd10: 'I10' } }), provenance);

    expect(g.resolve('高血压')).toBe(ent.id);
    expect(g.resolve('原发性高血压')).toBe(ent.id);
    expect(g.resolve('疟疾')).toBeUndefined();
    expect(g.getEntity(ent.id)?.name).toBe('高血压');
    expect(g.stats()).toEqual({ entities: 1, relations: 0, byType: { disease: 1 } });
  });

  it('同名二次 upsert 合并别名 / 编码 / 属性，不重复建实体', () => {
    const g = newGraph();
    const first = g.upsertEntity(entityInput('高血压', 'disease', { aliases: ['原发性高血压'], codes: { icd10: 'I10' } }), provenance);
    g.upsertEntity(entityInput('高血压', 'disease', { aliases: ['血压高'], codes: { loinc: 'x' }, properties: { risk: 'high' } }), provenance);

    expect(g.entities.size).toBe(1);
    const merged = g.getEntity(first.id);
    expect(merged?.aliases).toEqual(['原发性高血压', '血压高']);
    expect(merged?.codes).toEqual({ icd10: 'I10', loinc: 'x' });
    expect(merged?.properties).toEqual({ risk: 'high' });
  });
});

describe('KnowledgeGraph 关系与邻接', () => {
  it('两端实体存在时建边；缺失端点返回 undefined', () => {
    const g = newGraph();
    const d = g.upsertEntity(entityInput('高血压', 'disease'), provenance);
    const s = g.upsertEntity(entityInput('头痛', 'symptom'), provenance);

    const rel = g.addRelation(d.id, s.id, 'has_symptom', provenance, 0.8);
    expect(rel?.type).toBe('has_symptom');
    expect(g.addRelation(d.id, 'no-such-id', 'treats', provenance)).toBeUndefined();
    expect(g.relations.size).toBe(1);
  });

  it('同源同类型同端点关系去重，权重取较大值', () => {
    const g = newGraph();
    const d = g.upsertEntity(entityInput('高血压', 'disease'), provenance);
    const s = g.upsertEntity(entityInput('头痛', 'symptom'), provenance);

    g.addRelation(d.id, s.id, 'has_symptom', provenance, 0.8);
    const dup = g.addRelation(d.id, s.id, 'has_symptom', provenance, 0.95);

    expect(g.relations.size).toBe(1);
    expect(dup?.weight).toBe(0.95);
  });

  it('neighbors 按关系类型过滤', () => {
    const g = newGraph();
    const d = g.upsertEntity(entityInput('高血压', 'disease'), provenance);
    const s = g.upsertEntity(entityInput('头痛', 'symptom'), provenance);
    const dr = g.upsertEntity(entityInput('氨氯地平', 'drug'), provenance);
    g.addRelation(d.id, s.id, 'has_symptom', provenance, 0.8);
    g.addRelation(dr.id, d.id, 'treats', provenance, 0.7);

    const all = g.neighbors(d.id).map((n) => n.entity.name);
    expect(all).toEqual(['头痛']);
    const filtered = g.neighbors(d.id, ['treats']).map((n) => n.entity.name);
    expect(filtered).toEqual([]);
  });
});

describe('KnowledgeGraph 图遍历', () => {
  it('expand 多跳返回邻居、深度与路径；未知名返回空', () => {
    const g = newGraph();
    const d = g.upsertEntity(entityInput('高血压', 'disease'), provenance);
    const s = g.upsertEntity(entityInput('头痛', 'symptom'), provenance);
    g.addRelation(d.id, s.id, 'has_symptom', provenance, 0.8);

    const out = g.expand('高血压', 1);
    expect(out).toHaveLength(1);
    expect(out[0].entity.name).toBe('头痛');
    expect(out[0].depth).toBe(1);
    expect(out[0].path).toEqual(['高血压', 'has_symptom', '头痛']);
    expect(g.expand('疟疾', 2)).toEqual([]);
  });

  it('shortestPath 可达时返回含两端实体的路径；不可达返回空', () => {
    const g = newGraph();
    const dr = g.upsertEntity(entityInput('氨氯地平', 'drug'), provenance);
    const d = g.upsertEntity(entityInput('高血压', 'disease'), provenance);
    const s = g.upsertEntity(entityInput('头痛', 'symptom'), provenance);
    g.addRelation(dr.id, d.id, 'treats', provenance, 0.7);
    g.addRelation(d.id, s.id, 'has_symptom', provenance, 0.8);

    const path = g.shortestPath('氨氯地平', '头痛');
    expect(path).toContain('氨氯地平');
    expect(path).toContain('头痛');
    expect(path.length).toBeGreaterThan(0);
    expect(g.shortestPath('头痛', '氨氯地平')).toEqual([]);
  });
});

describe('KnowledgeGraph 批量导入', () => {
  it('importPayload 批量导入实体与关系，返回计数并计入统计', () => {
    const g = newGraph();
    const imp = g.importPayload({
      sourceId: 'probe',
      entities: [
        { name: '糖尿病', type: 'disease' },
        { name: '多饮', type: 'symptom' },
      ],
      relations: [{ from: '糖尿病', to: '多饮', type: 'has_symptom' }],
      provenance,
    });

    expect(imp).toEqual({ entities: 2, relations: 1 });
    expect(g.stats()).toEqual({ entities: 2, relations: 1, byType: { disease: 1, symptom: 1 } });
  });
});
