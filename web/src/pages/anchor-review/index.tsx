/**
 * 健澜科技 jlmedaios - S11 证据锚定缺口复核页（/anchor-review）
 *
 * 薄壳页面：真正的看板组件在 `@/components/medicalQc/AnchorReviewBoard`，
 * 便于组件级测试与其它页面（如质控工作台）复用。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import AnchorReviewBoard from '@/components/medicalQc/AnchorReviewBoard';

export default function AnchorReviewPage() {
  return <AnchorReviewBoard />;
}
