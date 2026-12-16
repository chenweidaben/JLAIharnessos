/**
 * r76 / S57-C2：pytest 步骤解释器预检的棘轮
 *
 * 判据核心只有一句：**环境坏了不许记成测试失败**。
 * 所以要钉死两件事：
 *   ① 三种"环境不成立"各自给不同码（venv 缺 / 基础目录被清理 / 解释器起不来），全部 verdict=blocked；
 *   ② 环境成立才跑测试，测试失败仍原样透传（否则这道预检会变成"永远 blocked"的挡箭牌）。
 */
import { describe, expect, test } from 'bun:test';

import { judgePyEnv, parseVenvHome } from '../../scripts/ci/pyPytestStep';

const GOOD_CFG = 'home = C:\\some\\python\ninclude-system-site-packages = false\nversion = 3.13.16\n';

describe('pyvenv.cfg 解析', () => {
  test('取得到 home（含 Windows 反斜杠路径）', () => {
    expect(parseVenvHome(GOOD_CFG)).toBe('C:\\some\\python');
  });
  test('没有 home= 行即 null（venv 已损坏）', () => {
    expect(parseVenvHome('include-system-site-packages = false\n')).toBeNull();
    expect(parseVenvHome(null)).toBeNull();
  });
});

describe('解释器可用性判定', () => {
  test('一切正常 → ok / PY_OK', () => {
    const v = judgePyEnv({ cfgText: GOOD_CFG, pythonExists: true, homePythonExists: true, probeOk: true });
    expect(v.verdict).toBe('ok');
    expect(v.code).toBe('PY_OK');
  });

  test('r75 事故同型：home 指向已被清理的 base → blocked / PY_BASE_CLEANED（不是 fail）', () => {
    const v = judgePyEnv({
      cfgText: 'home = C:\\Users\\lenovo\\AppData\\Local\\DoubaoWork\\User Data\\sandbox_runtime\\bases\\fa694f51\\python\n',
      pythonExists: true,
      homePythonExists: false,
      probeOk: false,
      probeOut: 'did not find executable at ...',
    });
    expect(v.verdict).toBe('blocked');
    expect(v.code).toBe('PY_BASE_CLEANED');
    expect(v.detail).toContain('不是代码问题');
    expect(v.detail).toContain('fa694f51');
  });

  test('venv 根本没建 → blocked / PY_VENV_MISSING', () => {
    const v = judgePyEnv({ cfgText: null, pythonExists: false, homePythonExists: null, probeOk: false });
    expect(v.verdict).toBe('blocked');
    expect(v.code).toBe('PY_VENV_MISSING');
  });

  test('pyvenv.cfg 没有 home 行 → blocked / PY_CFG_MALFORMED', () => {
    const v = judgePyEnv({ cfgText: 'version = 3.13.16\n', pythonExists: true, homePythonExists: null, probeOk: true });
    expect(v.verdict).toBe('blocked');
    expect(v.code).toBe('PY_CFG_MALFORMED');
  });

  test('解释器在但起不来（真故障）→ blocked / PY_INTERPRETER_UNUSABLE，且带上被截断的报错', () => {
    const v = judgePyEnv({ cfgText: GOOD_CFG, pythonExists: true, homePythonExists: true, probeOk: false, probeOut: 'Fatal error' });
    expect(v.verdict).toBe('blocked');
    expect(v.code).toBe('PY_INTERPRETER_UNUSABLE');
    expect(v.detail).toContain('Fatal error');
  });

  test('判定顺序：基础目录没了优先判 PY_BASE_CLEANED（不许被后续探测掩盖）', () => {
    const v = judgePyEnv({ cfgText: GOOD_CFG, pythonExists: true, homePythonExists: false, probeOk: false });
    expect(v.code).toBe('PY_BASE_CLEANED');
  });
});
