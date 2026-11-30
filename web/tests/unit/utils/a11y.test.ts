/**
 * 健澜科技 jlmedaios - 无障碍属性集合工厂测试
 *
 * 覆盖 src/utils/a11y.tsx 导出的 clickableProps：
 * 为可点击静态元素（卡片 / 列表项 / 行等）生成 role、tabIndex 与键盘触发属性。
 * 纯内存确定性断言，不渲染组件、不挂载 DOM 监听。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';

import { clickableProps } from '@/utils/a11y';

function keyEvent(key: string, preventDefault: ReturnType<typeof vi.fn>) {
  return { key, preventDefault } as unknown as ReactKeyboardEvent<HTMLElement>;
}

describe('clickableProps - 可点击静态元素无障碍属性集合', () => {
  it('返回 role=button 且 tabIndex=0，可被键盘聚焦', () => {
    const handler = vi.fn();
    const props = clickableProps(handler);

    expect(props.role).toBe('button');
    expect(props.tabIndex).toBe(0);
  });

  it('onClick 透传同一 handler 引用', () => {
    const handler = vi.fn();
    const props = clickableProps(handler);

    expect(props.onClick).toBe(handler);
  });

  it('Enter 键触发 handler 并阻止默认行为', () => {
    const handler = vi.fn();
    const props = clickableProps(handler);
    const preventDefault = vi.fn();

    props.onKeyDown(keyEvent('Enter', preventDefault));

    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('空格键触发 handler 并阻止默认行为', () => {
    const handler = vi.fn();
    const props = clickableProps(handler);
    const preventDefault = vi.fn();

    props.onKeyDown(keyEvent(' ', preventDefault));

    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('其他按键不触发 handler，也不阻止默认行为', () => {
    const handler = vi.fn();
    const props = clickableProps(handler);
    const preventDefault = vi.fn();

    props.onKeyDown(keyEvent('Tab', preventDefault));

    expect(handler).not.toHaveBeenCalled();
    expect(preventDefault).not.toHaveBeenCalled();
  });
});
