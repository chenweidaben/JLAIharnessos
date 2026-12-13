/*
 * 健澜科技 jlmedaios - 多租户管理 Service（S21-C1 补齐）
 *
 * Copyright (c) 杭州健澜科技有限公司
 */
package com.jlmedaios.monolith.multi_tenant.service;

import com.jlmedaios.monolith.multi_tenant.entity.TenantInfo;
import org.springframework.stereotype.Service;

import java.time.LocalDate;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicLong;

/**
 * 多租户管理 Service（内存演示实现）。
 *
 * <p>边界：院内租户主数据归属 {@code iam.tenants} 表，由 BFF 侧统一读写；
 * 本服务只用于本模块的演示与单测，**不落库、不写院内主库**。
 * 若后续要接真实租户，应新建 Repository 并复用 BFF 的 tenant 口径，
 * 而不是在这里直接连表。</p>
 */
@Service
public class MultiTenantService {

    private static final String STATUS_ENABLED = "ENABLED";
    private static final String STATUS_DISABLED = "DISABLED";

    private final Map<String, TenantInfo> tenants = new ConcurrentHashMap<>();
    private final AtomicLong sequence = new AtomicLong();

    /**
     * 租户列表（返回快照，调用方修改不影响内部状态）。
     *
     * @return 租户列表
     */
    public List<TenantInfo> tenantList() {
        return new ArrayList<>(tenants.values());
    }

    /**
     * 新建租户（编码已存在时返回已有记录，不覆盖）。
     *
     * @param code       租户编码
     * @param name       租户名称
     * @param level      机构级别
     * @param contact    联系人
     * @param phone      联系电话
     * @param expireDate 到期日
     * @return 已创建的租户
     */
    public TenantInfo createTenant(String code, String name, String level,
                                   String contact, String phone, LocalDate expireDate) {
        if (code == null || code.isBlank()) {
            throw new IllegalArgumentException("租户编码不能为空");
        }
        return tenants.computeIfAbsent(code, key -> TenantInfo.builder()
                .id(sequence.incrementAndGet())
                .code(key)
                .name(name)
                .level(level)
                .contact(contact)
                .phone(phone)
                .expireDate(expireDate)
                .status(STATUS_ENABLED)
                .build());
    }

    /**
     * 启用 / 停用租户。
     *
     * @param code    租户编码
     * @param enabled true = ENABLED，false = DISABLED
     * @return 更新后的租户；编码不存在时返回 null
     */
    public TenantInfo enableTenant(String code, boolean enabled) {
        if (code == null) {
            return null;
        }
        return tenants.computeIfPresent(code, (key, tenant) -> {
            tenant.setStatus(enabled ? STATUS_ENABLED : STATUS_DISABLED);
            return tenant;
        });
    }
}
