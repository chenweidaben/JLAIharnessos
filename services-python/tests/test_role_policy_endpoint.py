"""
健澜AI原生医院操作系统OS - 角色门禁端点级 403 用例（S21-C3）

目的：把 `enforce_role` 放进真实 FastAPI 依赖链，证明「admin 访问 superadmin 等价入口」
在 HTTP 层确实返回 **403**（而不是 500 / 200 / 静默放行）。

说明：本文件只在测试内自建最小 FastAPI 应用（不挂到 `app.main`），
避免改动任何业务端点的既有鉴权契约；规则本身仍全部来自 `app/core/role_policy.py`
（唯一出口），测试不复制判定逻辑。

Copyright (c) 2026 杭州健澜科技有限公司
SPDX-License-Identifier: Apache-2.0
"""

from typing import List, Optional

from fastapi import Depends, FastAPI, Header
from fastapi.testclient import TestClient

from app.core.role_policy import enforce_role, make_role_dependency


def _roles_from_header(x_test_roles: Optional[str] = Header(default=None)) -> Optional[List[str]]:
    """测试用角色来源：`X-Test-Roles: admin,doctor`；缺省即 None（未认证语义）。"""
    if x_test_roles is None:
        return None
    return [part.strip() for part in x_test_roles.split(",") if part.strip()]


def _superadmin_gate(roles: Optional[List[str]] = Depends(_roles_from_header)) -> None:
    enforce_role(roles, ("superadmin",))


app = FastAPI(title="role-gate-endpoint-test")
client = TestClient(app)


@app.get("/superadmin-only", dependencies=[Depends(_superadmin_gate)])
def superadmin_only() -> dict:
    return {"ok": True}


@app.get("/admin-only", dependencies=[Depends(make_role_dependency(("admin",), _roles_from_header))])
def admin_only() -> dict:
    return {"ok": True}


def test_admin_is_403_on_superadmin_endpoint():
    resp = client.get("/superadmin-only", headers={"X-Test-Roles": "admin"})
    assert resp.status_code == 403
    assert resp.json()["detail"] == "Forbidden: role gate denied"


def test_role_prefix_admin_is_also_403_on_superadmin_endpoint():
    resp = client.get("/superadmin-only", headers={"X-Test-Roles": "ROLE_ADMIN,doctor"})
    assert resp.status_code == 403


def test_superadmin_passes_superadmin_endpoint():
    resp = client.get("/superadmin-only", headers={"X-Test-Roles": "ROLE_SUPERADMIN"})
    assert resp.status_code == 200
    assert resp.json() == {"ok": True}


def test_missing_roles_header_is_403_not_500():
    resp = client.get("/superadmin-only")
    assert resp.status_code == 403


def test_admin_role_is_requirement_not_exemption_on_admin_endpoint():
    """持有 admin 进入 admin 入口是「要求持有」，不是豁免；只持有 doctor 必须 403。"""
    ok = client.get("/admin-only", headers={"X-Test-Roles": "admin"})
    assert ok.status_code == 200

    denied = client.get("/admin-only", headers={"X-Test-Roles": "doctor"})
    assert denied.status_code == 403
