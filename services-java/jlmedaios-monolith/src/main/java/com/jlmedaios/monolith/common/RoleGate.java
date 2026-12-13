/*
 * 健澜科技 jlmedaios - Spring Security 角色门禁适配器
 *
 * Copyright (c) 杭州健澜科技有限公司
 *
 * 【S20-C1】把 Spring 的 hasRole/hasAnyRole 表达式统一改为委托 {@link RolePolicy}：
 *   - 角色门禁零 admin 豁免（admin 不再出现在 /api/patient、/api/order、/api/result 的角色清单里）；
 *   - admin 进入管理入口靠"持有 admin 角色"（ADMIN_ROLES），不是豁免；
 *   - 权限码级 admin 豁免由 RolePolicy.decidePermission 承担。
 */
package com.jlmedaios.monolith.common;

import java.util.Collection;
import java.util.List;
import java.util.function.Supplier;

import org.springframework.security.authorization.AuthorizationDecision;
import org.springframework.security.authorization.AuthorizationManager;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.GrantedAuthority;
import org.springframework.security.web.access.intercept.RequestAuthorizationContext;

/**
 * 角色门禁：取 Authentication 的 authorities，交给 RolePolicy.decideRoleAccess 判定。
 */
public final class RoleGate implements AuthorizationManager<RequestAuthorizationContext> {

    private final List<String> requiredRoles;

    public RoleGate(Collection<String> requiredRoles) {
        this.requiredRoles = List.copyOf(requiredRoles);
    }

    public List<String> requiredRoles() {
        return requiredRoles;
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
        return new AuthorizationDecision(RolePolicy.decideRoleAccess(authorities, requiredRoles).allowed());
    }
}
