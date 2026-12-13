"""
健澜AI原生医院操作系统OS - 角色策略单测（S20-C1）

不变量与 BFF 侧 authz.ts、Java 侧 RolePolicy 同口径：
- 角色门禁零 admin 豁免；
- admin 豁免只发生在权限码判定；
- None 拒绝、空 required 放行、ROLE_ 前缀归一；
- FastAPI 依赖守卫在 admin 访问 superadmin 等价入口时返回 403。

Copyright (c) 2026 杭州健澜科技有限公司
SPDX-License-Identifier: Apache-2.0
"""

import pytest
from fastapi import HTTPException

from app.core.role_policy import (
    ADMIN_ROLES,
    ORDER_ROLES,
    PATIENT_PHI_ROLES,
    RESULT_ROLES,
    decide_permission,
    decide_role_access,
    enforce_role,
    has_any_role,
    has_role,
    make_role_dependency,
    normalize,
)


def test_normalize_strips_role_prefix_and_case():
    assert normalize(["ROLE_DOCTOR", " Nurse "]) == frozenset({"doctor", "nurse"})
    assert normalize(None) == frozenset()
    assert normalize(["", "  "]) == frozenset()


def test_has_role_is_pure_membership_without_admin_exemption():
    assert has_role(["ROLE_DOCTOR"], "doctor") is True
    assert has_role(["doctor"], "nurse") is False
    assert has_role(None, "doctor") is False
    assert has_role([], "doctor") is False


def test_admin_is_denied_on_superadmin_equivalent_role_gate():
    decision = decide_role_access(["admin"], ["superadmin"])
    assert decision.allowed is False
    assert decision.basis == "none"

    # PHI / 医嘱 / 报告角色门禁清单不再包含 admin
    assert has_any_role(["admin"], PATIENT_PHI_ROLES) is False
    assert has_any_role(["ROLE_ADMIN"], ORDER_ROLES) is False
    assert has_any_role(["admin"], RESULT_ROLES) is False
    assert "admin" not in PATIENT_PHI_ROLES


def test_decide_role_access_null_denies_and_empty_required_allows():
    assert decide_role_access(None, ["doctor"]).allowed is False

    unrestricted = decide_role_access(["patient"], [])
    assert unrestricted.allowed is True
    assert unrestricted.basis == "role"

    hit = decide_role_access(["ROLE_NURSE"], ["doctor", "nurse"])
    assert hit.allowed is True
    assert hit.code == "nurse"


def test_admin_exemption_only_on_permission_code():
    decision = decide_permission(["admin"], [], "hl7:write")
    assert decision.allowed is True
    assert decision.basis == "admin"

    explicit = decide_permission(["doctor"], ["hl7:write"], "hl7:write")
    assert explicit.allowed is True
    assert explicit.basis == "explicit"

    denied = decide_permission(["doctor"], ["hl7:read"], "hl7:write")
    assert denied.allowed is False
    assert denied.basis == "none"


def test_enforce_role_raises_403_for_admin_on_superadmin_gate():
    with pytest.raises(HTTPException) as exc:
        enforce_role(["admin"], ["superadmin"])
    assert exc.value.status_code == 403

    with pytest.raises(HTTPException) as exc:
        enforce_role(None, ADMIN_ROLES)
    assert exc.value.status_code == 403

    # 持有 admin 角色进入管理入口是"要求持有"，不是豁免
    enforce_role(["ROLE_ADMIN"], ADMIN_ROLES)


def test_make_role_dependency_is_callable_guard():
    dep = make_role_dependency(["superadmin"])
    with pytest.raises(HTTPException) as exc:
        dep(["admin"])
    assert exc.value.status_code == 403
    dep(["superadmin"])
