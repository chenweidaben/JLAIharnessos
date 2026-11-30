"""
健澜科技 jlmedaios AI 服务主入口。

合规红线：
- AI 接口统一走本地 vLLM，禁止境外大模型
- 所有 PHI 字段必须先过 sensitive.mask_phi 脱敏
"""

import os
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.api import health, nlp, cdss, imaging, encounter_memory, ai_qc, ai_triage, ai_cds, ai_learning, ai_similar_cases, nlp_extract, imaging_ai, prediction, ai_brain, knowledge_graph, ai_scheduling, ai_quality_insight, ai_emergency_triage, monitoring, ai_diagnosis, ai_prescription_review, ai_medical_scribe, ai_medication_adherence, ai_health_brain, ai_resource_optimization, ai_symptom_check, ai_quality_forecast, ai_clinical_notes, ai_risk_score, ai_data_quality, ai_teaching_assistant, ai_patient_satisfaction, ai_disease_prediction, ai_hospital_operation, ai_knowledge_inference, ai_imaging_report, ai_surgery_risk, ai_nursing_decision, ai_infection_warning, ai_discharge_readiness, ai_pain_assessment, ai_workflow_optimizer, ai_dashboard_insight, ai_consent_assistant, ai_medical_quality, ai_system_health, ai_capacity_planning, ai_anomaly_detection, ai_cost_optimization, ai_data_privacy, ai_ehr_assessment, ai_interconnection_assessment, ai_security_monitoring, ai_data_catalog, ai_model_monitoring, ai_patient_cohort, ai_clinical_guideline, ai_medication_safety, ai_revenue_forecast, ai_knowledge_reasoning, ai_data_augmentation, ai_twin_simulation, ai_iot_monitoring, ai_federated_learning, ai_blockchain_verify, ai_doctor_assistant, ai_patient_assistant, ai_executive_insight, ai_nursing_report, ai_doctor_note, ai_lab_quality, ai_radiology_report, ai_or_report, ai_er_triage, ai_icu_monitoring, ai_icu_alert, ai_dialysis_monitoring, ai_rehabilitation_plan, ai_nutrition_plan, ai_dermatology_diagnosis, ai_retina_screening, ai_hearing_screening, ai_dental_diagnosis
from app.core.api_key_auth import API_KEYS, check_rate_limit, check_ip_rate_limit
from app.core.audit_middleware import AuditMiddleware

@asynccontextmanager
async def lifespan(app: FastAPI):
    """应用生命周期：启动就绪后输出服务日志，yield 后由框架回收资源。"""
    print("AI service started on :8000")
    yield


app = FastAPI(
    title="健澜AI原生医院操作系统OS",
    version="0.1.0",
    lifespan=lifespan,
)

# P0 修复：CORS 白名单从环境变量读取（AI_CORS_ORIGINS，逗号分隔）。
# 生产环境严禁 "*"（尤其与 allow_credentials 组合 = 任意站点可携带凭据跨域）。
# 未配置时仅放行本地开发端口。
_default_origins = "http://localhost:5173,http://localhost:3000,http://127.0.0.1:5173"
_is_production = os.getenv("APP_ENV", "development").lower() in ("production", "prod")
_cors_origins = [o.strip() for o in os.getenv("AI_CORS_ORIGINS", "").split(",") if o.strip()]
if not _cors_origins:
    if _is_production:
        # 生产未配置 CORS 白名单：不放行任何跨域来源（宁可拒绝也不裸奔）
        _cors_origins = []
    else:
        _cors_origins = [o.strip() for o in _default_origins.split(",")]

app.add_middleware(
    CORSMiddleware,
    allow_origins=_cors_origins,
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type", "X-Request-Id"],
)

# 审计日志中间件（记录所有 /ai/* 请求到 audit.json，生产接 ELK/Loki）
app.add_middleware(AuditMiddleware)


# /ai/* 路由鉴权中间件（生产接 Redis 计数 + PostgreSQL 客户表，当前本地 mock）
@app.middleware("http")
async def api_key_middleware(request: Request, call_next):
    import time
    import logging
    import json

    logger = logging.getLogger("ai_access")
    start_time = time.time()

    path = request.url.path
    if path.startswith("/ai/"):
        # P9 安全加固：per-IP 限流（生产经 Redis 跨实例共享，降级内存）
        client_ip = request.client.host if request.client else "unknown"
        if not check_ip_rate_limit(client_ip):
            return JSONResponse(status_code=429, content={"detail": "IP rate limit exceeded"})
        auth = request.headers.get("Authorization", "")
        # P0 修复：函数式中间件里 raise HTTPException 不会被 ExceptionMiddleware
        # 捕获（它在用户中间件内侧），会冒泡成 500。必须直接返回 JSONResponse。
        if not auth.startswith("Bearer "):
            return JSONResponse(status_code=401, content={"detail": "Missing Bearer Token"})
        api_key = auth[len("Bearer "):].strip()
        if api_key not in API_KEYS:
            return JSONResponse(status_code=401, content={"detail": "Invalid API Key"})
        if not check_rate_limit(api_key):
            return JSONResponse(status_code=429, content={"detail": "Rate limit exceeded"})

    response = await call_next(request)

    # P9 安全加固：请求审计日志（JSON 格式）
    duration_ms = round((time.time() - start_time) * 1000, 2)
    log_entry = {
        "time": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "method": request.method,
        "path": path,
        "status": response.status_code,
        "duration_ms": duration_ms,
        "client_ip": request.client.host if request.client else "unknown"
    }
    logger.info(json.dumps(log_entry))

    return response

# 注册路由
app.include_router(health.router)
app.include_router(nlp.router)
app.include_router(cdss.router)
app.include_router(imaging.router)
app.include_router(encounter_memory.router)

# AI 原生核心服务：质控/导诊/CDS
app.include_router(ai_qc.router)
app.include_router(ai_triage.router)
app.include_router(ai_cds.router)

# 诊疗沉淀学习闭环
app.include_router(ai_learning.router)
app.include_router(ai_similar_cases.router)

# AI 原生核心服务：病历NLP/影像AI/预后预测
app.include_router(nlp_extract.router)
app.include_router(imaging_ai.router)
app.include_router(prediction.router)

# AI 健康大脑
app.include_router(ai_brain.router)

# 医疗知识图谱
app.include_router(knowledge_graph.router)

# 智能排班辅助
app.include_router(ai_scheduling.router)

# 医疗质量 AI 洞察
app.include_router(ai_quality_insight.router)

# 急诊智能分诊
app.include_router(ai_emergency_triage.router)

# AI 服务健康检查和指标
app.include_router(monitoring.router)

# 辅助诊断推理
app.include_router(ai_diagnosis.router)

# 处方前置审核
app.include_router(ai_prescription_review.router)

# AI 病历书写助手
app.include_router(ai_medical_scribe.router)

# 用药依从性分析
app.include_router(ai_medication_adherence.router)

# AI 健康大脑深化
app.include_router(ai_health_brain.router)

# 资源优化建议
app.include_router(ai_resource_optimization.router)

# 智能预问诊
app.include_router(ai_symptom_check.router)

# 质量指标预测
app.include_router(ai_quality_forecast.router)

# AI 临床笔记结构化
app.include_router(ai_clinical_notes.router)

# 患者风险评分
app.include_router(ai_risk_score.router)

# 数据质量检查
app.include_router(ai_data_quality.router)

# AI 教学助手
app.include_router(ai_teaching_assistant.router)

# AI 满意度情感分析
app.include_router(ai_patient_satisfaction.router)

# 疾病预测
app.include_router(ai_disease_prediction.router)

# 医院运营预测
app.include_router(ai_hospital_operation.router)

# AI 知识推理
app.include_router(ai_knowledge_inference.router)

# AI 影像报告辅助
app.include_router(ai_imaging_report.router)

# AI 手术风险评估
app.include_router(ai_surgery_risk.router)

# AI 护理决策
app.include_router(ai_nursing_decision.router)

# AI 院感预警
app.include_router(ai_infection_warning.router)

# AI 出院准备度评估
app.include_router(ai_discharge_readiness.router)

# AI 疼痛评估辅助
app.include_router(ai_pain_assessment.router)

# AI 流程优化建议
app.include_router(ai_workflow_optimizer.router)

# AI 看板洞察
app.include_router(ai_dashboard_insight.router)

# AI 知情同意辅助
app.include_router(ai_consent_assistant.router)

# AI 病历质控
app.include_router(ai_medical_quality.router)

# AI 系统健康诊断
app.include_router(ai_system_health.router)

# AI 容量规划
app.include_router(ai_capacity_planning.router)

# AI 异常检测
app.include_router(ai_anomaly_detection.router)

# AI 成本优化
app.include_router(ai_cost_optimization.router)

# AI 数据隐私检测
app.include_router(ai_data_privacy.router)

# AI 电子病历评级辅助
app.include_router(ai_ehr_assessment.router)

# AI 互联互通评级辅助
app.include_router(ai_interconnection_assessment.router)

# AI 安全监控
app.include_router(ai_security_monitoring.router)

# AI 数据目录
app.include_router(ai_data_catalog.router)

# AI 模型监控
app.include_router(ai_model_monitoring.router)

# AI 患者队列分析
app.include_router(ai_patient_cohort.router)

# AI 临床指南推荐
app.include_router(ai_clinical_guideline.router)

# AI 用药安全审查
app.include_router(ai_medication_safety.router)

# AI 收入预测
app.include_router(ai_revenue_forecast.router)

# AI 知识推理
app.include_router(ai_knowledge_reasoning.router)

# AI 数据增强
app.include_router(ai_data_augmentation.router)

# AI 数字孪生仿真
app.include_router(ai_twin_simulation.router)

# AI 物联网监控
app.include_router(ai_iot_monitoring.router)

# AI 联邦学习协调
app.include_router(ai_federated_learning.router)

# AI 区块链验真辅助
app.include_router(ai_blockchain_verify.router)

# AI 医生助手对话
app.include_router(ai_doctor_assistant.router)

# AI 患者助手
app.include_router(ai_patient_assistant.router)

# AI 院长洞察
app.include_router(ai_executive_insight.router)

# AI 护理交班报告
app.include_router(ai_nursing_report.router)

# AI 病历书写辅助
app.include_router(ai_doctor_note.router)

# AI 检验质量控制
app.include_router(ai_lab_quality.router)

# AI 影像报告辅助
app.include_router(ai_radiology_report.router)

# AI 手术记录辅助
app.include_router(ai_or_report.router)

# AI 急诊分诊辅助
app.include_router(ai_er_triage.router)

# AI ICU 监护辅助
app.include_router(ai_icu_monitoring.router)

# AI ICU 监护预警
app.include_router(ai_icu_alert.router)

# AI 血透监护辅助
app.include_router(ai_dialysis_monitoring.router)

# AI 康复计划辅助
app.include_router(ai_rehabilitation_plan.router)

# AI 营养处方辅助
app.include_router(ai_nutrition_plan.router)

# AI 皮肤病辅助诊断
app.include_router(ai_dermatology_diagnosis.router)

# AI 眼底筛查
app.include_router(ai_retina_screening.router)

# AI 听力筛查
app.include_router(ai_hearing_screening.router)

# AI 口腔辅助诊断
app.include_router(ai_dental_diagnosis.router)
