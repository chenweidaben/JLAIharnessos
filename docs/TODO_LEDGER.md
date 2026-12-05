# TODO / FIXME 台账（自动生成）

生成时间：2026-11-25 ｜ 范围：src/**/*.ts ｜ 共 64 条 / 15 个文件

## 人工登记（代码审核发现，非 TODO 注释）

- [P1] `services-java/jlmedaios-gateway/.../AuthFilter.java` — 网关鉴权为占位实现（只查 header 存在性）；上线前需 JWT 验签或网络层封禁外部直连。
- [P2] `services-java/jlmedaios-his-*/src/main/resources/application.yml` — **已落地 PG 配置基线**：11 个接库业务微服务由 H2 内存库骨架切换为 PostgreSQL（`SPRING_DATASOURCE_*` 环境变量占位 + Hikari 池 10/2/30s + `PostgreSQLDialect` + show-sql false + open-in-view false + H2 Console 关闭）；pom 补 `org.postgresql:postgresql` runtime，保留 h2 runtime 作本地回退。`his-report` 无数据源/无实体，未迁移。Maven 3.9.9 工具链已补齐，聚合 `mvn compile` BUILD SUCCESS（15 模块，ERROR=0）。遗留：本轮未引入 Flyway 迁移脚本，PG 生产化阶段补 schema/种子；PG/Redis 真实连通待容器/CI 集成验证。
- [P2] `services-python` 限流原为进程内内存实现 — **已落地** `app/core/rate_limit_store.py` 抽象层：Memory/Redis 双实现 + 工厂降级（`REDIS_URL`，不可用回退内存），API Key 与 IP 维度经存储共享计数；Redis 跨实例连通路径待容器/CI 环境集成验证。
- [P2] `src/db/repositories/` 剩余 `no-unsafe-argument`/`no-unsafe-assignment`（旧口径约 97 处 any 流）— **实测当前 HEAD 已清零**：`src` 下真实 `: any`/`as any` 类型断言为 0，剩余命中均为 `codeQualityAggregator.ts` 文案/注释/变量名。
- [P3] `web/tests/unit/` 套件单用例 10–90 s、全量约 16 分钟 — 建议排查重渲染开销或分片并行。
- [P3] `tests/integration` 需 CI 提供 PG+Redis 服务容器方可纳入门禁。

## 按模块分布

- `integration/adapters/`：36 条
- `bff/routes/`：23 条
- `bff/notify/`：3 条
- `bff/aggregators/`：2 条

## 明细

- [TODO] `bff/aggregators/followupLearningAggregator.ts:158` — TODO: 接入 medmuse.followup_learning 历史记录后，以真实历史替换空数组。
- [XXX] `bff/aggregators/researchAggregator.ts:427` — XXX
- [TODO] `bff/notify/notifyChannels.ts:11` — TODO 处接入 fetch/HTTP 客户端即可。
- [TODO] `bff/notify/notifyChannels.ts:112` — TODO 处用 POST JSON（msgtype=text/markdown）替换即可。
- [TODO] `bff/notify/notifyChannels.ts:132` — TODO 处用 POST JSON（msgtype=text）替换即可。
- [TODO] `bff/routes/cryptoSignature.ts:172` — TODO: 替换为真实 SM2 国密 SDK + 内存 mock 密钥对
- [TODO] `bff/routes/cryptoSignature.ts:242` — TODO: 接入国密 SDK 后，此处调用真实 SM2_Sign(privKey, SM3(content))
- [TODO] `bff/routes/cryptoSignature.ts:319` — TODO: 接入国密 SDK 后，此处调用真实 SM2_Verify(pubKey, SM3(contentHash), rec.sm2Signature)
- [XXX] `bff/routes/m352Routes.ts:46` — XXX 用于房颤患者的 III 期临床试验', phase: 'III 期（确证性临床试验）', indication: '房颤（非瓣膜性房颤）', status: '进行中（已入组 500 例患者，计划入组 1,000 例）', time
- [XXX] `bff/routes/m387Routes.ts:18` — XXX 号', status: '已启用（正常服务）' },
- [XXX] `bff/routes/m387Routes.ts:19` — XXX 号', status: '已启用（正常服务）' },
- [XXX] `bff/routes/m387Routes.ts:20` — XXX 号', status: '已启用（正常服务）' },
- [XXX] `bff/routes/m387Routes.ts:21` — XXX 号', status: '已启用（正常服务）' },
- [XXX] `bff/routes/m387Routes.ts:22` — XXX 号', status: '已启用（正常服务）' },
- [XXX] `bff/routes/m392Routes.ts:60` — XXX 号 XXX 小区 XXX 幢 XXX 室（收件人：李***，联系电话：138****5678）', logistics: '顺丰速运（运单号：SF-2026-1001-1234，已发货，预计 2026-10-22 送达）', sig
- [XXX] `bff/routes/m392Routes.ts:61` — XXX 号 XXX 小区 XXX 幢 XXX 室（收件人：王***，联系电话：139****8765）', logistics: '京东物流（运单号：JD-2026-1002-5678，已发货，预计 2026-10-22 送达）', sig
- [XXX] `bff/routes/m392Routes.ts:62` — XXX 号 XXX 小区 XXX 幢 XXX 室（收件人：张***，联系电话：137****4321）', logistics: '顺丰速运（运单号：SF-2026-1003-9012，已发货，预计 2026-10-22 送达）', sig
- [XXX] `bff/routes/m392Routes.ts:63` — XXX 号 XXX 小区 XXX 幢 XXX 室（收件人：刘***，联系电话：136****8765）', logistics: '京东物流（运单号：JD-2026-1004-3456，已发货，预计 2026-10-22 送达）', sig
- [XXX] `bff/routes/m392Routes.ts:64` — XXX 号 XXX 小区 XXX 幢 XXX 室（收件人：陈***，联系电话：135****2345）', logistics: '顺丰速运（运单号：SF-2026-1005-7890，已发货，预计 2026-10-22 送达）', sig
- [XXX] `bff/routes/m394Routes.ts:46` — XXX 号 XXX 小区 XXX 幢 XXX 室', medicalHistory: '既往病史：高血压（5 年，规律服药）；无糖尿病、冠心病、脑卒中病史；手术史：无；过敏史：无药物过敏', examRecords: '2026-10-01
- [XXX] `bff/routes/m394Routes.ts:47` — XXX 号 XXX 小区 XXX 幢 XXX 室', medicalHistory: '既往病史：2 型糖尿病（3 年，规律服药）；高血压（2 年，规律服药）；无冠心病、脑卒中病史；手术史：胆囊切除术（2018 年）；过敏史：青霉素过敏',
- [XXX] `bff/routes/m394Routes.ts:48` — XXX 号 XXX 小区 XXX 幢 XXX 室', medicalHistory: '既往病史：冠心病（5 年，支架植入术后 2 年）；高血压（10 年，规律服药）；糖尿病（3 年，规律服药）；手术史：冠脉支架植入术（2024 年）；过敏
- [XXX] `bff/routes/m394Routes.ts:49` — XXX 号 XXX 小区 XXX 幢 XXX 室', medicalHistory: '既往病史：慢性阻塞性肺疾病（10 年，规律服药 + 吸入剂）；高血压（3 年，规律服药）；无糖尿病、冠心病病史；手术史：无；过敏史：无药物过敏；吸烟史：
- [XXX] `bff/routes/m394Routes.ts:50` — XXX 号 XXX 小区 XXX 幢 XXX 室', medicalHistory: '既往病史：脑卒中（1 年，右侧偏瘫，规律服药 + 康复训练）；高血压（10 年，规律服药）；糖尿病（5 年，规律服药）；手术史：无；过敏史：无药物过敏'
- [XXX] `bff/routes/m396Routes.ts:46` — XXX 号 XXX 小区；呼救内容：老人突发胸痛，疑似心脏病）', route: '出车路线：医院 → 文三路 → XXX 小区（全程约 5km，预计行驶时间 15 分钟）', arrivalTime: '到达现场时间：2026-10-20
- [XXX] `bff/routes/m396Routes.ts:47` — XXX 号 XXX 小区；呼救内容：中年女性突发呼吸困难，疑似心衰）', route: '出车路线：医院 → 莫干山路 → XXX 小区（全程约 8km，预计行驶时间 20 分钟）', arrivalTime: '到达现场时间：2026-1
- [XXX] `bff/routes/m396Routes.ts:48` — XXX 号 XXX 小区；呼救内容：老人突然倒地，意识不清）', route: '出车路线：医院 → 江南大道 → XXX 小区（全程约 12km，预计行驶时间 25 分钟）', arrivalTime: '到达现场时间：2026-10-2
- [XXX] `bff/routes/m396Routes.ts:50` — XXX 号）；转运患者：陈***（60 岁女性，心衰好转出院，需轮椅转运）', route: '转运路线：本院 → 文一西路 → 患者家中（全程约 15km，预计行驶时间 30 分钟）', arrivalTime: '到达患者家中时间：20
- [TODO] `integration/adapters/BaseAdapter.ts:266` — TODO: 实际项目中使用 axios 调用 tokenUrl 获取令牌。
- [TODO] `integration/adapters/his/VendorAHISAdapter.ts:72` — TODO: 完成以下核心功能的实际实现：
- [TODO] `integration/adapters/his/VendorAHISAdapter.ts:177` — TODO: 实现实际的令牌获取逻辑：
- [TODO] `integration/adapters/his/VendorAHISAdapter.ts:184` — TODO: 实现示例HIS厂商A-HIS-Rest OAuth2认证
- [TODO] `integration/adapters/his/VendorAHISAdapter.ts:203` — TODO: 完成实际令牌获取`);
- [TODO] `integration/adapters/his/VendorAHISAdapter.ts:213` — TODO: 调用示例HIS厂商A患者查询API：
- [TODO] `integration/adapters/his/VendorAHISAdapter.ts:220` — TODO: 实现示例HIS厂商A患者信息查询
- [TODO] `integration/adapters/his/VendorAHISAdapter.ts:238` — TODO: 调用示例HIS厂商A患者搜索API：
- [TODO] `integration/adapters/his/VendorAHISAdapter.ts:245` — TODO: 实现示例HIS厂商A患者搜索
- [TODO] `integration/adapters/his/VendorAHISAdapter.ts:261` — TODO: GET {endpoint}/api/encounters/{encounterId}
- [TODO] `integration/adapters/his/VendorAHISAdapter.ts:273` — TODO: GET {endpoint}/api/patients/{patientId}/encounters?limit={limit}
- [TODO] `integration/adapters/his/VendorAHISAdapter.ts:290` — TODO: 调用示例HIS厂商A医嘱创建API：
- [TODO] `integration/adapters/his/VendorAHISAdapter.ts:297` — TODO: 实现示例HIS厂商A医嘱创建
- [TODO] `integration/adapters/his/VendorAHISAdapter.ts:315` — TODO: POST {endpoint}/api/orders/{orderId}/cancel { reason }
- [TODO] `integration/adapters/his/VendorAHISAdapter.ts:327` — TODO: GET {endpoint}/api/patients/{patientId}/orders?encounterId={encounterId}
- [TODO] `integration/adapters/his/VendorAHISAdapter.ts:339` — TODO: GET {endpoint}/api/orders/{orderId}/status
- [TODO] `integration/adapters/his/VendorAHISAdapter.ts:355` — TODO: GET {endpoint}/api/patients/{patientId}/billing?encounterId={encounterId}
- [TODO] `integration/adapters/his/VendorAHISAdapter.ts:367` — TODO: GET {endpoint}/api/patients/{patientId}/encounters/{encounterId}/billing-details
- [TODO] `integration/adapters/his/VendorAHISAdapter.ts:379` — TODO: GET {endpoint}/api/patients/{patientId}/insurance
- [TODO] `integration/adapters/his/VendorAHISAdapter.ts:395` — TODO: GET {endpoint}/api/doctors/{doctorId}/schedules?start={start}&end={end}
- [TODO] `integration/adapters/his/VendorAHISAdapter.ts:407` — TODO: GET {endpoint}/api/departments/{departmentId}/slots?date={date}
- [TODO] `integration/adapters/his/VendorAHISAdapter.ts:423` — TODO: 启动HL7 ADT消息监听器（MLLP），接收患者入出转事件
- [TODO] `integration/adapters/his/VendorAHISAdapter.ts:431` — TODO: 启动医嘱状态变更监听（轮询或HL7 ORR消息）
- [TODO] `integration/adapters/his/VendorAHISAdapter.ts:443` — TODO: POST {endpoint}/api/patients/sync
- [TODO] `integration/adapters/his/VendorAHISAdapter.ts:455` — TODO: POST {endpoint}/api/orders/async
- [TODO] `integration/adapters/his/VendorAHISAdapter.ts:470` — TODO: POST {endpoint}/api/patients/{patientId}/encounters/{encounterId}/insurance/settle
- [TODO] `integration/adapters/his/VendorAHISAdapter.ts:484` — TODO: POST {endpoint}/api/patients/batch-query
- [TODO] `integration/adapters/his/VendorAHISAdapter.ts:496` — TODO: POST {endpoint}/api/orders/batch
- [TODO] `integration/adapters/his/VendorAHISAdapter.ts:508` — TODO: GET {endpoint}/api/tasks/{taskId}
- [TODO] `integration/adapters/his/VendorAHISAdapter.ts:525` — TODO: 实现完整的字段映射逻辑，使用 config.fieldMapping 配置
- [TODO] `integration/adapters/his/VendorAHISAdapter.ts:529` — TODO: 实现字段映射
- [TODO] `integration/adapters/his/VendorAHISAdapter.ts:538` — TODO: 实现字段映射
- [TODO] `integration/adapters/his/VendorBHISAdapter.ts:64` — TODO: 完成实际对接：
- [TODO] `integration/adapters/his/VendorCHISAdapter.ts:67` — TODO: 完成实际对接：
- [TODO] `integration/adapters/his/VendorDHISAdapter.ts:61` — TODO: 完成实际对接。
- [TODO] `integration/adapters/his/VendorEHISAdapter.ts:61` — TODO: 完成实际对接。
