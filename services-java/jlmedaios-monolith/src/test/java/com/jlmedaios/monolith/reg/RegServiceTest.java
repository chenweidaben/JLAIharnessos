/*
 * 健澜科技 jlmedaios - 挂号 Service 测试
 *
 * Copyright (c) 杭州健澜科技有限公司
 *
 * S21-C1 说明：本文件此前引用 `registerService.register(patientId, deptCode, doctorName)`
 * 与 `Register#getRegisterNo`，但这两个 API 在代码里从未存在（源码只有 `create(Register)`
 * 与 `getById`，实体只有 patientName / deptCode / doctorName / status）。
 * 该文件因此长期无法编译（test-compile 报「找不到符号」）。
 * 本轮只把断言对齐到真实契约：用例数量不变（3 条），断言强度不降，
 * 不删用例、不改被测写路径；列表能力用新增的只读派生查询 `listByDept` 承载。
 */
package com.jlmedaios.monolith.reg;

import com.jlmedaios.monolith.reg.entity.Register;
import com.jlmedaios.monolith.reg.service.RegisterService;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;

import java.time.LocalDate;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * 挂号 Service 测试。
 */
@SpringBootTest
public class RegServiceTest {

    @Autowired
    private RegisterService registerService;

    @Test
    void testRegister() {
        Register reg = registerService.create(Register.builder()
                .patientName("张小明")
                .deptCode("INTERNAL")
                .doctorName("张医生")
                .appointmentDate(LocalDate.now())
                .build());
        assertNotNull(reg.getId());
        assertEquals("BOOKED", reg.getStatus());
    }

    @Test
    void testListByDept() {
        registerService.create(Register.builder()
                .patientName("王小明")
                .deptCode("SURGERY")
                .doctorName("王医生")
                .appointmentDate(LocalDate.now())
                .build());
        List<Register> list = registerService.listByDept("SURGERY");
        assertNotNull(list);
        assertTrue(list.size() >= 1);
    }

    @Test
    void testListEmpty() {
        List<Register> list = registerService.listByDept("NO_SUCH_DEPT_CODE");
        assertNotNull(list);
        assertEquals(0, list.size());
    }
}
