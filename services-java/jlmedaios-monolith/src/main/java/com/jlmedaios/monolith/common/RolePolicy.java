/*
 * 健澜科技 jlmedaios - 角色策略单一出口（Java 侧）
 *
 * Copyright (c) 杭州健澜科技有限公司
 *
 * 【S20-C1】与 BFF 侧 `src/bff/authz.ts` 对齐的不变量：
 *   1. 角色门禁**零 admin 豁免**：`admin` 不是万能通行证，`decideRoleAccess` 只做纯成员判定；
 *   2. admin 豁免**只发生在权限码判定**（`decidePermission` 的 basis='admin'）；
 *   3. 空 required 集合 = 不限制（与 authz.decideRoleAccess 同口径）；
 *   4. 本类是 Java 侧唯一允许出现角色判定的地方，其余模块只能经由本类或 RoleGate 判定，
 *      由 `scripts/ci/authz-bypass-scan.ts` 的 Java 规则做静态棘轮。
 */
package com.jlmedaios.monolith.common;

import java.util.Collection;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Objects;
import java.util.Set;

/**
 * 角色 / 权限判定单一出口（纯函数，无 Spring 依赖，可单测）。
 */
public final class RolePolicy {

    /** Spring Security 的 ROLE_ 前缀（JwtAuthenticationFilter 写入 authorities 时使用）。 */
    public static final String ROLE_PREFIX = "ROLE_";

    public static final String ADMIN = "admin";
    public static final String SUPERADMIN = "superadmin";

    /** PHI 端点角色门禁（**不含 admin**：admin 只能通过权限码进入）。 */
    public static final List<String> PATIENT_PHI_ROLES = List.of("patient", "doctor", "nurse", "pharmacist");
    public static final List<String> ORDER_ROLES = List.of("doctor", "nurse", "pharmacist");
    public static final List<String> RESULT_ROLES = List.of("doctor", "technician");
    /** 管理入口是"要求 admin 角色"的门禁，不是豁免。 */
    public static final List<String> ADMIN_ROLES = List.of(ADMIN);

    /**
     * 健康画像只读快照权限码（S24-C2）：与 BFF `HEALTH_PROFILE_PERMISSIONS.READ`
     * 和 Python `PATIENT_PROFILE_READ` 逐字一致。
     *
     * <p>临床角色默认不含该码（{@link #PROFILE_READ_DEFAULT_ROLES} 为空），须显式授权；
     * admin 只能经权限码判定（{@link #decidePermission} 的 basis='admin'）进入，
     * 不能靠角色门禁绕过。</p>
     */
    public static final String PATIENT_PROFILE_READ = "patient_profile:read";

    /** 默认自动授予画像读权限的角色清单（空：临床角色默认不含）。 */
    public static final List<String> PROFILE_READ_DEFAULT_ROLES = List.of();

    private RolePolicy() {
    }

    /** 角色判定结果：basis ∈ role / none（不出现 admin）。 */
    public record RoleDecision(String code, boolean allowed, String basis) {
    }

    /** 权限码判定结果：basis ∈ admin / explicit / none（admin 豁免只在这里）。 */
    public record PermissionDecision(String code, boolean allowed, String basis) {
    }

    /** 归一化：去空白、去 ROLE_ 前缀、转小写、去重（保序）。 */
    public static Set<String> normalize(Collection<String> rolesOrAuthorities) {
        if (rolesOrAuthorities == null || rolesOrAuthorities.isEmpty()) {
            return Set.of();
        }
        Set<String> out = new LinkedHashSet<>();
        for (String raw : rolesOrAuthorities) {
            if (raw == null) {
                continue;
            }
            String trimmed = raw.trim();
            if (trimmed.isEmpty()) {
                continue;
            }
            if (trimmed.regionMatches(true, 0, ROLE_PREFIX, 0, ROLE_PREFIX.length())) {
                trimmed = trimmed.substring(ROLE_PREFIX.length());
            }
            if (!trimmed.isEmpty()) {
                out.add(trimmed.toLowerCase(Locale.ROOT));
            }
        }
        return Set.copyOf(out);
    }

    /** 纯成员判定，**不含任何 admin 豁免**。 */
    public static boolean hasRole(Collection<String> roles, String roleCode) {
        if (roleCode == null || roleCode.isBlank()) {
            return false;
        }
        return normalize(roles).contains(roleCode.trim().toLowerCase(Locale.ROOT));
    }

    /** 纯成员判定，任一命中即通过；**不含任何 admin 豁免**。 */
    public static boolean hasAnyRole(Collection<String> roles, Collection<String> requiredRoles) {
        return decideRoleAccess(roles, requiredRoles).allowed();
    }

    /**
     * 角色门禁：null 角色 → 拒绝；空 required → 放行（不限制）；命中 → 放行；否则拒绝。
     * admin 不是角色豁免，`["admin"]` 访问 `["superadmin"]` 必须被拒绝。
     */
    public static RoleDecision decideRoleAccess(Collection<String> roles, Collection<String> requiredRoles) {
        if (roles == null) {
            return new RoleDecision("", false, "none");
        }
        if (requiredRoles == null || requiredRoles.isEmpty()) {
            return new RoleDecision("", true, "role");
        }
        Set<String> normalized = normalize(roles);
        for (String required : requiredRoles) {
            if (required == null || required.isBlank()) {
                continue;
            }
            if (normalized.contains(required.trim().toLowerCase(Locale.ROOT))) {
                return new RoleDecision(required, true, "role");
            }
        }
        return new RoleDecision(String.join(",", requiredRoles), false, "none");
    }

    /**
     * 权限码判定：admin 豁免**只在这里**（basis='admin'）；其余走显式权限码。
     */
    public static PermissionDecision decidePermission(Collection<String> roles,
                                                     Collection<String> permissions,
                                                     String requiredCode) {
        if (requiredCode == null || requiredCode.isBlank()) {
            return new PermissionDecision("", false, "none");
        }
        if (hasRole(roles, ADMIN)) {
            return new PermissionDecision(requiredCode, true, "admin");
        }
        if (permissions != null) {
            for (String permission : permissions) {
                if (permission != null && Objects.equals(permission.trim(), requiredCode.trim())) {
                    return new PermissionDecision(requiredCode, true, "explicit");
                }
            }
        }
        return new PermissionDecision(requiredCode, false, "none");
    }
}
