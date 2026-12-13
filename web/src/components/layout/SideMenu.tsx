/**
 * 健澜科技数智医院智能体
 * Copyright (c) 2026 杭州健澜科技有限公司. All Rights Reserved.
 *
 * 侧边栏菜单：导航 + 菜单级权限过滤（RBAC）
 *
 * 医疗合规：菜单仅展示当前登录角色有权访问的功能，遵循最小权限原则；
 * 路由级仍由 RequirePermission 二次拦截，菜单过滤只负责“不展示无权限入口”，
 * 不能替代路由守卫（用户仍可能直接输入 URL）。
 *
 * v5.0试点扩展（P1权限码收敛）：报表类菜单项 perm 统一收敛到 4 个分组码
 * （report:clinical/admin/finance/quality:read），与后端 ROLE_PERMISSIONS 对齐。
 */
import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { Menu } from 'antd';
import type { MenuProps } from 'antd';
import {
  DashboardOutlined,
  TeamOutlined,
  RobotOutlined,
  AlertOutlined,
  HeartOutlined,
  SafetyCertificateOutlined,
  ApartmentOutlined,
  SettingOutlined,
  ScheduleOutlined,
  MedicineBoxOutlined,
  BuildOutlined,
  ThunderboltOutlined,
  SolutionOutlined,
  ShopOutlined,
  AuditOutlined,
  AudioOutlined,
  FolderOpenOutlined,
  ExperimentOutlined,
  IdcardOutlined,
  DatabaseOutlined,
  MoneyCollectOutlined,
  CreditCardOutlined,
  CalendarOutlined,
  GlobalOutlined,
  MessageOutlined,
  CarOutlined,
  FileSearchOutlined,
  SmileOutlined,
  CustomerServiceOutlined,
  SwapOutlined,
  BookOutlined,
  KeyOutlined,
  FundOutlined,
} from '@ant-design/icons';
import { useLocation, useNavigate } from 'react-router-dom';

import { useAuthStore } from '@/store/authStore';

type AntdMenuItem = Required<MenuProps>['items'][number];

/** 内部导航项：perm 为可见所需权限码，数组表示“满足其一即可”（OR） */
interface NavItem {
  key: string;
  icon?: ReactNode;
  label: string;
  perm?: string | string[];
  children?: NavItem[];
}

const navItems: NavItem[] = [
  { key: '/dashboard', icon: <DashboardOutlined />, label: '工作台', perm: 'dashboard:view' },
  { key: '/patients', icon: <TeamOutlined />, label: '患者管理', perm: 'patient:view' },
  // S28-C2：健康画像只读页入口（单一权限码 patient_profile:read，无码整项隐藏）
  { key: '/patient-profile', icon: <IdcardOutlined />, label: '健康画像', perm: 'patient_profile:read' },
  {
    key: '/imaging/ai/report',
    icon: <RobotOutlined />,
    label: 'AI 辅诊',
    perm: 'imaging:view',
  },
  {
    key: '/interpret',
    icon: <RobotOutlined />,
    label: 'AI 智能解读',
    perm: 'lab:interpret:view',
  },
  { key: '/outpatient', icon: <ScheduleOutlined />, label: '门诊问诊', perm: 'emr:view' },
  {
    key: '/ward',
    icon: <MedicineBoxOutlined />,
    label: '住院查房',
    // 医生（病历/医嘱）与护士（急诊护理权限作为临床护理标识）均需进入
    perm: ['emr:view', 'order:view', 'emg:view'],
  },
  { key: '/agent', icon: <RobotOutlined />, label: 'AI 问诊', perm: 'ai:chat:use' },
  {
    key: '/builder/market',
    icon: <BuildOutlined />,
    label: '智能体工厂',
    perm: ['ai:chat:use', 'system:config'],
  },
  {
    key: '/agent-runtime',
    icon: <ThunderboltOutlined />,
    label: '智能体运行台',
    perm: ['ai:chat:use', 'system:config'],
  },
  {
    key: '/human-tasks',
    icon: <SolutionOutlined />,
    label: '人工工单中心',
    perm: ['ai:chat:use', 'system:config'],
  },
  {
    key: 'grp-medmuse',
    icon: <RobotOutlined />,
    label: 'MEDMUSE 智能体',
    children: [
      { key: '/medmuse/dept-cockpit', label: '科主任驾驶舱', perm: 'dept_cockpit:view' },
      // 路由未挂 RequirePermission，登录即可见，菜单不设 perm
      { key: '/medmuse/approvals', label: '审批中心' },
    ],
  },
  { key: '/emergency', icon: <HeartOutlined />, label: '急诊分诊', perm: 'emg:view' },
  { key: '/pharmacy', icon: <ShopOutlined />, label: '药房发药', perm: 'pharmacy:view' },
  { key: '/medical-qc', icon: <AuditOutlined />, label: '病历质控', perm: 'report:quality:read' },
  { key: '/voice-medical', icon: <AudioOutlined />, label: '语音病历', perm: 'medical_record:read' },
  { key: '/front-page', icon: <FolderOpenOutlined />, label: '病案首页', perm: 'front_page:read' },
  {
    key: 'grp-emr',
    icon: <FileSearchOutlined />,
    label: 'EMR 文书质控',
    children: [
      { key: '/emr/terminal-qc', label: '终末质控', perm: 'report:quality:read' },
      { key: '/emr/drug-review', label: '合理用药', perm: 'report:quality:read' },
      { key: '/emr/level5', label: '五级评审', perm: 'report:quality:read' },
    ],
  },
  { key: '/research', icon: <ExperimentOutlined />, label: '科研队列', perm: 'research:read' },
  { key: '/empi', icon: <IdcardOutlined />, label: '患者主索引', perm: 'empi:read' },
  { key: '/data-warehouse', icon: <DatabaseOutlined />, label: '数据湖仓', perm: 'data_warehouse:read' },
  { key: '/data-governance', icon: <SafetyCertificateOutlined />, label: '数据治理', perm: 'data_governance:read' },
  { key: '/sessions', icon: <KeyOutlined />, label: '会话管理', perm: 'system:config' },
  { key: '/billing', icon: <MoneyCollectOutlined />, label: '收费结算', perm: 'billing:read' },
  { key: '/rehab-treatment', icon: <FundOutlined />, label: '康复治疗', perm: 'rehab_treatment:view' },
  { key: '/pain-clinic', icon: <AlertOutlined />, label: '疼痛门诊', perm: 'pain_clinic:view' },
  { key: '/cga', icon: <HeartOutlined />, label: '老年评估', perm: 'cga:view' },
  { key: '/nutrition-consults', icon: <MedicineBoxOutlined />, label: '营养会诊', perm: 'nutrition_consult:view' },
  { key: '/stopbang', icon: <MedicineBoxOutlined />, label: '睡眠筛查', perm: 'stopbang:view' },
  { key: '/discharge-plan', icon: <MedicineBoxOutlined />, label: '出院计划', perm: 'discharge_plan:view' },
  { key: '/followup-appointment', icon: <MedicineBoxOutlined />, label: '复诊预约', perm: 'followup_appt:view' },
  { key: '/satisfaction-survey', icon: <MedicineBoxOutlined />, label: '满意度调查', perm: 'satisfaction:view' },
  { key: '/satisfaction-reminder', icon: <MedicineBoxOutlined />, label: '满意度提醒', perm: 'satisfaction:notify' },
  { key: '/mdt-consult', icon: <MedicineBoxOutlined />, label: 'MDT 会诊', perm: 'mdt:view' },
  { key: '/mdt-treatment-plan', icon: <MedicineBoxOutlined />, label: 'MDT 治疗方案', perm: 'treatment_plan:view' },
  { key: '/picc-maintenance', icon: <MedicineBoxOutlined />, label: 'PICC 维护', perm: 'picc:view' },
  { key: '/cdi-review', icon: <MedicineBoxOutlined />, label: '用药审查', perm: 'cdi:view' },
  { key: '/transfusion-reaction', icon: <MedicineBoxOutlined />, label: '输血反应', perm: 'transfusion:view' },
  { key: '/sbar-handoff', icon: <MedicineBoxOutlined />, label: '转运交接', perm: 'sbar:view' },
  { key: '/ed-observation', icon: <MedicineBoxOutlined />, label: '急诊留观', perm: 'ed_obs:view' },
  { key: '/infection-dashboard', icon: <MedicineBoxOutlined />, label: '院感看板', perm: 'infection_dash:view' },
  { key: '/am-dashboard', icon: <MedicineBoxOutlined />, label: '药事看板', perm: 'am_dash:view' },
  { key: '/doctor-workbench', icon: <MedicineBoxOutlined />, label: '医生工作台', perm: 'workbench:view' },
  { key: '/patient-portal', icon: <MedicineBoxOutlined />, label: '患者首页', perm: 'patient_portal:view' },
  { key: '/surgical-checklist', icon: <MedicineBoxOutlined />, label: '手术核查', perm: 'surgical_check:view' },
{ key: '/appt', icon: <CalendarOutlined />, label: '预约随访', perm: 'appt:view' },
  { key: '/internet-hospital', icon: <GlobalOutlined />, label: '互联网医院',
    perm: ['internet:practitioner:audit', 'internet:consultation:audit'] },
  { key: '/consultation', icon: <MessageOutlined />, label: '图文问诊', perm: 'internet:consultation' },
  { key: '/internet-prescription', icon: <MedicineBoxOutlined />, label: '电子处方',
    perm: ['internet:prescription', 'internet:prescription:audit', 'internet:prescription:view'] },
  { key: '/internet-payment', icon: <CreditCardOutlined />, label: '在线支付·票据', perm: 'internet:payment:refund' },
  { key: '/internet-delivery', icon: <CarOutlined />, label: '处方配送',
    perm: ['internet:delivery:fulfill', 'internet:delivery:create', 'internet:delivery:view'] },
  { key: '/internet-reports', icon: <FileSearchOutlined />, label: '在线报告', perm: 'internet:report:view' },
  { key: '/satisfaction', icon: <SmileOutlined />, label: '满意度评价', perm: 'satisfaction:view' },
  { key: '/smart-triage', icon: <MedicineBoxOutlined />, label: '智能导诊', perm: 'triage:use' },
  { key: '/digital-companion', icon: <CustomerServiceOutlined />, label: '数字陪诊', perm: 'delegation:view' },
  { key: '/referral', icon: <SwapOutlined />, label: '双向转诊', perm: 'referral:view' },
  { key: '/knowledge-base', icon: <BookOutlined />, label: '知识库', perm: 'knowledge:read' },
  { key: '/quality', icon: <SafetyCertificateOutlined />, label: '质量管理', perm: 'report:quality:read' },
  {
    key: 'grp-operation',
    icon: <ApartmentOutlined />,
    label: '科室运营',
    children: [
      { key: '/operation', label: '运营概览', perm: 'report:admin:read' },
      { key: '/operation/analysis', label: '运营分析', perm: 'report:admin:read' },
      { key: '/operation/drg', label: 'DRG/DIP 分析', perm: 'report:finance:read' },
      { key: '/operation/quality', label: '质量指标', perm: 'report:quality:read' },
      { key: '/operation/staff', label: '人员管理', perm: 'report:admin:read' },
      { key: '/operation/equipment', label: '设备物资', perm: 'report:admin:read' },
      { key: '/surgery', label: '手术麻醉', perm: 'surgery:view' },
      { key: '/transfusion', label: '输血管理', perm: 'blood:apply' },
      { key: '/blood-quality', label: '用血质量', perm: 'blood:audit' },
      { key: '/vte', label: 'VTE 防治', perm: 'vte:read' },
      { key: '/ams', label: '抗菌药物管理', perm: 'ams:read' },
      { key: '/pathway', label: '临床路径管理', perm: 'pathway:read' },
      { key: '/nursing-admin', label: '护理管理后台', perm: 'nursing_admin:schedule:view' },
      { key: '/nursing-risk', label: '压疮/跌倒预警', perm: 'nursing_risk:read' },
      { key: '/med-admin', label: '给药三查七对', perm: 'med_admin:read' },
      { key: '/tube-care', label: '管路护理', perm: 'tube_care:read' },
      { key: '/event-review', label: '不良事件评估', perm: 'event_review:read' },
      { key: '/nursing-io', label: '出入量记录', perm: 'nursing_io:read' },
      { key: '/nutrition-screening', label: '营养风险筛查', perm: 'nutrition:view' },
      { key: '/pain-assessment', label: '疼痛评估', perm: 'pain:view' },
      { key: '/preop-assessment', label: '术前访视', perm: 'preop:view' },
      { key: '/pacu-record', label: 'PACU复苏', perm: 'pacu:view' },
      { key: '/postop-followup', label: '术后镇痛随访', perm: 'postop_followup:view' },
      { key: '/icu-sedation', label: 'ICU镇静', perm: 'icu_sedation:view' },
      { key: '/postpartum', label: '产后访视', perm: 'postpartum:view' },
      { key: '/er-triage', label: '急诊分诊', perm: 'er_triage:view' },
      { key: '/barthel', label: 'Barthel ADL', perm: 'barthel:view' },
      { key: '/er-green', label: '绿色通道催办', perm: 'er_triage:view' },
      { key: '/chronic', label: '慢病随访', perm: 'chronic:view' },
      { key: '/healthcheck', label: '体检中心', perm: 'healthcheck:view' },
      { key: '/healthcheck-referrals', label: '体检转诊', perm: 'healthcheck:referral' },
      { key: '/oncology', label: '肿瘤随访', perm: 'oncology:view' },
      { key: '/chemo-reminder', label: '化疗提醒', perm: 'oncology:view' },
      { key: '/psych-screening', label: '心理筛查', perm: 'psych:view' },
      { key: '/niss', label: '院感上报', perm: 'infection:view' },
      { key: '/vte-anticoag', label: 'VTE抗凝', perm: 'vte:view' },
      { key: '/cds-override', label: '医嘱CDS拦截', perm: 'cds:read' },
      { key: '/nurse-station', label: '护士站一览', perm: 'nurse_station:read' },
      { key: '/schedule-slots', label: '分时段预约', perm: 'schedule:book' },
      { key: '/report-pushes', label: '我的报告', perm: 'report:view_patient' },
      { key: '/notifications', label: '通知中心', perm: 'notification:read' },
      { key: '/renewal', label: '续方流转', perm: 'renewal:pay' },
      { key: '/pharmacy-tasks', label: '待配药任务', perm: 'pharmacy:dispense' },
      { key: '/drg-budget', label: 'DRG预算预警', perm: 'report:finance:read' },
      { key: '/inpatient-cost-monitor', label: '在院费用监控', perm: 'report:finance:read' },
      { key: '/cost-attribution', label: '成本归因', perm: 'report:finance:read' },
      { key: '/improvement-tasks', label: '整改任务', perm: 'improvement_task:handle' },
      { key: '/improvement-outcome', label: '效果回看', perm: 'improvement_outcome:view' },
      { key: '/escalation', label: '升级链', perm: 'improvement_task:handle' },
      { key: '/dip', label: 'DIP点值', perm: 'report:finance:read' },
      { key: '/payment-selection', label: '病组双轨', perm: 'report:finance:read' },
      { key: '/settlement-report', label: '结算报表', perm: 'report:finance:read' },
      { key: '/settlement-analytics', label: '医保驾驶舱', perm: 'report:finance:read' },
      { key: '/settlement-drilldown', label: '科室医生排名', perm: 'report:finance:read' },
      { key: '/lis', label: '检验管理(LIS)', perm: 'lab:read' },
      { key: '/ris', label: '检查管理(RIS/PACS)', perm: 'imaging:read' },
    ],
  },
  { key: '/alerts', icon: <AlertOutlined />, label: '告警中心', perm: 'patient:view' },
  {
    key: 'grp-system',
    icon: <SettingOutlined />,
    label: '系统管理',
    children: [
      { key: '/system/config', label: '系统配置', perm: 'system:config' },
      { key: '/system/dict', label: '字典管理', perm: 'system:config' },
      { key: '/system/organization', label: '机构管理', perm: 'system:config' },
      { key: '/system/knowledge', label: '知识库管理', perm: 'system:config' },
      { key: '/system/cds-rules', label: 'CDS规则管理', perm: 'system:config' },
      { key: '/system/tools', label: '工具管理', perm: 'system:config' },
      { key: '/system/agents', label: 'Agent管理', perm: 'system:config' },
      { key: '/system/integration', label: '集成管理', perm: 'system:config' },
      { key: '/system/notifications', label: '消息通知', perm: 'system:config' },
      { key: '/system/monitor', label: '系统监控', perm: 'system:config' },
      { key: '/system/users', label: '用户管理', perm: 'system:user:view' },
      { key: '/system/roles', label: '角色管理', perm: 'system:role:view' },
      { key: '/system/permissions', label: '权限管理', perm: 'system:perm:manage' },
      { key: '/system/audit-logs', label: '操作审计', perm: 'system:audit:view' },
      { key: '/system/login-logs', label: '登录日志', perm: 'system:loginlog:view' },
    ],
  },
];

function canSee(perm: string | string[] | undefined, has: (code: string) => boolean): boolean {
  if (!perm) return true;
  const codes = Array.isArray(perm) ? perm : [perm];
  return codes.some(has);
}

/** 递归过滤：叶子按权限过滤；分组在全部子项被隐藏后整体隐藏 */
function filterNav(items: NavItem[], has: (code: string) => boolean): NavItem[] {
  return items
    .map((it) => {
      if (it.children) {
        const children = filterNav(it.children, has);
        return children.length > 0 ? { ...it, children } : null;
      }
      return canSee(it.perm, has) ? it : null;
    })
    .filter((it): it is NavItem => it !== null);
}

function toAntd(items: NavItem[]): AntdMenuItem[] {
  return items.map((it) => {
    if (it.children) {
      return { key: it.key, icon: it.icon, label: it.label, children: toAntd(it.children) };
    }
    return { key: it.key, icon: it.icon, label: it.label };
  });
}

export default function SideMenu() {
  const navigate = useNavigate();
  const location = useLocation();
  const hasPermission = useAuthStore((s) => s.hasPermission);

  const menuItems = useMemo(() => toAntd(filterNav(navItems, hasPermission)), [hasPermission]);

  const selectedKey = useMemo(() => {
    if (location.pathname.startsWith('/patients')) return '/patients';
    // S28-C2：/patient-profile/:patientRef 归一到入口 key，避免子路径导致菜单不高亮
    if (location.pathname.startsWith('/patient-profile')) return '/patient-profile';
    if (location.pathname.startsWith('/outpatient')) return '/outpatient';
    if (location.pathname.startsWith('/ward')) return '/ward';
    if (location.pathname.startsWith('/emergency')) return '/emergency';
    if (location.pathname.startsWith('/quality')) return '/quality';
    if (location.pathname.startsWith('/operation')) {
      // 子菜单路由直接选中对应 key；未命中子路由时落到概览
      if (location.pathname === '/operation') return '/operation';
      return location.pathname;
    }
    if (location.pathname.startsWith('/system')) return location.pathname;
    return location.pathname;
  }, [location.pathname]);

  // v5.0试点扩展（M200遗留修复）：菜单展开/折叠状态持久化到 localStorage
  const [openKeys, setOpenKeys] = useState<string[]>(() => {
    try {
      const saved = localStorage.getItem('sideMenu.openKeys');
      if (saved) return JSON.parse(saved);
    } catch { /* ignore */ }
    return ['grp-system', 'grp-operation'];
  });
  const handleOpenChange = (keys: string[]) => {
    setOpenKeys(keys);
    try { localStorage.setItem('sideMenu.openKeys', JSON.stringify(keys)); } catch { /* ignore */ }
  };

  return (
    <Menu
      theme="dark"
      mode="inline"
      selectedKeys={[selectedKey]}
      openKeys={openKeys}
      onOpenChange={handleOpenChange}
      items={menuItems}
      onClick={({ key }) => navigate(key)}
      style={{ background: 'transparent', border: 'none' }}
    />
  );
}
