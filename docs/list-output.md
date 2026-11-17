# 列表输出

```powershell
node bin/loom.js list
node bin/loom.js list --type skills --json
node bin/loom.js list --type commands --json
```

省略 `--type` 等同于 `all`；有效值严格为 `skills`、`commands`、`all`。
读取的是当前 Loom 安装包的资产，不是调用目录中的同名文件夹。
命令只读，不要求或创建 `.loom`，没有输出文件写入或自动安装行为。

## JSON 契约

指定 `--json` 时，stdout 是一份完整 JSON 对象。结构示例，条目以安装资产为准：

```json
{
  "schema_version": 1,
  "ok": true,
  "type": "skills",
  "skills": [
    {
      "name": "loom-example",
      "description": "检查需求并记录边界。"
    }
  ],
  "commands": [],
  "errors": []
}
```

| 字段             | 含义                                             |
| ---------------- | ------------------------------------------------ |
| `schema_version` | 当前为整数 `1`                                   |
| `ok`             | 本次所选资产是否读取成功；不能只凭空数组判断成功 |
| `type`           | 实际筛选值；非法值也原样保留供诊断               |
| `skills`         | `{name, description}` 数组，未选择时为空         |
| `commands`       | `{name}` 数组，未选择时为空                      |
| `errors`         | 结构化错误数组，成功时为空                       |

技能名称使用安装目录名，不用 frontmatter 的 `name` 覆盖真实目录。
描述按 YAML `description`、正文 H1、`(no description)` 的顺序回退，
支持多行 YAML、BOM/CRLF；规范成单行但不截断。
坏 YAML 或非字符串描述触发回退，不单独使整个列表失败。
缺失或不是普通文件的 `SKILL.md` 跳过；其他技能读取失败会报告错误。

命令名称不含开头的 `/`，只移除文件名末尾的 `.md`；没有命令描述字段。
只有普通 `.md` 文件被列出，不读取命令正文，大小写筛选与原文本模式一致。

条目名称按 UTF-16 序数排序，不使用系统区域设置。
错误按 `kind`、`name`、`code` 序数排序。
没有生成时间或机器绝对路径；相同资产、筛选输入重复执行应得到相同字节。
目录在读取中改变时不承诺原子快照。

## 错误和退出码

JSON 模式的业务错误保留同一对象结构，`ok=false`，退出 `1`，stderr 为空。
成功（包括实际存在的空目录）退出 `0`。
部分资产可用时仍保留这些条目，但不能把 `ok=false` 当作完整清单。

| `errors[].code`         | 含义                                               |
| ----------------------- | -------------------------------------------------- |
| `INVALID_TYPE`          | 不支持的筛选值；两个集合为空，`message` 提示有效值 |
| `DIRECTORY_READ_FAILED` | 所选资产目录不存在、不是目录或无法读取；带 `kind`  |
| `SKILL_READ_FAILED`     | 单个已识别技能文件无法读取；带 `kind` 和 `name`    |

每个错误有中文 `message`；不回显原始堆栈或机器路径。
未选择的类别不读取，也不因该类别缺失报错。
未知选项、缺少 `--type` 参数等语法错误仍由 Commander 处理，可能写 stderr，
不承诺这些语法错误也返回 JSON。自动化应同时检查退出码和 JSON 的 `ok`。

## 文本兼容

不带 `--json` 时，保留分组、空行、原读取顺序及 80 个 Unicode 码点的描述上限。
非法 type 仍走原 stderr/退出码；目录失败仍显示原占位提示，不改变文本模式的退出策略。
特殊多 `.md` 文件名的文本显示沿用历史规则，JSON 则按真实末尾扩展名取命令名。
