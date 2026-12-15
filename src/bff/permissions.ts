/**
 * 健澜科技数智医院智能体 - BFF 业务权限码登记
 *
 * 与 docs/RADAR_FUSION_CONTRACT.md §4 对齐的影像 AI 权限码：
 *  - imaging:view          查看影像 AI 结果/目录/任务
 *  - imaging:ai:analyze   提交影像 AI 分析任务
 *  - imaging:ai:review    放射科医师复核签名（写审计留痕）
 *
 * 登记位置：本文件为 BFF 层权限码常量单一事实来源；
 * requirePermissionCode（middleware/auth.ts）按此校验。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

export const IMAGING_PERMISSIONS = {
  /** 查看影像 AI 结果 / 目录 / 任务列表 */
  VIEW: 'imaging:view',
  /** 提交影像 AI 分析任务 */
  ANALYZE: 'imaging:ai:analyze',
  /** 复核签名（写审计留痕） */
  REVIEW: 'imaging:ai:review',
} as const;

export type ImagingPermissionCode =
  (typeof IMAGING_PERMISSIONS)[keyof typeof IMAGING_PERMISSIONS];

/** 全部已登记的影像 AI 权限码（便于种子/自检遍历） */
export const ALL_IMAGING_PERMISSION_CODES: readonly string[] = Object.values(IMAGING_PERMISSIONS);

/* ===========================================================================
 * 住院 ADT 权限码（M1-A）
 *  - inpatient:view       查看床位图/在院列表/患者摘要
 *  - inpatient:admit      入院登记 + 床位分配
 *  - inpatient:manage     换床 / 转科
 *  - inpatient:discharge  出院并释放床位（须医师，护士不可）
 *  - inpatient:bed:manage 床位状态维护（空闲/维护/隔离）
 *
 * 重要：这些权限仅授予“真实登录的医护/管理员”，绝不授予 Agent 服务账号，
 *       AI 只能辅助、不得直接产生在院事务。
 * ========================================================================= */
export const INPATIENT_PERMISSIONS = {
  VIEW: 'inpatient:view',
  ADMIT: 'inpatient:admit',
  MANAGE: 'inpatient:manage',
  DISCHARGE: 'inpatient:discharge',
  BED_MANAGE: 'inpatient:bed:manage',
} as const;

/* ===========================================================================
 * 急诊权限码（M1-B1）
 *  - emergency:view          查看急诊分诊台/候诊/抢救/留观队列
 *  - emergency:triage        接诊 + 分诊分级（护士）
 *  - emergency:green_channel 启动/记录/关闭绿色通道
 *  - emergency:resuscitation 启动/记录/结束抢救
 *  - emergency:observation  开始/更新/结束留观
 *  - emergency:disposition   记录终末转归（医师）
 *
 * 重要：仅授予真实登录的急诊医护/管理员，绝不授予 Agent 服务账号；
 *       AI 仅辅助评分/建议、不自主分级。
 * ========================================================================= */
export const EMERGENCY_PERMISSIONS = {
  VIEW: 'emergency:view',
  TRIAGE: 'emergency:triage',
  GREEN_CHANNEL: 'emergency:green_channel',
  RESUSCITATION: 'emergency:resuscitation',
  OBSERVATION: 'emergency:observation',
  DISPOSITION: 'emergency:disposition',
} as const;

export type EmergencyPermissionCode =
  (typeof EMERGENCY_PERMISSIONS)[keyof typeof EMERGENCY_PERMISSIONS];

export type InpatientPermissionCode =
  (typeof INPATIENT_PERMISSIONS)[keyof typeof INPATIENT_PERMISSIONS];

/** 全部已登记的住院权限码（便于种子/自检遍历） */
export const ALL_INPATIENT_PERMISSION_CODES: readonly string[] =
  Object.values(INPATIENT_PERMISSIONS);

/* ===========================================================================
 * 住院在院诊疗日常权限码（M1-B2）
 *  - ward_round:write         医生查房记录创建 / 本人签名
 *  - ward_round:countersign   上级医师审签 / 退回查房记录（护士禁止）
 *  - nursing:record           护士护理记录单创建 / 本人签名
 *  - nursing:task             护理任务创建 / 执行（医师禁止执行）
 *  - inpatient_order:write       住院医嘱开具 / 停止（医师）
 *  - inpatient_order:review      住院医嘱审核 / 驳回（医师，护士禁止）
 *  - inpatient_order:administer  住院医嘱执行 / 双人核对（护士）
 *
 * 职责分离：读统一用 inpatient:view；写按医护角色分授，且聚合器再按角色强制。
 * ========================================================================= */
export const INPATIENT_CARE_PERMISSIONS = {
  ROUND_WRITE: 'ward_round:write',
  ROUND_COUNTERSIGN: 'ward_round:countersign',
  NURSING_RECORD: 'nursing:record',
  NURSING_TASK: 'nursing:task',
  ORDER_WRITE: 'inpatient_order:write',
  ORDER_REVIEW: 'inpatient_order:review',
  ORDER_ADMINISTER: 'inpatient_order:administer',
} as const;

export type InpatientCarePermissionCode =
  (typeof INPATIENT_CARE_PERMISSIONS)[keyof typeof INPATIENT_CARE_PERMISSIONS];

/** 全部已登记的在院诊疗日常权限码（便于自检遍历） */
export const ALL_INPATIENT_CARE_PERMISSION_CODES: readonly string[] =
  Object.values(INPATIENT_CARE_PERMISSIONS);

/* ===========================================================================
 * 药房调剂发药与库存联动权限码（M2-A）
 *  - pharmacy:view       药师查看待发药/待审方队列、发药记录
 *  - pharmacy:review     药师审方（处方 pending_review → approved/rejected）
 *  - pharmacy:dispense   药师调剂发药（扣库存 + 流水 + 发药记录，护士/医师禁止）
 *  - inventory:view      查看药品库存与库存流水（药师/护士）
 *  - cds:override        医师对 CDS block 的强制复核 override（留痕签名，药师不可单方）
 *
 * 职责分离：发药仅药师；CDS 临床 override 决策归医师；二者分别签名、哈希链留痕。
 * 重要：仅授予真实登录医护/管理员，绝不授予 Agent 服务账号，AI 仅辅助。
 * ========================================================================= */
export const PHARMACY_PERMISSIONS = {
  VIEW: 'pharmacy:view',
  REVIEW: 'pharmacy:review',
  DISPENSE: 'pharmacy:dispense',
  INVENTORY: 'inventory:view',
  CDS_OVERRIDE: 'cds:override',
} as const;

export type PharmacyPermissionCode =
  (typeof PHARMACY_PERMISSIONS)[keyof typeof PHARMACY_PERMISSIONS];

/** 全部已登记的药房权限码（便于自检遍历） */
export const ALL_PHARMACY_PERMISSION_CODES: readonly string[] =
  Object.values(PHARMACY_PERMISSIONS);

/* ===========================================================================
 * 移动护理 PDA 执行端权限码（M16-A）
 *  - mobile_nursing:execute  PDA 床旁扫码核对给药、体征采集、护理任务执行、
 *      评估量表、护理记录与交接班（护士为主，医师/管理员兜底）。
 *
 * 重要：仅授予真实登录医护/管理员，绝不授予 Agent 服务账号；AI 仅辅助评分/
 *      建议/语音录入，护士本人签名生效，给药须五重核对通过。
 * ========================================================================= */
export const MOBILE_NURSING_PERMISSIONS = {
  EXECUTE: 'mobile_nursing:execute',
} as const;

export type MobileNursingPermissionCode =
  (typeof MOBILE_NURSING_PERMISSIONS)[keyof typeof MOBILE_NURSING_PERMISSIONS];

/** 全部已登记的移动护理权限码（便于自检遍历） */
export const ALL_MOBILE_NURSING_PERMISSION_CODES: readonly string[] =
  Object.values(MOBILE_NURSING_PERMISSIONS);

/* ===========================================================================
 * 医生移动工作站权限码（M158-B，v4.x近期）
 *  - mobile_staff:home            移动端拉取工作台首页（待办/患者/通知）
 *  - mobile_staff:push_register   登记/续期设备推送令牌（仅通知触达）
 *
 * 医疗安全：仅读首页 + 登记令牌，不下发任何写操作；医嘱/病历写链路不变。
 * ========================================================================= */
export const MOBILE_STAFF_PERMISSIONS = {
  HOME: 'mobile_staff:home',
  PUSH_REGISTER: 'mobile_staff:push_register',
} as const;

export type MobileStaffPermissionCode =
  (typeof MOBILE_STAFF_PERMISSIONS)[keyof typeof MOBILE_STAFF_PERMISSIONS];

/** 全部已登记的医生移动工作站权限码（便于自检遍历） */
export const ALL_MOBILE_STAFF_PERMISSION_CODES: readonly string[] =
  Object.values(MOBILE_STAFF_PERMISSIONS);

/* ===========================================================================
 * 护理管理后台权限码（M16-B）
 *  - nursing_admin:schedule        排班发布调整 / 请假登记（护士长/护理部）
 *  - nursing_admin:indicator:view   NQI 敏感指标只读（全员护士/医师）
 *  - nursing_admin:indicator:enter 指标人工录入补全（护士长/护理部）
 *  - nursing_admin:indicator:audit 指标全院全量审计/上报（护理部/admin）
 *
 * DataScope：admin/护理部全量；普通护士/护士长按本病区科室过滤。
 * 排班为辅助建议、最终护士长确认；异常指标人工核实后方可上报。
 * ========================================================================= */
export const NURSING_ADMIN_PERMISSIONS = {
  SCHEDULE_VIEW: 'nursing_admin:schedule:view',
  SCHEDULE: 'nursing_admin:schedule',
  INDICATOR_VIEW: 'nursing_admin:indicator:view',
  INDICATOR_ENTER: 'nursing_admin:indicator:enter',
  INDICATOR_AUDIT: 'nursing_admin:indicator:audit',
} as const;

export type NursingAdminPermissionCode =
  (typeof NURSING_ADMIN_PERMISSIONS)[keyof typeof NURSING_ADMIN_PERMISSIONS];

/** 全部已登记的护理管理权限码（便于自检遍历） */
export const ALL_NURSING_ADMIN_PERMISSION_CODES: readonly string[] =
  Object.values(NURSING_ADMIN_PERMISSIONS);

/* ===========================================================================
 * 在线咨询智能体权限码（M86 consult-agent）
 *  - consult-agent:read    查看会话 / 历史消息 / 草稿 / 画像 / 规则快照 / 事件回放
 *  - consult-agent:write   创建会话 / 发送消息 / 语音转写 / 流式问诊 / 退出会话
 *  - consult-agent:audit   查看会话审计轨迹
 *
 * 医疗安全：AI 仅辅助健康科普与分诊参考，不替代执业医师 / 药师面诊与处方决策；
 * 诊断 / 处方草稿恒需执业医师复核，AI 不自主开具在院医嘱。
 * ========================================================================= */
export const CONSULT_AGENT_PERMISSIONS = {
  READ: 'consult-agent:read',
  WRITE: 'consult-agent:write',
  AUDIT: 'consult-agent:audit',
} as const;

export type ConsultAgentPermissionCode =
  (typeof CONSULT_AGENT_PERMISSIONS)[keyof typeof CONSULT_AGENT_PERMISSIONS];

/** 全部已登记的咨询智能体权限码（便于种子 / 自检遍历） */
export const ALL_CONSULT_AGENT_PERMISSION_CODES: readonly string[] =
  Object.values(CONSULT_AGENT_PERMISSIONS);

/* =========================================================================
 * 证据锚定缺口复核队列 + 缺口指标（S11）
 *
 *  - anchor_review:read      查看复核队列（分页 / 筛选 / 单条详情）
 *  - anchor_review:manage    认领 / 释放 / 复核 / 关闭 / 重开 / 批量取件
 *  - anchor_gap:metrics      查看缺口指标、日快照与 SLA 超期告警
 *
 * 医疗安全：队列动作只驱动「补证据 / 人工复核」作业，不改变医嘱、处方或质控结论；
 * 告警只走事件总线，对外通知需显式开启开关（默认关闭）。
 * ========================================================================= */
export const ANCHOR_REVIEW_PERMISSIONS = {
  READ: 'anchor_review:read',
  MANAGE: 'anchor_review:manage',
  METRICS: 'anchor_gap:metrics',
} as const;

export type AnchorReviewPermissionCode =
  (typeof ANCHOR_REVIEW_PERMISSIONS)[keyof typeof ANCHOR_REVIEW_PERMISSIONS];

/** 全部已登记的复核队列权限码（便于种子 / 自检遍历） */
export const ALL_ANCHOR_REVIEW_PERMISSION_CODES: readonly string[] =
  Object.values(ANCHOR_REVIEW_PERMISSIONS);

/* =========================================================================
 * 健康画像域权限码（S24-C2）
 *
 *  - patient_profile:read   查看患者维度只读派生画像快照
 *
 * 口径（与设计文档 §7 对齐）：
 *  - 临床角色**默认不含**该码（`PROFILE_READ_DEFAULT_ROLES` 为空），须显式授权；
 *  - 该码不参与 report 分组通配（资源名 `patient_profile` 不在任何分组域集合内），
 *    也**不接受 admin 角色直通** —— S44-C3 起该码已登记进 `PHI_EXPLICIT_ONLY_CODES`，
 *    admin 若未显式持有该码，`decidePermission` 返回 `{allowed:false, basis:'none'}`（403）；
 *  - 该码也不进 `ROLE_PERMISSIONS['admin']`：把码塞进角色映射等同于换壳直通，门禁
 *    `scripts/ci/healthProfilePhiAuthzAudit.ts` 会报红；
 *  - 唯一的 `decidePermission` 出口仍是单入口，角色门禁（`requireRole`）仍然零豁免。
 * ========================================================================= */
export const HEALTH_PROFILE_PERMISSIONS = {
  READ: 'patient_profile:read',
} as const;

export type HealthProfilePermissionCode =
  (typeof HEALTH_PROFILE_PERMISSIONS)[keyof typeof HEALTH_PROFILE_PERMISSIONS];

/** 全部已登记的健康画像权限码 */
export const ALL_HEALTH_PROFILE_PERMISSION_CODES: readonly string[] =
  Object.values(HEALTH_PROFILE_PERMISSIONS);

/** 默认自动授予该码的角色清单（**空**：临床角色默认不含，必须显式授权） */
export const PROFILE_READ_DEFAULT_ROLES: readonly string[] = [];
