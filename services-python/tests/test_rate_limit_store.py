"""
健澜科技 jlmedaios AI 服务 - 限流存储抽象层测试。

锁定契约：
- 内存实现：窗口内计数、超限拒绝、窗口过期重置、桶数量护栏；
- Redis 实现：运行时故障自动降级内存、不阻断业务；
- 工厂：无 REDIS_URL / memory / 连接失败 → 内存实现。
"""

import time

from app.core.rate_limit_store import (
    MemoryRateLimitStore,
    RedisRateLimitStore,
    create_rate_limit_store,
)


def test_memory_store_allows_within_limit():
    store = MemoryRateLimitStore()
    for _ in range(5):
        assert store.consume("api", "k1", 5, 60) is True


def test_memory_store_rejects_over_limit():
    store = MemoryRateLimitStore()
    for _ in range(5):
        store.consume("api", "k1", 5, 60)
    assert store.consume("api", "k1", 5, 60) is False


def test_memory_store_scope_isolation():
    store = MemoryRateLimitStore()
    for _ in range(3):
        store.consume("api", "k1", 3, 60)
    # ip 维度独立计数
    assert store.consume("ip", "k1", 3, 60) is True


def test_memory_store_window_expiry():
    store = MemoryRateLimitStore()
    # 窗口 0 秒 → 立即过期，每次都应放行
    for _ in range(100):
        assert store.consume("api", "k1", 1, 0) is True


def test_memory_store_bucket_cap():
    store = MemoryRateLimitStore(max_buckets=10)
    # 过期桶被驱逐后仍可创建新桶，不抛异常不拒绝服务
    for i in range(50):
        store.consume("api", f"k{i}", 1, 0)
    assert store.consume("api", "kx", 1, 60) is True


class _DeadRedis:
    """模拟运行中途断连的 Redis 客户端。"""

    def eval(self, *args):
        raise ConnectionError("connection lost")

    def ping(self):
        return True

    def close(self):
        pass


def test_redis_store_runtime_fallback():
    """Redis 运行时故障 → 降级内存计数，consume 不抛异常。"""
    store = RedisRateLimitStore(_DeadRedis())
    assert store.consume("api", "k1", 5, 60) is True
    # 降级后按内存语义继续计数
    for _ in range(4):
        store.consume("api", "k1", 5, 60)
    assert store.consume("api", "k1", 5, 60) is False


def test_factory_memory_by_default(monkeypatch):
    monkeypatch.delenv("REDIS_URL", raising=False)
    store = create_rate_limit_store()
    assert isinstance(store, MemoryRateLimitStore)


def test_factory_memory_keyword():
    store = create_rate_limit_store("memory")
    assert isinstance(store, MemoryRateLimitStore)


def test_factory_degrades_on_bad_url():
    store = create_rate_limit_store("redis://127.0.0.1:1/0")
    assert isinstance(store, MemoryRateLimitStore)
