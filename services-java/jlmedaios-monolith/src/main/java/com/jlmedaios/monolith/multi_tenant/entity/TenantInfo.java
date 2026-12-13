/*
 * 健澜科技 jlmedaios - 多租户信息（S21-C1 补齐：此前仅有空目录，测试引用的类型从未落地）
 *
 * Copyright (c) 杭州健澜科技有限公司
 */
package com.jlmedaios.monolith.multi_tenant.entity;

import lombok.AllArgsConstructor;
import lombok.Builder;
import lombok.Data;
import lombok.NoArgsConstructor;

import java.time.LocalDate;

/**
 * 租户（医院 / 院区 / 社区卫生中心）信息。
 *
 * <p>说明：本类**不映射 JPA 表**。院内真实租户主数据在 {@code iam.tenants}
 * （见 deploy/postgres/init/74-multi-tenant.sql 与 261-multi-tenant.sql），
 * 由 BFF 侧 TenantService / tenantAggregator 承担；本模块只提供
 * MultiTenantService 的内存演示视图，避免把演示数据写进院内主库。</p>
 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class TenantInfo {

    /** 主键（内存自增，非库表 id） */
    private Long id;

    /** 租户编码（唯一） */
    private String code;

    /** 租户名称 */
    private String name;

    /** 机构级别：三甲医院 / 社区卫生中心 等 */
    private String level;

    /** 联系人 */
    private String contact;

    /** 联系电话 */
    private String phone;

    /** 到期日 */
    private LocalDate expireDate;

    /** 状态：ENABLED / DISABLED */
    private String status;
}
