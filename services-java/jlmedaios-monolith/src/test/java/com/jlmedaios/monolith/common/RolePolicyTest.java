/*
 * 健澜科技 jlmedaios - 角色策略单测（S20-C1）
 *
 * Copyright (c) 杭州健澜科技有限公司
 *
 * 不变量（与 BFF 侧 authz.ts 同口径）：
 *   1. 角色门禁零 admin 豁免；
 *   2. admin 豁免只发生在权限码判定；
 *   3. null 角色拒绝、空 required 放行；
 *   4. ROLE_ 前缀 / 大小写归一。
 */
package com.jlmedaios.monolith.common;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.List;

import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

class RolePolicyTest {

    @Test
    @DisplayName("角色纯成员判定：ROLE_ 前缀与大小写归一，空/null 安全")
    void hasRoleNormalizesPrefixAndCase() {
        assertTrue(RolePolicy.hasRole(List.of("ROLE_DOCTOR"), "doctor"));
        assertTrue(RolePolicy.hasRole(List.of("nurse"), "NURSE"));
        assertFalse(RolePolicy.hasRole(List.of("doctor"), "nurse"));
        assertFalse(RolePolicy.hasRole(List.of(), "doctor"));
        assertFalse(RolePolicy.hasRole(null, "doctor"));
        assertFalse(RolePolicy.hasRole(List.of("doctor"), "  "));
    }

    @Test
    @DisplayName("admin 访问 superadmin 等价入口必须被拒绝（角色门禁零豁免）")
    void adminIsDeniedOnSuperadminRoleGate() {
        RolePolicy.RoleDecision decision = RolePolicy.decideRoleAccess(List.of("admin"), List.of("superadmin"));
        assertFalse(decision.allowed(), "admin 不得因角色身份绕过 superadmin 门禁");
        assertEquals("none", decision.basis());

        // 等价：PHI 角色门禁也不再包含 admin
        assertFalse(RolePolicy.hasAnyRole(List.of("admin"), RolePolicy.PATIENT_PHI_ROLES));
        assertFalse(RolePolicy.hasAnyRole(List.of("ROLE_ADMIN"), RolePolicy.ORDER_ROLES));
        assertFalse(RolePolicy.hasAnyRole(List.of("admin"), RolePolicy.RESULT_ROLES));
    }

    @Test
    @DisplayName("admin 只在权限码判定获得豁免，basis 必须是 admin")
    void adminExemptionOnlyOnPermissionCode() {
        RolePolicy.PermissionDecision decision =
                RolePolicy.decidePermission(List.of("admin"), List.of(), "hl7:write");
        assertTrue(decision.allowed());
        assertEquals("admin", decision.basis());

        RolePolicy.PermissionDecision explicit =
                RolePolicy.decidePermission(List.of("doctor"), List.of("hl7:write"), "hl7:write");
        assertTrue(explicit.allowed());
        assertEquals("explicit", explicit.basis());

        RolePolicy.PermissionDecision denied =
                RolePolicy.decidePermission(List.of("doctor"), List.of("hl7:read"), "hl7:write");
        assertFalse(denied.allowed());
        assertEquals("none", denied.basis());
    }

    @Test
    @DisplayName("decideRoleAccess：null 拒绝、空 required 放行、命中放行")
    void decideRoleAccessSemantics() {
        assertFalse(RolePolicy.decideRoleAccess(null, List.of("doctor")).allowed());

        RolePolicy.RoleDecision unrestricted = RolePolicy.decideRoleAccess(List.of("patient"), List.of());
        assertTrue(unrestricted.allowed(), "空 required 集合 = 不限制（与 authz 同口径）");
        assertEquals("role", unrestricted.basis());

        RolePolicy.RoleDecision hit = RolePolicy.decideRoleAccess(List.of("ROLE_NURSE"), List.of("doctor", "nurse"));
        assertTrue(hit.allowed());
        assertEquals("nurse", hit.code());
        assertEquals("role", hit.basis());
    }

    @Test
    @DisplayName("RoleGate 只做角色门禁：admin 认证通过也拿不到 superadmin 门禁")
    void roleGateDeniesAdmin() {
        RoleGate gate = new RoleGate(List.of("superadmin"));
        assertEquals(List.of("superadmin"), gate.requiredRoles());
        assertFalse(RolePolicy.decideRoleAccess(List.of("ROLE_ADMIN"), gate.requiredRoles()).allowed());

        RoleGate adminGate = new RoleGate(RolePolicy.ADMIN_ROLES);
        assertTrue(RolePolicy.decideRoleAccess(List.of("ROLE_ADMIN"), adminGate.requiredRoles()).allowed(),
                "管理入口要求持有 admin 角色（不是角色豁免）");
    }
}
