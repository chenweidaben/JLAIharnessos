# 画像构建微基准基线（`buildHealthProfile`）

> 基线版本：`s31-v1` ｜ 基线机：13th Gen Intel(R) Core(TM) i5-13400（16 线程），Windows `10.0.26300`，`bun 1.2.0`
> 数据文件：[`health-profile-build-baseline.json`](./health-profile-build-baseline.json) ｜ 采集脚本：`scripts/perf/healthProfileBuildBench.ts`

## 为什么做这件事

`buildHealthProfile` 是画像域唯一的 CPU 环节（纯函数、无 IO、无时钟），`GET /api/v1/patient-profile/:patientRef` 的响应时间下界由它决定。接真实数据源之后，单患者整包规模会从「富样例 8 条」跳到「数百条 Observation」，任何无意的复杂度回退（重复深拷贝、排序里套正则、逐条 `JSON.parse`）都会让接口从毫秒级掉到秒级，而功能用例一条都不会红。因此先冻结**固定输入**与**固定轮数**的微基准，把 P50/P95 落成文件，再加回归断言。

## 两个固定输入（不连库、不含真实患者数据）

| 数据集 | 来源 | 规模 | 用途 |
| --- | --- | --- | --- |
| `frozen` | `tests/fixtures/healthProfileRichBundle.ts`（r43 冻结富 Bundle） | 8 entries（Patient/Condition/MedicationStatement/Observation/…） | 守住「小包每次都走的常规路径」 |
| `synthetic` | 脚本内合成（固定循环、无随机数） | 500 Observation + 100 Condition + 50 MedicationStatement + 1 Patient = 651 entries | 守住「真实数据量保守上界」的线性区 |

合成包每次构造逐字相同（循环取模选 LOINC/ICD-10/RxNorm 码），因此不同机器、不同日期跑的是同一工作量。

## 采集方法（可复现）

- 每个数据集先 **8 轮预热**（让 JIT 进入稳定层），再 **60 轮计时**；
- 用**固定轮数**而不是「固定时长」，避免快机器多跑、慢机器少跑导致样本不可比；
- 百分位取**最近秩**（`ceil(p/100 × n)`），不做插值——样本量小，插值会把抖动抹平；
- 计时用 `performance.now()`，只包住 `buildHealthProfile(bundle, { asOf })` 这一行调用（构造 Bundle 不计入）；
- 一次运行同时打印两个数据集，`--write` 才写基线文件，默认只打印。

```powershell
# 本地复现（默认只打印，不改文件）
bun run scripts/perf/healthProfileBuildBench.ts
# 与基线比对（超阈值退出码 1）
bun run scripts/perf/healthProfileBuildBench.ts --assert
# 重写基线（仅在确认本机为基线机、且系统空闲时执行；必须同步更新本文件数值与依据）
bun run scripts/perf/healthProfileBuildBench.ts --write
```

## 基线数值（`s31-v1`）

| 数据集 | entries | P50 | P95 | min | max |
| --- | --- | --- | --- | --- | --- |
| `frozen` | 8 | **0.044 ms** | **0.109 ms** | 0.026 ms | 3.070 ms |
| `synthetic` | 651 | **3.863 ms** | **8.178 ms** | 0.914 ms | 9.716 ms |

同机复测一次（`--assert`）：`frozen` 0.040 / 0.281 ms、`synthetic` 2.423 / 5.502 ms，均在阈值内。

## 回归阈值与依据（阈值变动必须改这一段）

允许上限 = `max(基线 × 3, 基线 + 1ms)`，逐数据集、逐指标（P50 与 P95）分别判定。

- **倍数取 3× 的依据**：同一输入、同一函数、无 IO 的前提下，JIT 分层、系统负载与不同机器单核性能差异实测在 2× 以内；而算法级回退（O(n²) 重排、逐条深拷贝、正则回溯）通常是 5–10× 起。3× 能容忍硬件差异，又能抓住数量级回归；取 1×–1.5× 会变成「按机器型号发版」，取 10× 则抓不住真实的规模性退化。
- **绝对宽限 1ms 的依据**：`frozen` 基线只有 0.04–0.11 ms，3× 仅 0.13–0.33 ms，低于一次调度抖动（实测 `max` 到 3.07 ms 的 GC 尖峰）。若不加宽限，该数据集会随机变红、被迫长期 skip，等于没有守护。宽限只对亚毫秒数据集生效（`synthetic` 的 3× 已远大于 1ms 宽限，实际不生效）。
- **不得为过测试放宽**：阈值只能在本文件写明「基线机本身变慢/变快」的证据后调整；调整必须同时改 `reports/perf/health-profile-build-baseline.json` 的 `thresholdBasis` 与本段文字，并在当轮简报中登记。

## CI 与本地

- 单测 `tests/unit/healthProfileBuildPerf.test.ts` 在 `CI=1`（或 `CI=true`）时 **skip**：共享 CI 机器性能不可控，用它判红会变成噪声源。用户口径「基准在 CI 可跳过但本地可复现」即此实现。
- 本地（含本机每小时巡检）**默认执行**：跑一次双数据集的 P50/P95 实测并与基线比对，超阈值即失败。
- 附加守护（不依赖计时，CI 同样生效）：合成包规模必须仍是 500/100/50；同一输入两次构建结果必须逐字相等（防止「靠少算/丢掉条目换速度」）。

## 已知边界（本轮不假称已覆盖）

- 基准只覆盖**构建**环节，不含数据库读取与 HTTP 序列化；数据源耗时由 `profile-a` 集成批次与 `/metrics` 读路径观测守护。
- 基线机为开发机（Windows + bun 1.2.0）；Linux CI 若启用该用例，应先按 `--write` 重新采一份基线并替换，而不是沿用本机数值。
