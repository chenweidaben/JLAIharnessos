/*
 * 健澜科技 jlmedaios - 权限码门禁适配器（S24-C2）
 *
 * Copyright (c) 杭州健澜科技有限公司
 *
 * 与 {@link RoleGate} 的分工：
 *   - RoleGate：角色门禁，**零 admin 豁免**；
 *   - PermissionGate：权限码门禁，admin 豁免**只在这里**（委托 RolePolicy.decidePermission，
 *     basis='admin'），其余凭显式权限码（JWT 的 permissions claim 以 authority 形式进入）。
 *
 * 用于 `patient_profile:read`（健康画像只读快照）：临床角色默认不含该码，须显式授权。
 */
package com.jlmedaios.monolith.common;

import java.util.List;
import java.util.function.Supplier;

import org.springframework.security.authorization.AuthorizationDecision;
import org.springframework.security.authorization.AuthorizationManager;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.GrantedAuthority;
import org.springframework.security.web.access.intercept.RequestAuthorizationContext;

public final class PermissionGate implements AuthorizationManager<RequestAuthorizationContext> {

    private final String requiredCode;

    public PermissionGate(String requiredCode) {
        if (requiredCode == null || requiredCode.isBlank()) {
            throw new IllegalArgumentException("PermissionGate 需要非空权限码");
        }
        this.requiredCode = requiredCode.trim();
    }

    public String requiredCode() {
        return requiredCode;
    }

    @Override
    public AuthorizationDecision check(Supplier<Authentication> authenticationSupplier,
                                       RequestAuthorizationContext context) {
        Authentication authentication = authenticationSupplier == null ? null : authenticationSupplier.get();
        if (authentication == null || !authentication.isAuthenticated()) {
            return new AuthorizationDecision(false);
        }
        List<String> authorities = authentication.getAuthorities() == null
                ? List.of()
                : authentication.getAuthorities().stream()
                        .map(GrantedAuthority::getAuthority)
                        .filter(java.util.Objects::nonNull)
                        .toList();
        // authorities 同时承载角色（ROLE_ 前缀）与权限码（无前缀），由 RolePolicy 归一化区分
        return new AuthorizationDecision(
                RolePolicy.decidePermission(authorities, authorities, requiredCode).allowed());
    }
}
