/**
 * 健澜科技数智医院智能体
 * Copyright (c) 2026 杭州健澜科技有限公司. All Rights Reserved.
 *
 * 页面容器：标题 / 描述 / 操作区
 */
import type { ReactNode } from 'react';

interface PageContainerProps {
  title: string;
  description?: string;
  extra?: ReactNode;
  children: ReactNode;
}

export default function PageContainer({ title, description, extra, children }: PageContainerProps) {
  return (
    <div className="animate-fade-in">
      <div className="mb-4 flex items-center justify-between gap-4">
        <div className="min-w-0">
          <h2
            className="m-0 text-lg font-semibold leading-7"
            style={{ color: 'var(--jl-primary-dark)' }}
          >
            {title}
          </h2>
          {description && (
            <p className="mt-1 mb-0 text-sm leading-6 text-ink-secondary">{description}</p>
          )}
        </div>
        {extra && <div className="flex shrink-0 items-center gap-2">{extra}</div>}
      </div>
      {children}
    </div>
  );
}
