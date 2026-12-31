---
name: source-intake
description: 在 WorkBuddy、Qoder 等智能体中打开「我的需求」、搜索源码地图、查询 BOS、查找并接续本地需求项目、预览导入、读取修改轮次和追加交接记录。
---

# 我的需求

优先使用本机 source_intake MCP 工具。它和浏览器工作台共用当前 Windows 用户通用版的账号、地图和项目记录。

- 用户说“打开我的需求”时调用 `intake_open_workbench`。让用户在工作台内管理账号、建档、维护地图、核对院区和设备，或离线导入。不要在会话里收集密钥、粘贴工作台地址或打印客户端配置。
- 搜索业务名、文件名或参考菜单 ID 用 `intake_source_map`。示例为 `{"query":"60335"}`。返回 reference 为 true 表示内置线索。实际本地索引可用 `intake_directory_search`。参考编号和参数不证明本院部署情况或取码权限。
- 查找已建档项目用 `intake_recent`。有项目目录时用 `intake_list_requirements` 核对修改轮次，再用 `intake_context` 读取指定需求目录。若有多条可能的需求且目标不明确，先澄清。检查 README.md、requirement.json、修改说明.md、附件、handoffs 和现有源码，不根据文件名推断附件内容。
- 只读查单可用 `intake_bos_status` 和 `intake_bos_query`。未配置时保留手工建档。只在用户明确授权的范围内查询和处理，医院拉取与撤回在页面操作。
- 导入到指定本机目录时先 `intake_plan`，再按用户授权在同一连接内用 `intake_apply`。有冲突时保留原件，不自动覆盖。用 `intake_history` 核对批次。不要把通用导入产生的独立需求包冒充工作台中的某一轮。
- 完成工作后用 `intake_append_handoff` 追加真实变更、验证结果及下一步。使用 `intake_context` 返回的材料指纹，若材料已变化则重新读取。不要改写原始修改说明或重复追加同一记录。
- 工具不可用时，用本技能目录下的 Python 3.10+ 脚本处理本地材料。参见[命令行说明](references/cli.md)和[交接说明](references/handoff.md)。
