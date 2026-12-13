/*
 * 健澜科技 jlmedaios - 挂号 Repository
 *
 * Copyright (c) 杭州健澜科技有限公司
 */
package com.jlmedaios.monolith.reg.repository;

import com.jlmedaios.monolith.reg.entity.Register;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.stereotype.Repository;

import java.util.List;

/**
 * 挂号 Repository。
 */
@Repository
public interface RegisterRepository extends JpaRepository<Register, Long> {

    /**
     * 按科室查询挂号（按 ID 倒序，最新在前）。
     *
     * <p>S21-C1：补齐 RegServiceTest 引用但从未实现的列表能力；
     * 只读派生查询，不改任何写路径。</p>
     *
     * @param deptCode 科室编码
     * @return 该科室挂号列表
     */
    List<Register> findByDeptCodeOrderByIdDesc(String deptCode);
}
