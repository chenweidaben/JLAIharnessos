"""Java 微服务 application.yml 生产化基线：

- datasource 全字段支持环境变量覆盖（默认值保持 H2 内存库，向后兼容）；
- h2.console.enabled 默认关闭（H2_CONSOLE_ENABLED=true 时开启）；
- jpa.show-sql 默认关闭（SQL_SHOW=true 时开启）；
- ddl-auto: update → ${JPA_DDL_AUTO:update}（生产应显式设为 validate/none）。

幂等：已含 ${...} 占位符的文件跳过对应项。
"""
import re
from pathlib import Path

BASE = Path(__file__).resolve().parent.parent / "services-java"

changed = []
for yml in BASE.glob("jlmedaios-his-*/src/main/resources/application.yml"):
    text = yml.read_text(encoding="utf-8")
    orig = text

    # datasource url/username/password → env 覆盖
    m = re.search(r"url: jdbc:h2:mem:(\w+)", text)
    if m and "${SPRING_DATASOURCE_URL" not in text:
        db = m.group(1)
        text = text.replace(
            f"url: jdbc:h2:mem:{db}",
            "url: ${SPRING_DATASOURCE_URL:jdbc:h2:mem:" + db + "}",
        )
        text = text.replace(
            "username: sa",
            "username: ${SPRING_DATASOURCE_USERNAME:sa}",
        )
        text = text.replace(
            "password:",
            "password: ${SPRING_DATASOURCE_PASSWORD:}",
        )
    # driver-class-name → env（切换 PG 时驱动随 url 变化）
    if "${SPRING_DATASOURCE_DRIVER" not in text:
        text = text.replace(
            "driver-class-name: org.h2.Driver",
            "driver-class-name: ${SPRING_DATASOURCE_DRIVER:org.h2.Driver}",
        )
    # show-sql 默认关闭
    text = text.replace("show-sql: true", "show-sql: ${SQL_SHOW:false}")
    # ddl-auto 可配置
    text = text.replace("ddl-auto: update", "ddl-auto: ${JPA_DDL_AUTO:update}")
    # h2 console 默认关闭
    text = text.replace("console:\n      enabled: true", "console:\n      enabled: ${H2_CONSOLE_ENABLED:false}")

    if text != orig:
        yml.write_text(text, encoding="utf-8")
        changed.append(yml.parent.parent.parent.parent.name)

print(f"updated {len(changed)} modules")
for c in changed:
    print(" ", c)
