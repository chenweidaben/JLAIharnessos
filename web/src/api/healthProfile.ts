/**
 * 健澜科技 jlmedaios - S25 健康画像只读快照 API
 *
 * 与 BFF `src/bff/routes/healthProfile.ts` + `healthProfileContract.ts` 契约一一对应：
 *  - 快照字段集严格取契约信封（12 顶层键），前端**零重算零推断**：
 *    年龄、完整性、缺失原因码全部消费服务端值；
 *  - `realDataSourceConnected` 恒为服务端下发值，前端不得假设为 true；
 *  - 本模块只读，无写接口、无动作接口。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { get } from './client';

export type ProfileDimension = 'demographics' | 'diagnoses' | 'medications' | 'labs' | 'followups' | 'risk';

export type ProfileMissingCode = 'NO_ENTRIES' | 'UNSUPPORTED_RESOURCE' | 'CONFLICTING_VALUES' | 'INVALID_FIELD';

export type DimensionCompleteness = 'present' | 'partial' | 'absent';

export interface ProfileMissing {
  dimension: ProfileDimension;
  code: ProfileMissingCode;
  detail: string;
}

export interface ProfileDemographics {
  birthDate: string;
  gender: 'male' | 'female' | 'other' | 'unknown';
  ageYears: number;
}

export interface ProfileDiagnosis {
  code: string;
  system: string | null;
  display: string | null;
  onsetDate: string | null;
  clinicalStatus: string | null;
}

export interface ProfileMedication {
  code: string;
  system: string | null;
  display: string | null;
  status: string | null;
  authoredOn: string | null;
}

export interface ProfileLab {
  code: string;
  display: string | null;
  value: number | null;
  unit: string | null;
  effectiveAt: string | null;
  conflict: boolean;
}

export interface ProfileFollowup {
  plannedAt: string | null;
  status: string | null;
  kind: 'encounter' | 'appointment';
}

export interface ProfileRisk {
  level: 'low' | 'medium' | 'high' | null;
  score: number | null;
  basis: string[];
}

export interface HealthProfileSnapshot {
  version: string;
  patientRef: string | null;
  asOf: string;
  demographics: ProfileDemographics | null;
  diagnoses: ProfileDiagnosis[];
  medications: ProfileMedication[];
  labs: ProfileLab[];
  followups: ProfileFollowup[];
  risk: ProfileRisk;
  missing: ProfileMissing[];
  completeness: Record<ProfileDimension, DimensionCompleteness>;
  redaction: { strippedFields: string[] };
}

/** 契约信封（前端只做展示与校验提示，不参与口径计算） */
export interface ProfileContractEnvelope {
  contractVersion: string;
  snapshotKeys: string[];
  dimensionFields: Record<ProfileDimension, string[]>;
  missingFields: string[];
  missingCodes: ProfileMissingCode[];
  redactionFields: string[];
  completenessValues: DimensionCompleteness[];
}

export interface PatientProfileResponse {
  source: 'memory' | 'test-db-readonly';
  realDataSourceConnected: boolean;
  contract: ProfileContractEnvelope;
  snapshot: HealthProfileSnapshot;
}

/** 读取患者维度只读画像快照（服务端已做权限码与契约自检） */
export function getPatientProfile(patientRef: string, signal?: AbortSignal): Promise<PatientProfileResponse> {
  return get<PatientProfileResponse>(`/api/v1/patient-profile/${encodeURIComponent(patientRef)}`, undefined, signal);
}

/** 契约探针（不需要患者数据；用于前端自检契约字段集是否与后端一致） */
export function getProfileContract(signal?: AbortSignal): Promise<ProfileContractEnvelope> {
  return get<ProfileContractEnvelope>('/api/v1/patient-profile/contract', undefined, signal);
}
