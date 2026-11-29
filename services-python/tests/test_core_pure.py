"""
健澜AI原生医院操作系统OS - core 纯函数单元测试。

覆盖无 IO、无定时器、可确定性断言的纯判定/脱敏/限流计数分支：
- config.is_forbidden 境外 endpoint 合规判定
- sensitive.mask_phi PHI 正则脱敏
- audit_middleware._mask_token Bearer 脱敏
- rate_limit_store 键命名、内存固定窗口计数、Redis 计数判定（注入 mock 客户端）

Copyright (c) 2026 杭州健澜科技有限公司
SPDX-License-Identifier: Apache-2.0
"""

from app.core.config import is_forbidden
from app.core.sensitive import mask_phi
from app.core.audit_middleware import _mask_token
from app.core.rate_limit_store import (
    _cache_key,
    MemoryRateLimitStore,
    RedisRateLimitStore,
)


class _FakeRedis:
    """最小 Protocol 占位：eval 返回自增计数，记录入参便于断言键名/TTL/步长。"""

    def __init__(self) -> None:
        self.calls: list[tuple[str, int, str]] = []

    def eval(self, script: str, numkeys: int, *args: str) -> int:
        self.calls.append((args[0], int(args[1]), int(args[2])))
        return len(self.calls)

    def ping(self) -> bool:
        return True

    def close(self) -> None:
        pass


# ---------- is_forbidden ----------


def test_is_forbidden_matches_forbidden_endpoint_prefix():
    for endpoint in [
        "https://api.openai.com",
        "https://api.anthropic.com",
        "https://generativelanguage.googleapis.com",
        "https://api.cohere.com",
    ]:
        assert is_forbidden(endpoint) is True
        assert is_forbidden(endpoint + "/v1/chat/completions") is True


def test_is_forbidden_allows_local_vllm_and_plain_text():
    assert is_forbidden("http://vllm:8000/v1") is False
    assert is_forbidden("") is False
    assert is_forbidden("https://example.com/health") is False


# ---------- mask_phi ----------


def test_mask_phi_empty_passthrough():
    assert mask_phi("") == ""
    assert mask_phi(None) is None


def test_mask_phi_id_card_digits_and_x():
    assert mask_phi("身份证 330102199001011234 记录") == "身份证 *** 记录"
    assert mask_phi("33010219900101123X") == "***"


def test_mask_phi_mobile_phone():
    assert mask_phi("联系 13812345678 复诊") == "联系 *** 复诊"


def test_mask_phi_patient_name():
    # 简单规则："患者/病人" 后接 2-3 个汉字整体脱敏；尾部再跟汉字时按贪婪量词截断
    assert mask_phi("患者张三") == "患者***"
    assert mask_phi("病人李四") == "病人***"


def test_mask_phi_plain_text_unchanged():
    text = "主诉咳嗽三天，无发热"
    assert mask_phi(text) == text


# ---------- _mask_token ----------


def test_mask_token_missing_or_non_bearer_is_none():
    assert _mask_token("") == "none"
    assert _mask_token(None) == "none"
    assert _mask_token("Basic abc123") == "none"


def test_mask_token_long_token_keeps_first_four():
    assert _mask_token("Bearer sk_mock_abc123") == "sk_m****"


def test_mask_token_short_token_is_masked():
    assert _mask_token("Bearer ab") == "****"


# ---------- _cache_key ----------


def test_cache_key_naming():
    assert _cache_key("api_key", "k-1") == "jianlan:ratelimit:api_key:k-1"


# ---------- MemoryRateLimitStore ----------


def test_memory_store_allows_until_limit_then_blocks():
    store = MemoryRateLimitStore()
    assert store.consume("api_key", "u1", limit=2, window_sec=60) is True
    assert store.consume("api_key", "u1", limit=2, window_sec=60) is True
    assert store.consume("api_key", "u1", limit=2, window_sec=60) is False
    store.close()


def test_memory_store_isolates_by_identity_and_scope():
    store = MemoryRateLimitStore()
    store.consume("api_key", "u1", limit=1, window_sec=60)
    assert store.consume("api_key", "u1", limit=1, window_sec=60) is False
    # 不同身份独立计数
    assert store.consume("api_key", "u2", limit=1, window_sec=60) is True
    # 不同范围独立计数
    assert store.consume("ip", "u1", limit=1, window_sec=60) is True
    store.close()


# ---------- RedisRateLimitStore ----------


def test_redis_store_count_vs_limit_and_key_args():
    fake = _FakeRedis()
    store = RedisRateLimitStore(fake)
    # limit=2：第 1、2 次放行，第 3 次超限
    assert store.consume("api_key", "k1", limit=2, window_sec=60) is True
    assert store.consume("api_key", "k1", limit=2, window_sec=60) is True
    assert store.consume("api_key", "k1", limit=2, window_sec=60) is False

    key, ttl_ms, step = fake.calls[0]
    assert key == "jianlan:ratelimit:api_key:k1"
    assert ttl_ms == 60 * 1000
    assert step == 1
    store.close()
