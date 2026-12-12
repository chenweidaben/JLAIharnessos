# r27 巡检简报 · 2026-12-12 15:55

仓库 `D:\jianlan-repos\JLAIharnessos`，分支 `consult-agent-m86`，起点 HEAD `f54d0ea9`。

## 1. 补丁备份与回退（按用户指令「先留痕再回退」）

| 项 | 结果 |
|---|---|
| 备份 | `reports/patches/2026-12-12-timeout-relaxation-6files.patch`（15,746 bytes） |
| 内容 | 6 files changed +61/−28（5 个 `web/tests/pages/*-page.test.tsx` + `careComponents.test.tsx`） |
| 一致性 | `git apply --check --reverse` exit 0（证明补丁与当时工作区逐字一致、可随时 `git apply` 恢复） |
| 回退 | 6 文件已 `git checkout --` 恢复提交版；`lis-page.test.tsx` 中 `120000|90000` 命中数归零 |
| 说明 | 首版用 PowerShell 拼字符串写补丁被 git 判 `corrupt patch`（末尾换行/编码），改 `git diff --output=` 直写后正常 |

## 2. S9 C2：Java 双作业闭环

- `.github/workflows/ci.yml` 两条作业加**步骤名 + JDK 主版本硬校验**（`java -version` 解析主版本 ≠ 期望即 `::error::` + `exit 1`），杜绝「用错 JDK 得到假绿」；块首写明本地等价口径。
- YAML 结构复核（venv pyyaml）：11 个 job；`java-aggregate` 步骤 `检出代码 / 安装 JDK 17（temurin）/ 校验 JDK 主版本 / 聚合模块编译`；`java-monolith-it` 步骤 `检出代码 / 安装 JDK 21（temurin）/ 校验 JDK 主版本 / 先编译 / 运行 @SpringBootTest / 上传测试报告`。
- 本地实测 `java-aggregate` 等价口径：`services-java` `mvn -B compile -DskipTests` → **BUILD SUCCESS / exit 0 / 12:49 min**（JDK 17.0.19）。
- 如实登记：`java-monolith-it` 本机无 JDK21 **未执行**，远端 Actions 也尚未跑过首轮，本轮不宣称其通过；蓝图 §14 已写入该验证状态。

## 3. S9 C3：拒答接入 agentEngine（配置化开关，默认关闭）

- `src/bff/agents/agentEngine.ts`：新增 `isAnchorRefusalEnabled`（`MEDMUSE_ANCHOR_REFUSAL`，空/其他=**关**，仅 `1/true/on/yes/enabled`=开）；`buildAnchoredCitationBlock` 改为导出并新增可选 `env` 参数，开关开启且 `buildAnchorGapReport(anchorEvidence(...)).decision==='REFUSE'` 时返回 `policy.refusal`。
- 边界刻意收紧：只在 REFUSE 接管话术；`markedNoEvidence`、`verdict==='BLOCK'`、PASS/CAUTION 全走 S5 旧路径。**默认关闭**——拒答文案仍需院内药事/质控/医务三方确认。
- 单测 `tests/unit/agentEngineAnchorRefusal.test.ts` 8 例：开关取值白名单/黑名单、关闭时无命中返回 `''`、有命中无引用退回旧标题列表、开启时输出含 `MISSING_EVIDENCE` 与「不得作为处方」、同一输入开/关对比（`''` vs 非空）、已回链 `[1]` 时开/关输出逐字相同。

## 4. 本轮门禁（全部实跑）

| 门禁 | 结果 |
|---|---|
| 根 `tsc --noEmit`（NODE_OPTIONS=4096） | exit 0 |
| `scripts/ci/eslint-gate.mjs` | 基线 1291 error / 511 文件；当前 1291 / 511；exit 0（无新增） |
| `bun test tests/unit/bff` + 锚定策略/开关/新单测 | 620 pass / 0 fail / 29,915 expect / 53 文件 / 25.54s |
| `bun run eval:golden --dataset ... --baseline ...` | 结论 PASS，10 例（p0 4/4、p1 4/4、p2 2/2），成本 0.0950 元，exit 0 |
| `services-python` pytest | 28 passed / 1 warning（starlette testclient 弃用）/ 4.42s / exit 0 |
| Java 聚合编译 | BUILD SUCCESS / exit 0 |

## 5. 提交

| 提交 | 内容 |
|---|---|
| `9ca1284` | `ci(java)`：双作业 JDK 守卫 + 步骤命名；备份 timeout 放宽补丁；S9 记录补验证状态（S9-C2） |
| `62205733` | `feat(agents)`：锚定拒答接入 agentEngine（默认关闭）+ 8 例单测（S9-C3） |

S9（C1 策略层 `3748ef82` + C2 CI 打磨 + C3 接线）至此闭合；拒答话术默认关闭，开闸待院内三方确认。

## 6. 仍待用户处理

1. **GitCode token 轮换**：历史明文 token 已从 `.git/config` 清除（改 SSH，命中 0），仍需登录后台吊销/重发。
2. **pagefile**：`C:\pagefile.sys` 20,037MB 弹性膨胀曾致 C 盘跌至 1GB 级并 ENOSPC，是否迁 D 盘或设固定大小需拍板。
3. **JDK21**：是否本机 `winget install Microsoft.OpenJDK.21`，或仅依赖 CI 作业。
4. 既有待拍板项：web TS6 试点、四套漂移 DDL 选型、role_permissions 全量镜像、medical-qc 契约、限流选项 B、审计链 seq1647 备份授权、S6 看板落库（S10）。
