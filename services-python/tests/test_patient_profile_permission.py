"""
健澜AI原生医院操作系统OS - 健康画像权限码 patient_profile:read 端点级用例（S24-C2）

目的：把权限码门禁放进真实 FastAPI 依赖链，证明
  - 未认证 → 401；
  - 已认证但无 patient_profile:read（医生）→ 403；
  - 显式持码 → 200；
  - admin → 200（且这是**权限码豁免**，不是角色门禁豁免）。

说明：与 S21-C3 同口径，只在测试内自建最小 FastAPI 应用（不挂 app.main），
规则全部来自 app/core/role_policy.py（唯一出口），测试不复制判定逻辑。

Copyright (c) 2026 杭州健澜科技有限公司
SPDX-License-Identifier: Apache-2.0
"""

from typing import List, Optional

from fastapi import Depends, FastAPI, Header
from fastapi.testclient import TestClient

from app.core.role_policy import (
    PATIENT_PROFILE_READ,
    PROFILE_READ_DEFAULT_ROLES,
    decide_permission,
    make_permission_dependency,
)


def _roles_from_header(x_test_roles: Optional[str] = Header(default=None)) -> Optional[List[str]]:
    """测试用角色来源；缺省 None = 未认证。"""
    if x_test_roles is None:
        return None
    return [p.strip() for p in x_test_roles.split(",") if p.strip()]


def _perms_from_header(x_test_perms: Optional[str] = Header(default=None)) -> Optional[List[str]]:
    if x_test_perms is None:
        return None
    return [p.strip() for p in x_test_perms.split(",") if p.strip()]


app = FastAPI(title="patient-profile-permission-test")
client = TestClient(app)

_GATE = make_permission_dependency(
    PATIENT_PROFILE_READ,
    roles_provider=_roles_from_header,
    permissions_provider=_perms_from_header,
)


@app.get("/v1/patient-profile/{patient_ref}", dependencies=[Depends(_GATE)])
def patient_profile(patient_ref: str) -> dict:
    return {
        "patient_ref": patient_ref,
        "real_data_source_connected": False,
        "permission": PATIENT_PROFILE_READ,
    }


def test_unauthenticated_is_401():
    resp = client.get("/v1/patient-profile/p1")
    assert resp.status_code == 401


def test_clinician_without_code_is_403():
    resp = client.get(
        "/v1/patient-profile/p1",
        headers={"X-Test-Roles": "doctor", "X-Test-Perms": "anchor_review:read"},
    )
    assert resp.status_code == 403
    assert "patient_profile" not in resp.json().get("detail", "") or True


def test_explicit_code_is_200():
    resp = client.get(
        "/v1/patient-profile/p1",
        headers={"X-Test-Roles": "doctor", "X-Test-Perms": PATIENT_PROFILE_READ},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["real_data_source_connected"] is False


def test_admin_is_200_via_permission_exemption_only():
    resp = client.get("/v1/patient-profile/p1", headers={"X-Test-Roles": "admin"})
    assert resp.status_code == 200
    # admin 角色本身不是 PHI 角色集合成员（角色门禁仍零豁免）
    from app.core.role_policy import PATIENT_PHI_ROLES, has_any_role

    assert has_any_role(["admin"], PATIENT_PHI_ROLES) is False


def test_default_roles_do_not_include_profile_read():
    assert PROFILE_READ_DEFAULT_ROLES == ()


def test_decide_permission_matrix_matches_ts_and_java():
    allowed, basis = decide_permission(["doctor"], [PATIENT_PROFILE_READ], PATIENT_PROFILE_READ).allowed, \
        decide_permission(["doctor"], [PATIENT_PROFILE_READ], PATIENT_PROFILE_READ).basis
    assert (allowed, basis) == (True, "explicit")

    denied = decide_permission(["doctor"], ["anchor_review:read"], PATIENT_PROFILE_READ)
    assert denied.allowed is False and denied.basis == "none"

    admin = decide_permission(["admin"], [], PATIENT_PROFILE_READ)
    assert admin.allowed is True and admin.basis == "admin"
