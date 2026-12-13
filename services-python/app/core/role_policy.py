"""
健澜科技 jlmedaios AI 服务 - 角色策略单一出口（Python 侧）

Copyright (c) 杭州健澜科技有限公司
SPDX-License-Identifier: Apache-2.0

【S20-C1】与 BFF 侧 ``src/bff/authz.ts``、Java 侧 ``RolePolicy`` 对齐的同一组不变量：

1. 角色门禁**零 admin 豁免**：``admin`` 不是万能通行证，``decide_role_access`` 只做纯成员判定；
2. admin 豁免**只发生在权限码判定**（``decide_permission`` 的 basis == ``"admin"``）；
3. ``roles is None`` → 拒绝；``required`` 为空 → 放行（不限制）；
4. 本模块是 Python 侧唯一允许出现角色判定的地方，业务模块只能调用
   ``has_role`` / ``has_any_role`` / ``decide_role_access`` / ``decide_permission`` /
   ``enforce_role``，由 ``scripts/ci/authz-bypass-scan.ts`` 的 Python 规则做静态棘轮。

盘点结论（S20-C1 实测）：本服务此前没有任何内联角色判定（静态扫描命中 0 处），
因此本轮把"唯一出口"先建起来并接入依赖工厂，供后续端点按需使用；
未改动任何业务端点的鉴权契约。
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Callable, Iterable, Optional

from fastapi import Depends, HTTPException

ADMIN = "admin"
SUPERADMIN = "superadmin"
ROLE_PREFIX = "ROLE_"

# PHI 端点角色门禁（不含 admin：admin 只能经权限码进入）
PATIENT_PHI_ROLES = ("patient", "doctor", "nurse", "pharmacist")
ORDER_ROLES = ("doctor", "nurse", "pharmacist")
RESULT_ROLES = ("doctor", "technician")
ADMIN_ROLES = (ADMIN,)

# 健康画像只读快照权限码（S24-C2）：与 BFF `patient_profile:read`、Java `RolePolicy.PATIENT_PROFILE_READ` 逐字一致。
# 临床角色默认不含（PROFILE_READ_DEFAULT_ROLES 为空），须显式授权；admin 豁免只发生在权限码判定。
PATIENT_PROFILE_READ = "patient_profile:read"
PROFILE_READ_DEFAULT_ROLES: tuple[str, ...] = ()


@dataclass(frozen=True)
class RoleDecision:
    """角色门禁判定结果（basis 只能是 role / none）。"""

    code: str
    allowed: bool
    basis: str


@dataclass(frozen=True)
class PermissionDecision:
    """权限码判定结果（basis 只能是 admin / explicit / none）。"""

    code: str
    allowed: bool
    basis: str


def normalize(roles_or_authorities: Optional[Iterable[str]]) -> frozenset[str]:
    """归一化：去空白、去 ROLE_ 前缀、转小写；None → 空集。"""
    if roles_or_authorities is None:
        return frozenset()
    out: set[str] = set()
    for raw in roles_or_authorities:
        if raw is None:
            continue
        value = raw.strip()
        if not value:
            continue
        if value[: len(ROLE_PREFIX)].upper() == ROLE_PREFIX:
            value = value[len(ROLE_PREFIX) :]
        if value:
            out.add(value.lower())
    return frozenset(out)


def has_role(roles: Optional[Iterable[str]], code: str) -> bool:
    """纯成员判定，**不含任何 admin 豁免**。"""
    if not code or not code.strip():
        return False
    return code.strip().lower() in normalize(roles)


def has_any_role(roles: Optional[Iterable[str]], required: Iterable[str]) -> bool:
    """纯成员判定，任一命中即通过；**不含任何 admin 豁免**。"""
    return decide_role_access(roles, required).allowed


def decide_role_access(roles: Optional[Iterable[str]], required: Optional[Iterable[str]]) -> RoleDecision:
    """角色门禁：roles is None → 拒绝；required 为空 → 放行；命中 → 放行；否则拒绝。"""
    if roles is None:
        return RoleDecision("", False, "none")
    required_list = list(required or ())
    if not required_list:
        return RoleDecision("", True, "role")
    normalized = normalize(roles)
    for code in required_list:
        if code and code.strip() and code.strip().lower() in normalized:
            return RoleDecision(code, True, "role")
    return RoleDecision(",".join(required_list), False, "none")


def decide_permission(
    roles: Optional[Iterable[str]],
    permissions: Optional[Iterable[str]],
    required_code: str,
) -> PermissionDecision:
    """权限码判定：admin 豁免**只在这里**（basis == "admin"）。"""
    if not required_code or not required_code.strip():
        return PermissionDecision("", False, "none")
    if has_role(roles, ADMIN):
        return PermissionDecision(required_code, True, "admin")
    for permission in permissions or ():
        if permission is not None and permission.strip() == required_code.strip():
            return PermissionDecision(required_code, True, "explicit")
    return PermissionDecision(required_code, False, "none")


def enforce_role(roles: Optional[Iterable[str]], required: Iterable[str], *, code: int = 403) -> None:
    """FastAPI 依赖用守卫：不满足角色门禁即抛 HTTPException（默认 403）。"""
    if not decide_role_access(roles, required).allowed:
        raise HTTPException(status_code=code, detail="Forbidden: role gate denied")


def enforce_permission(
    roles: Optional[Iterable[str]],
    permissions: Optional[Iterable[str]],
    required_code: str,
    *,
    code: int = 403,
) -> None:
    """权限码守卫（S24-C2）：判定只经 ``decide_permission``，不在这里复制任何规则。

    ``roles is None`` 视为未认证（由调用方映射 401，缺省 403）；权限码不满足 → 403。
    """
    if roles is None:
        raise HTTPException(status_code=code, detail="Forbidden: permission gate denied")
    if not decide_permission(roles, permissions, required_code).allowed:
        raise HTTPException(status_code=403, detail="Forbidden: permission gate denied")


def make_permission_dependency(
    required_code: str,
    roles_provider: Optional[Callable[[], Optional[Iterable[str]]]] = None,
    permissions_provider: Optional[Callable[[], Optional[Iterable[str]]]] = None,
    *,
    unauthenticated_code: int = 401,
):
    """生成权限码 FastAPI 依赖工厂（端点级用法）。

    - 只传 ``required_code``：返回守卫 ``dependency(roles, permissions)``，供上层组装/手调；
    - 传 ``roles_provider`` / ``permissions_provider``（FastAPI 依赖函数）：返回的守卫以
      ``Depends`` 注入，可直接挂到 ``dependencies=[Depends(gate)]``；
    - ``roles`` 为 None 即未认证 → ``unauthenticated_code``（默认 401），区别于「已认证但无码」的 403。
    """
    if roles_provider is None and permissions_provider is None:

        def dependency(
            roles: Optional[Iterable[str]] = None,
            permissions: Optional[Iterable[str]] = None,
        ) -> None:
            enforce_permission(roles, permissions, required_code)

        return dependency

    def dependency(
        roles: Optional[Iterable[str]] = Depends(roles_provider) if roles_provider else None,
        permissions: Optional[Iterable[str]] = Depends(permissions_provider) if permissions_provider else None,
    ) -> None:
        if roles is None:
            raise HTTPException(status_code=unauthenticated_code, detail="Unauthorized: not authenticated")
        enforce_permission(roles, permissions, required_code)

    return dependency


def make_role_dependency(required: Iterable[str], roles_provider: Optional[Callable[[], Optional[Iterable[str]]]] = None):
    """生成 FastAPI 依赖工厂。

    - 不传 ``roles_provider``：返回可直接调用的守卫 ``dependency(roles)``，
      适合在业务代码里手动调用或由上层组装（角色来源由调用方负责）；
    - 传入 ``roles_provider``（一个 FastAPI 依赖函数，返回角色列表）：返回的
      守卫会以 ``Depends(roles_provider)`` 注入角色，可直接挂到
      ``dependencies=[Depends(gate)]`` —— 这是端点级用法，避免把 ``roles``
      误当成查询参数（S21-C3 端点测试暴露的问题）。

    两种用法共用同一个出口判定（``enforce_role`` → ``decide_role_access``），
    不复制任何规则。
    """
    required_roles = tuple(required)

    if roles_provider is None:

        def dependency(roles: Optional[Iterable[str]] = None) -> None:
            enforce_role(roles, required_roles)

        return dependency

    def dependency(roles: Optional[Iterable[str]] = Depends(roles_provider)) -> None:
        enforce_role(roles, required_roles)

    return dependency
