/*
 * 健澜科技 jlmedaios - 健康画像权限码 `patient_profile:read` 判定（S24-C2）
 *
 * Copyright (c) 杭州健澜科技有限公司
 *
 * 口径（与 BFF authz.ts、Python role_policy 同源）：
 *   1. 显式权限码 → allowed，basis='explicit'；
 *   2. admin 豁免**只**发生在权限码判定 → basis='admin'；
 *   3. 临床角色默认不含该码（PROFILE_READ_DEFAULT_ROLES 为空），无码即拒绝（对应 HTTP 403）；
 *   4. 未认证（authorities 全空）→ 拒绝（401 由 Spring Security 认证层给出，策略层只回答授权）。
 */
package com.jlmedaios.monolith.common;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.List;

import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.springframework.security.core.authority.SimpleGrantedAuthority;

class PatientProfilePermissionTest {

    @Test
    @DisplayName("权限码逐字一致，且临床角色默认不含")
    void codeConstantAndDefaultRoles() {
        assertEquals("patient_profile:read", RolePolicy.PATIENT_PROFILE_READ);
        assertTrue(RolePolicy.PROFILE_READ_DEFAULT_ROLES.isEmpty());
    }

    @Test
    @DisplayName("显式持码 → explicit；admin → admin 豁免；医生无码 → 拒绝")
    void decidePermissionMatrix() {
        RolePolicy.PermissionDecision explicit = RolePolicy.decidePermission(
                List.of("ROLE_doctor"), List.of(RolePolicy.PATIENT_PROFILE_READ), RolePolicy.PATIENT_PROFILE_READ);
        assertTrue(explicit.allowed());
        assertEquals("explicit", explicit.basis());

        RolePolicy.PermissionDecision admin = RolePolicy.decidePermission(
                List.of("ROLE_admin"), List.of(), RolePolicy.PATIENT_PROFILE_READ);
        assertTrue(admin.allowed(), "admin 豁免只发生在权限码判定");
        assertEquals("admin", admin.basis());

        RolePolicy.PermissionDecision denied = RolePolicy.decidePermission(
                List.of("ROLE_doctor", "ROLE_nurse"), List.of("anchor_review:read"), RolePolicy.PATIENT_PROFILE_READ);
        assertFalse(denied.allowed(), "临床角色默认不含画像码，无码必须拒绝（403 语义）");
        assertEquals("none", denied.basis());
    }

    @Test
    @DisplayName("PermissionGate：未认证拒绝；持码通过；admin 通过；admin 角色身份不进入角色门禁")
    void permissionGateDecision() {
        PermissionGate gate = new PermissionGate(RolePolicy.PATIENT_PROFILE_READ);
        assertEquals(RolePolicy.PATIENT_PROFILE_READ, gate.requiredCode());

        // 未认证：认证对象为 null
        assertFalse(gate.check(() -> null, null).isGranted());

        // 持码：JWT 权限码以无前缀 authority 进入
        org.springframework.security.authentication.UsernamePasswordAuthenticationToken withCode =
                new org.springframework.security.authentication.UsernamePasswordAuthenticationToken(
                        "u1", null, List.of(new SimpleGrantedAuthority("ROLE_doctor"),
                                new SimpleGrantedAuthority(RolePolicy.PATIENT_PROFILE_READ)));
        assertTrue(gate.check(() -> withCode, null).isGranted());

        // admin：仅凭角色身份也能进——但这是权限码豁免，不是角色门禁豁免
        org.springframework.security.authentication.UsernamePasswordAuthenticationToken adminOnly =
                new org.springframework.security.authentication.UsernamePasswordAuthenticationToken(
                        "u2", null, List.of(new SimpleGrantedAuthority("ROLE_admin")));
        assertTrue(gate.check(() -> adminOnly, null).isGranted());

        // 医生无码：拒绝（403 语义）
        org.springframework.security.authentication.UsernamePasswordAuthenticationToken doctorNoCode =
                new org.springframework.security.authentication.UsernamePasswordAuthenticationToken(
                        "u3", null, List.of(new SimpleGrantedAuthority("ROLE_doctor")));
        assertFalse(gate.check(() -> doctorNoCode, null).isGranted());

        // 空权限码构造必须失败（fail-closed）
        assertThrows(IllegalArgumentException.class, () -> new PermissionGate("  "));
    }

    @Test
    @DisplayName("角色门禁仍然零 admin 豁免：admin 不得凭角色进 PHI 角色集合")
    void roleGateStillHasNoAdminExemption() {
        assertFalse(RolePolicy.hasAnyRole(List.of("admin"), RolePolicy.PATIENT_PHI_ROLES));
        assertEquals("none",
                RolePolicy.decideRoleAccess(List.of("ROLE_ADMIN"), RolePolicy.PATIENT_PHI_ROLES).basis());
    }
}
