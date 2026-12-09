/**
 * 健澜科技 jlmedaios - 登录用户视图映射
 *
 * 将 iam.users（+ user_roles）映射为前端 AuthUser 契约（web/src/types/auth.ts），
 * 并提供"角色 → 权限码"的规范 RBAC 映射。
 *
 * 说明：开源库的 iam.role_permissions 未预置映射，故角色的规范权限集合在此统一定义
 * （应用层策略）；院方生产部署可在 iam.role_permissions 中维护并改为以库为准。
 *
 * v5.0试点扩展（P0安全止血）：
 *  - nurse 收回 order:write / cds:override / inpatient:bed:manage（职责分离：医嘱开立与 CDS override 归医师，床位维护归护士长/科主任）
 *  - doctor 收回 agent:build / agent:publish（Agent 搭建与发布收归 admin）
 *  - 新增 cashier（收费员）与 dept_head（科主任）角色，补齐业务聚合层已引用但授权表缺失的角色
 *
 * v5.0试点扩展（P1权限码收敛）：
 *  - 新增 4 个报表分组码，把 V13 的 1500+ 个 xxx:read/write 明细码按业务域归并：
 *      report:clinical:read  临床报表（病历/医嘱/手术/护理/医技）
 *      report:admin:read     管理报表（人员/设备/运营概览）
 *      report:finance:read  财务报表（DRG/DIP/医保/成本）
 *      report:quality:read   质控报表（病历质量/不良事件/院感）
 *  - 角色授予矩阵：doctor/nurse/pharmacist/technician/ams_officer/dept_head → clinical+quality；
 *    finance/cashier → finance；admin → 全部 4 个；patient/researcher → 不授。
 *  - requirePermissionCode 在精确匹配失败后按"资源首段"通配命中分组码（见 middleware/auth.ts）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import type { User, UserRoleLink } from '@/db/repositories/userRepo';

/** 规范角色 → 权限码（对齐 iam.permissions.code，并兼容路由使用的 :view 码） */
export const ROLE_PERMISSIONS: Record<string, string[]> = {
  admin: [
    'system:admin', 'system:user:view', 'system:role:view', 'system:perm:manage',
    'system:audit:view', 'system:loginlog:view', 'system:config',
    'dashboard:view', 'patient:view', 'report:view',
    'medical_record:read', 'medical_record:write', 'medical_record:audit',
    'quality:rectify', 'quality:review',
    'front_page:read', 'front_page:code', 'front_page:audit',
    'billing:read', 'billing:charge', 'billing:refund',
    'patient_billing:view',
    'order:write', 'order:view', 'prescription:write', 'prescription:review',
    'lab:read', 'imaging:read', 'imaging:view',
    'agent:build', 'agent:publish', 'knowledge:manage', 'knowledge:read',
    'ai:chat:use', 'qc:view', 'ops:view',
    'inpatient:view', 'inpatient:admit', 'inpatient:manage',
    'inpatient:discharge', 'inpatient:bed:manage',
    'emergency:view', 'emergency:triage', 'emergency:green_channel',
    'emergency:resuscitation', 'emergency:observation', 'emergency:disposition',
    'emr:view', 'emr:write', 'emg:view',
    'ward_round:write', 'ward_round:countersign',
    'nursing:record', 'nursing:task', 'mobile_nursing:execute',
    'nursing_admin:schedule', 'nursing_admin:schedule:view', 'nursing_admin:indicator:view',
    'nursing_admin:indicator:enter', 'nursing_admin:indicator:audit',
    'inpatient_order:write', 'inpatient_order:review', 'inpatient_order:administer',
    'pharmacy:view', 'pharmacy:review', 'pharmacy:dispense',
    'inventory:view', 'cds:override',
    'surgery:view', 'surgery:schedule', 'surgery:precheck',
    'surgery:anesthesia', 'surgery:discharge',
    'blood:apply', 'blood:crossmatch', 'blood:dispense', 'blood:transfuse', 'blood:review',
    'blood:assess', 'blood:audit',
    'vte:read', 'vte:assess', 'vte:prevent', 'vte:execute', 'vte:audit',
    'nursing_risk:read', 'nursing_risk:assess', 'nursing_risk:execute',
    'med_admin:read', 'med_admin:execute', 'med_admin:doublecheck',
    'tube_care:read', 'tube_care:insert', 'tube_care:remove',
    'event_review:read', 'event_review:write', 'drg_budget:view',
    'nursing_io:read', 'nursing_io:write',
    'nutrition:screen', 'nutrition:view',
    'pain:assess', 'pain:view',
    'nurse_eval:view',
    'preop:assess', 'preop:view',
    'pacu:record', 'pacu:view',
    'postop_followup:view',
    'rehab_treatment:manage', 'rehab_treatment:view',
    'pain_clinic:manage', 'pain_clinic:view',
    'cga:assess', 'cga:view',
    'nutrition_consult:manage', 'nutrition_consult:view',
    'stopbang:assess', 'stopbang:view',
    'discharge_plan:manage', 'discharge_plan:view',
    'discharge_summary:write', 'discharge_summary:verify',
    'medical_archive:archive', 'medical_archive:seal',
    'medical_copy:review', 'medical_copy:complete',
    'admission_note:write', 'admission_note:verify',
    'progress_note:write', 'progress_note:sign',
    'consult:request', 'consult:respond',
    'consent:create', 'consent:sign',
    'order:cancel', 'order:execute',
    'followup_appt:book', 'followup_appt:view',
    'satisfaction:view',
    'satisfaction:notify',
    'mdt:request', 'mdt:view',
    'treatment_plan:manage', 'treatment_plan:view',
    'picc:maintain', 'picc:view',
    'cdi:review', 'cdi:view',
    'transfusion:report', 'transfusion:view',
    'sbar:create', 'sbar:view',
    'ed_obs:register', 'ed_obs:view',
    'infection_dash:submit', 'infection_dash:view',
    'am_dash:submit', 'am_dash:view',
    'workbench:view',
    'surgical_check:complete', 'surgical_check:view',
    'icu_sedation:assess', 'icu_sedation:view',
    'postpartum:assess', 'postpartum:view',
    'er_triage:assess', 'er_triage:view',
    'barthel:assess', 'barthel:view',
    'chronic:manage', 'chronic:view',
    'patient_chronic:view',
    'healthcheck:manage', 'healthcheck:view',
    'healthcheck:referral',
    'oncology:manage', 'oncology:view',
    'chemo:remind',
    'psych:screen', 'psych:view',
    'infection:report', 'infection:view',
    'vte:anticoagulate', 'vte:view',
    'cds:read', 'cds:override',
    'nurse_station:read',
    'schedule:manage', 'schedule:book',
    'report_push:manage', 'report:view_patient', 'notification:read', 'renewal:prescribe', 'renewal:pay', 'pharmacy:dispense', 'drg_budget:manage', 'drg_budget:view', 'inpatient_cost:view', 'drg_attribution:view', 'improvement_task:assign', 'improvement_task:handle', 'improvement_outcome:view',
    'dip:manage', 'dip:view',
    'payment_select:view', 'payment_select:adjust',
    'settlement_report:view',
    'settlement_analytics:view',
    'settlement_drilldown:view',
    'ams:read', 'ams:prescribe', 'ams:review', 'ams:approve', 'ams:audit',
    'pathway:read', 'pathway:manage', 'pathway:execute', 'pathway:audit',
    'lis:catalog', 'lis:request', 'lis:collect', 'lis:receive', 'lis:enter', 'lis:review', 'lis:publish',
    'ris:catalog', 'ris:request', 'ris:schedule', 'ris:perform', 'ris:report', 'ris:review', 'ris:publish',
    'lab:interpret:view', 'lab:interpret:sign',
    'imaging:interpret:view', 'imaging:interpret:sign',
    'appt:view', 'appt:confirm', 'appt:followup',
    'internet:practitioner', 'internet:practitioner:audit',
    'internet:consultation:audit',
    'internet:prescription:audit', 'internet:prescription:view',
    'internet:payment:refund', 'internet:invoice:view',
    'internet:delivery:create', 'internet:delivery:view', 'internet:report:view',
    'delegation:view',
    'satisfaction:view',
    'satisfaction:notify',
    'mdt:request', 'mdt:view',
    'treatment_plan:manage', 'treatment_plan:view',
    'picc:maintain', 'picc:view',
    'cdi:review', 'cdi:view',
    'transfusion:report', 'transfusion:view',
    'sbar:create', 'sbar:view',
    'ed_obs:register', 'ed_obs:view',
    'infection_dash:submit', 'infection_dash:view',
    'am_dash:submit', 'am_dash:view',
    'workbench:view',
    'surgical_check:complete', 'surgical_check:view', 'satisfaction:submit',
    'triage:use', 'triage:view',
    'referral:view', 'referral:manage', 'referral:accept',
    'research:read', 'research:write',
    'empi:read', 'empi:write',
    'data_warehouse:read', 'data_warehouse:admin',
    'data_governance:read', 'data_governance:admin',
    'medmuse:chat', 'medmuse:admin', 'medmuse:nurse', 'medmuse:pharmacist', 'medmuse:insurance', 'medmuse:patient',
    // S3：知识晋升（科室→医院）属高危组织记忆写操作，仅管理员授予
    'medmuse:knowledge:promote',
    'ai_note:generate', 'ai_note:review',
    'med_review:view', 'med_review:override',
    'ai_diagnosis:view', 'ai_pathway:view', 'ai_los_pred:view',
    'timeliness:view', 'timeliness:alert',
    'emr_assessment:view',
    'ai_note_qc:view',
    'ai_nursing_plan:view',
    'terminal_qc:view',
    'dept_cockpit:view',
    'drug_review:view',
    'emr_level5:view',
    'system:view',
    // v5.0试点扩展（P1权限码收敛）：管理员授予全部 4 个报表分组码
    'report:clinical:read', 'report:admin:read',
    'report:finance:read', 'report:quality:read',
  ],
  doctor: [
    'dashboard:view', 'patient:view',
    // v5.0试点扩展（P1权限码收敛）：临床岗位授予临床+质控分组码
    'report:clinical:read', 'report:quality:read',
    'medical_record:read', 'medical_record:write', 'medical_record:audit',
    'quality:rectify',
    'front_page:read', 'front_page:audit', 'billing:read',
    'order:write', 'order:view', 'prescription:write',
    'lab:read', 'imaging:read', 'imaging:view',
    'report:view', 'knowledge:manage', 'knowledge:read',
    'ai:chat:use',
    'inpatient:view', 'inpatient:admit', 'inpatient:manage',
    'inpatient:discharge', 'inpatient:bed:manage',
    'emergency:view', 'emergency:triage', 'emergency:green_channel',
    'emergency:resuscitation', 'emergency:observation', 'emergency:disposition',
    'emr:view', 'emr:write', 'emg:view',
    'ward_round:write', 'ward_round:countersign',
    'mobile_nursing:execute',
    'nursing_admin:schedule:view', 'nursing_admin:indicator:view',
    'inpatient_order:write', 'inpatient_order:review',
    'cds:override',
    'surgery:view', 'surgery:anesthesia', 'surgery:discharge',
    'blood:apply', 'blood:assess',
    'vte:read', 'vte:assess', 'vte:prevent',
    'nursing_risk:read', 'nursing_risk:assess',
    'med_admin:read', 'med_admin:doublecheck',
    'tube_care:read',
    'event_review:read', 'event_review:write',
    'nursing_io:read', 'nursing_io:write',
    'nutrition:screen', 'nutrition:view',
    'pain:assess', 'pain:view',
    'nurse_eval:view',
    'preop:assess', 'preop:view',
    'pacu:record', 'pacu:view',
    'postop_followup:view',
    'rehab_treatment:manage', 'rehab_treatment:view',
    'pain_clinic:manage', 'pain_clinic:view',
    'cga:assess', 'cga:view',
    'nutrition_consult:manage', 'nutrition_consult:view',
    'stopbang:assess', 'stopbang:view',
    'discharge_plan:manage', 'discharge_plan:view',
    'discharge_summary:write',
    'medical_archive:archive',
    'admission_note:write',
    'progress_note:write',
    'consult:request', 'consult:respond',
    'consent:create',
    'order:cancel', 'order:execute',
    'followup_appt:book', 'followup_appt:view',
    'satisfaction:view',
    'satisfaction:notify',
    'mdt:request', 'mdt:view',
    'treatment_plan:manage', 'treatment_plan:view',
    'picc:maintain', 'picc:view',
    'cdi:review', 'cdi:view',
    'transfusion:report', 'transfusion:view',
    'sbar:create', 'sbar:view',
    'ed_obs:register', 'ed_obs:view',
    'infection_dash:submit', 'infection_dash:view',
    'am_dash:submit', 'am_dash:view',
    'workbench:view',
    'surgical_check:complete', 'surgical_check:view',
    'icu_sedation:assess', 'icu_sedation:view',
    'postpartum:assess', 'postpartum:view',
    'er_triage:assess', 'er_triage:view',
    'barthel:assess', 'barthel:view',
    'chronic:manage', 'chronic:view',
    'patient_chronic:view',
    'healthcheck:manage', 'healthcheck:view',
    'healthcheck:referral',
    'oncology:manage', 'oncology:view',
    'chemo:remind',
    'psych:screen', 'psych:view',
    'infection:report', 'infection:view',
    'vte:anticoagulate', 'vte:view',
    'cds:read', 'cds:override',
    'nurse_station:read',
    'schedule:manage', 'schedule:book',
    'report_push:manage', 'report:view_patient', 'notification:read', 'renewal:prescribe', 'drg_budget:view',
    'ams:read', 'ams:prescribe',
    'pathway:read', 'pathway:manage', 'pathway:execute',
    'lis:request',
    'ris:request',
    'lab:interpret:view', 'lab:interpret:sign',
    'imaging:interpret:view', 'imaging:interpret:sign',
    'appt:view', 'appt:confirm', 'appt:followup',
    'internet:consultation', 'internet:consultation:audit', 'internet:prescription',
    'internet:delivery:view', 'internet:report:view',
    'delegation:view',
    'satisfaction:view',
    'satisfaction:notify',
    'mdt:request', 'mdt:view',
    'treatment_plan:manage', 'treatment_plan:view',
    'picc:maintain', 'picc:view',
    'cdi:review', 'cdi:view',
    'transfusion:report', 'transfusion:view',
    'sbar:create', 'sbar:view',
    'ed_obs:register', 'ed_obs:view',
    'infection_dash:submit', 'infection_dash:view',
    'am_dash:submit', 'am_dash:view',
    'workbench:view',
    'surgical_check:complete', 'surgical_check:view', 'satisfaction:submit',
    'triage:use', 'triage:view',
    'referral:view', 'referral:manage', 'referral:accept',
    'research:read', 'research:write',
    'empi:read',
    'data_warehouse:read',
    'data_governance:read',
    'medmuse:chat',
    'ai_note:generate', 'ai_note:review',
    'med_review:view', 'med_review:override',
    'ai_diagnosis:view', 'ai_pathway:view', 'ai_los_pred:view',
    'timeliness:view', 'timeliness:alert',
    'emr_assessment:view',
    'ai_note_qc:view',
    'ai_nursing_plan:view',
    'terminal_qc:view',
    'dept_cockpit:view',
    'drug_review:view',
    'emr_level5:view',
  ],
  pharmacist: [
    'dashboard:view', 'patient:view',
    // v5.0试点扩展（P1权限码收敛）：药师授予临床+质控分组码
    'report:clinical:read', 'report:quality:read',
    'prescription:review', 'prescription:write',
    'medical_record:read', 'lab:read', 'report:view',
    'pharmacy:view', 'pharmacy:review', 'pharmacy:dispense', 'inventory:view',
    'billing:read', 'knowledge:read',
    'ams:read', 'ams:review',
    'pathway:read',
    'internet:prescription:audit', 'internet:prescription:view',
    'internet:payment:refund', 'internet:invoice:view',
    'internet:delivery:create', 'internet:delivery:fulfill', 'internet:delivery:view',
    'medmuse:chat', 'medmuse:pharmacist',
  ],
  nurse: [
    'dashboard:view', 'patient:view',
    // v5.0试点扩展（P1权限码收敛）：护理岗位授予临床+质控分组码
    'report:clinical:read', 'report:quality:read',
    'medical_record:read', 'lab:read', 'order:view', 'emg:view',
    'inpatient:view', 'inpatient:admit', 'inpatient:manage',
    'emergency:view', 'emergency:triage', 'emergency:green_channel',
    'emergency:resuscitation', 'emergency:observation',
    'nursing:record', 'nursing:task', 'inpatient_order:administer',
    'mobile_nursing:execute',
    'nursing_admin:schedule', 'nursing_admin:schedule:view', 'nursing_admin:indicator:view', 'nursing_admin:indicator:enter',
    'blood:transfuse',
    'vte:read', 'vte:execute',
    'nursing_risk:read', 'nursing_risk:execute',
    'med_admin:read', 'med_admin:execute', 'med_admin:doublecheck',
    'tube_care:read', 'tube_care:insert', 'tube_care:remove',
    'event_review:read', 'event_review:write', 'drg_budget:view',
    'nursing_io:read', 'nursing_io:write',
    'nutrition:screen', 'nutrition:view',
    'pain:assess', 'pain:view',
    'nurse_eval:view',
    'preop:assess', 'preop:view',
    'pacu:record', 'pacu:view',
    'postop_followup:view',
    'rehab_treatment:manage', 'rehab_treatment:view',
    'pain_clinic:manage', 'pain_clinic:view',
    'cga:assess', 'cga:view',
    'nutrition_consult:manage', 'nutrition_consult:view',
    'stopbang:assess', 'stopbang:view',
    'discharge_plan:manage', 'discharge_plan:view',
    'followup_appt:book', 'followup_appt:view',
    'satisfaction:view',
    'satisfaction:notify',
    'mdt:request', 'mdt:view',
    'treatment_plan:manage', 'treatment_plan:view',
    'picc:maintain', 'picc:view',
    'cdi:review', 'cdi:view',
    'transfusion:report', 'transfusion:view',
    'sbar:create', 'sbar:view',
    'ed_obs:register', 'ed_obs:view',
    'infection_dash:submit', 'infection_dash:view',
    'am_dash:submit', 'am_dash:view',
    'workbench:view',
    'surgical_check:complete', 'surgical_check:view',
    'icu_sedation:assess', 'icu_sedation:view',
    'postpartum:assess', 'postpartum:view',
    'er_triage:assess', 'er_triage:view',
    'barthel:assess', 'barthel:view',
    'chronic:manage', 'chronic:view',
    'patient_chronic:view',
    'healthcheck:manage', 'healthcheck:view',
    'healthcheck:referral',
    'oncology:manage', 'oncology:view',
    'chemo:remind',
    'psych:screen', 'psych:view',
    'infection:report', 'infection:view',
    'vte:anticoagulate', 'vte:view',
    'cds:read',
    'nurse_station:read',
    'schedule:book',
    'report:view_patient',
    'ams:read',
    'pathway:read', 'pathway:execute',
    'lis:collect',
    'inventory:view', 'billing:read', 'knowledge:read',
    'delegation:view',
    'satisfaction:view',
    'satisfaction:notify',
    'mdt:request', 'mdt:view',
    'treatment_plan:manage', 'treatment_plan:view',
    'picc:maintain', 'picc:view',
    'cdi:review', 'cdi:view',
    'transfusion:report', 'transfusion:view',
    'sbar:create', 'sbar:view',
    'ed_obs:register', 'ed_obs:view',
    'infection_dash:submit', 'infection_dash:view',
    'am_dash:submit', 'am_dash:view',
    'workbench:view',
    'surgical_check:complete', 'surgical_check:view', 'satisfaction:submit',
    'triage:use', 'triage:view',
    'referral:view',
    'medmuse:chat', 'medmuse:nurse',
    'med_review:view', 'timeliness:view',
  ],
  technician: [
    // v5.0试点扩展（P1权限码收敛）：技师授予临床+质控分组码
    'dashboard:view',
    'report:clinical:read', 'report:quality:read',
    'lab:read', 'imaging:read', 'medical_record:write', 'knowledge:read',
    'blood:crossmatch', 'blood:dispense', 'blood:assess', 'blood:audit',
    'vte:read',
    'ams:read',
    'pathway:read',
    'lis:catalog', 'lis:receive', 'lis:enter', 'lis:review', 'lis:publish',
    'ris:schedule', 'ris:perform', 'ris:report', 'ris:review', 'ris:publish',
    'imaging:interpret:view', 'imaging:interpret:sign', 'medmuse:chat'],
  // v5.0试点扩展（P1权限码收敛）：抗菌药物管理专员授予临床+质控分组码
  ams_officer: ['dashboard:view', 'patient:view',
    'report:clinical:read', 'report:quality:read',
    'ams:read', 'ams:approve', 'ams:audit', 'medmuse:chat'],
  researcher: ['dashboard:view', 'medical_record:read', 'lab:read', 'report:view', 'knowledge:read', 'medmuse:chat'],
  patient: ['patient_portal:view', 'patient_billing:view', 'satisfaction:view',
    'notification:read', 'renewal:pay', 'medmuse:patient'],
  // v5.0试点扩展（P1权限码收敛）：财务/医保授予财务分组码
  finance: ['dashboard:view',
    'report:finance:read',
    'drg_budget:view', 'dip:view', 'billing:read',
    'medmuse:chat', 'medmuse:insurance'],
  // v5.0试点扩展（P0安全止血）：收费员——门诊/住院收费、退费、票据与结算只读
  // v5.0试点扩展（P1权限码收敛）：收费员授予财务分组码
  cashier: [
    'dashboard:view',
    'report:finance:read',
    'patient_billing:read', 'patient_billing:write', 'patient_billing:refund',
    'patient_billing:report', 'fee:audit:view', 'settlement:view',
    'medmuse:chat',
  ],
};

// v5.0试点扩展（P0安全止血）：科主任——继承医生全部临床权限，叠加科室管理与科室质量审批。
// 通过展开 doctor 列表构造，避免与 doctor 权限漂移；新增权限时 doctor 列表更新即自动同步。
ROLE_PERMISSIONS.dept_head = Array.from(
  new Set([
    ...(ROLE_PERMISSIONS.doctor ?? []),
    'dept:manage', 'quality:dept:view', 'quality:dept:approve',
  ]),
);

/** 科室名 → 科室编码（缺省退化为拼音无关的固定码） */
const DEPT_CODE_MAP: Record<string, string> = {
  心血管内科: 'cardiology',
  呼吸内科: 'respiratory',
  消化内科: 'gastroenterology',
  内分泌科: 'endocrinology',
  神经内科: 'neurology',
  急诊科: 'emergency',
  药学部: 'pharmacy',
  护理部: 'nursing',
  放射科: 'radiology',
  检验科: 'laboratory',
};

/** iam 角色 + 职称 → 前端 RoleCode */
function toRoleCode(role: string, title: string | null): string {
  if (role === 'pharmacist') return 'pharmacist';
  if (role === 'nurse') return 'nurse';
  if (role === 'technician') return 'technician';
  if (role === 'admin') return 'system_admin';
  if (role === 'patient') return 'patient';
  if (role === 'researcher') return 'researcher';
  // v5.0试点扩展（P0安全止血）
  if (role === 'cashier') return 'cashier';
  if (role === 'dept_head') return 'dept_head';
  if (role === 'doctor') {
    if (title?.includes('主任') && !title.includes('副')) return 'chief_physician';
    if (title?.includes('副主任')) return 'associate_chief';
    if (title?.includes('主治')) return 'attending';
    if (title?.includes('住院')) return 'resident';
    return 'attending';
  }
  return 'visitor';
}

type FrontDataScope = 'all' | 'dept' | 'group' | 'self';

function mapDataScope(scope: UserRoleLink['dataScope']): FrontDataScope {
  if (scope === 'self') return 'self';
  if (scope === 'department') return 'dept';
  return 'all';
}

/** 角色字典（用于前端 roles 展示） */
function buildRoleView(roleCode: string, dataScope: FrontDataScope, permissions: string[]) {
  const nameMap: Record<string, string> = {
    doctor: '医生', pharmacist: '药师', nurse: '护士', technician: '技师',
    admin: '管理员', researcher: '科研人员', patient: '患者',
    ams_officer: '抗菌药物管理专员', finance: '财务/医保',
    // v5.0试点扩展（P0安全止血）
    cashier: '收费员', dept_head: '科主任',
  };
  const frontCode = toRoleCode(roleCode, null);
  return {
    id: `role_${roleCode}`,
    code: frontCode,
    name: nameMap[roleCode] ?? roleCode,
    description: nameMap[roleCode] ?? roleCode,
    level: roleCode === 'admin' ? 'system' : 'dept',
    dataScope,
    status: 'enabled',
    userCount: 0,
    permissionCount: permissions.length,
    permissionCodes: permissions,
    createdAt: new Date().toISOString(),
    createdBy: 'system',
  };
}

export interface AuthView {
  id: string;
  username: string;
  realName: string;
  employeeNo: string;
  gender: 'male' | 'female' | 'unknown';
  deptCode: string;
  deptName: string;
  title: string;
  phone: string;
  email: string;
  status: 'active' | 'off' | 'leave' | 'disabled';
  roles: ReturnType<typeof buildRoleView>[];
  roleCodes: string[];
  /** 原始 iam 角色码（doctor/pharmacist/admin…），用于 JWT roles 与后端角色判定 */
  rawRoles: string[];
  permissions: string[];
  dataScope: FrontDataScope;
  lastLoginAt?: string;
  createdAt?: string;
}

/** 构造前端 AuthUser 视图 */
export function buildAuthView(user: User, links: UserRoleLink[]): AuthView {
  const deptName = user.department ?? '未分配科室';
  const deptCode = DEPT_CODE_MAP[deptName] ?? 'dept';

  // 角色：优先 user_roles；缺失时回落到 users.role
  const rawRoles = links.length > 0 ? links.map((l) => l.roleCode) : [user.role];
  const dataScope: FrontDataScope =
    links.length > 0 ? mapDataScope(links[0].dataScope) : user.role === 'admin' ? 'all' : 'dept';

  const roleCodes = rawRoles.map((r) => toRoleCode(r, user.title));
  const permissions = Array.from(
    new Set(rawRoles.flatMap((r) => ROLE_PERMISSIONS[r] ?? [])),
  );

  const roles = rawRoles.map((r) =>
    buildRoleView(r, dataScope, ROLE_PERMISSIONS[r] ?? []),
  );

  return {
    id: user.id,
    username: user.username,
    realName: user.name,
    employeeNo: user.employeeNo ?? `EMP${user.id.slice(0, 8)}`,
    gender: 'unknown',
    deptCode,
    deptName,
    title: user.title ?? '',
    phone: '',
    email: '',
    status: user.status === 'active' ? 'active' : 'disabled',
    roles,
    roleCodes,
    rawRoles,
    permissions,
    dataScope,
    lastLoginAt: user.lastLoginAt ?? undefined,
    createdAt: user.createdAt,
  };
}


















