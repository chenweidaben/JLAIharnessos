# 本目录证据是「修复前基线」，不得用于 e8e96bbf 的验收

`reports/ci/browser-r81/` 下的五态证据采集于 **2026-12-16 19:22–19:39**（见各文件 `capturedAt` 与文件 mtime）。

它们早于以下两次修复：

| 提交 | 时间 | 修复内容 | 对本目录证据的影响 |
| --- | --- | --- | --- |
| （r81-C1 当时的 fix） | 2026-12-16 之后 | `web/src/api/healthProfile.ts` 6 处 path 去掉重复 `/api/v1` 前缀 | 本目录证据已经是「修复后」读数，但当时 fetch 层仍可能二次拼前缀 |
| `c0903fe5` | 2026-12-18 14:43 | `web/src/api/client.ts` 的 `normalizeApiPath` 对 `/api/v1` 版本前缀做幂等剥离 | **本目录证据早于该提交**，未覆盖「双前缀/幂等剥离」这条路径 |

因此本目录只能作为 **修复前基线（pre-fix baseline）**，用于与重跑结果做同判据对比，**不能**作为当前 HEAD `e8e96bbf` 的 C1 验收证据。

当前 HEAD 的验收证据在：

- `reports/ci/browser-r81-rerun-20261222/`（2026-12-22 15:06–15:17 采集，覆盖 c0903fe5 之后的 fetch 层路径）

对比结论见该目录 `profile-page-browser-r81-rerun.json` 的 `baselineComparison` 段。
