/**
 * 健澜科技 jlmedaios - 医生站工作台 API 契约校验测试（M674）
 *
 * 背景：后端 /doctor/workbench 当前返回的是管理员看板结构
 * （openTasksCount / summary / departmentKpis），而本页需要
 * { doctor, dept, todo[] }。两者同路径不同语义，HTTP 200 不代表契约匹配——
 * 此前前端只按 HTTP 状态兜底，导致页面读到 undefined.todo.length 整页崩溃。
 *
 * 本测试锁定：形状不匹配时必须降级到演示待办，绝不把异构结构当真数据渲染。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const get = vi.fn();

vi.mock('@/services/request', () => ({
  get: (...args: unknown[]) => get(...args),
}));

import { fetchDoctorWorkbench } from '@/services/api/doctorWorkbenchM674';

beforeEach(() => vi.clearAllMocks());

describe('fetchDoctorWorkbench - 响应契约校验', () => {
  it('契约匹配时返回真实数据（demo=false）', async () => {
    get.mockResolvedValueOnce({
      doctor: '陈主任',
      dept: '心血管内科',
      todo: [
        {
          id: 'T-1',
          kind: 'orders_review',
          title: '新医嘱审核',
          patientId: 'P10005',
          dueAt: '今日 11:00 前',
          urgent: true,
        },
      ],
    });

    const r = await fetchDoctorWorkbench();
    expect(get).toHaveBeenCalledWith('/doctor/workbench');
    expect(r.demo).toBe(false);
    expect(r.data.doctor).toBe('陈主任');
    expect(r.data.todo).toHaveLength(1);
  });

  it('契约不匹配（管理员看板结构）时降级为演示数据，不崩', async () => {
    get.mockResolvedValueOnce({
      openTasksCount: 0,
      unreadNotifications: 0,
      activeObservations: 0,
      pendingPlans: 0,
      departmentKpis: [],
      summary: { urgentAlerts: 0, followupsToday: 0, kpis: 0 },
    });

    const r = await fetchDoctorWorkbench();
    expect(r.demo).toBe(true);
    expect(r.data.doctor).toBe('王主任');
    expect(Array.isArray(r.data.todo)).toBe(true);
    expect(r.data.todo.length).toBeGreaterThan(0);
  });

  it('todo 缺失时降级为演示数据', async () => {
    get.mockResolvedValueOnce({ doctor: '陈主任', dept: '心血管内科' });
    const r = await fetchDoctorWorkbench();
    expect(r.demo).toBe(true);
    expect(Array.isArray(r.data.todo)).toBe(true);
  });

  it('todo 非数组时降级为演示数据', async () => {
    get.mockResolvedValueOnce({ doctor: '陈主任', dept: '心血管内科', todo: null });
    const r = await fetchDoctorWorkbench();
    expect(r.demo).toBe(true);
  });

  it('响应为 null 时降级为演示数据', async () => {
    get.mockResolvedValueOnce(null);
    const r = await fetchDoctorWorkbench();
    expect(r.demo).toBe(true);
    expect(r.data.todo.length).toBeGreaterThan(0);
  });

  it('HTTP 异常时降级为演示数据', async () => {
    get.mockRejectedValueOnce(new Error('network down'));
    const r = await fetchDoctorWorkbench();
    expect(r.demo).toBe(true);
    expect(r.data.todo.length).toBeGreaterThan(0);
  });

  it('降级数据自带合法 kind，保证渲染不因 TODO_KIND_META 缺键崩溃', async () => {
    get.mockRejectedValueOnce(new Error('down'));
    const r = await fetchDoctorWorkbench();
    const kinds = ['orders_review', 'notes_write', 'lab_review', 'rounds'];
    for (const item of r.data.todo) {
      expect(kinds).toContain(item.kind);
    }
  });
});
