# 我的需求 · 通用版 1.0.0

在 Windows 上用 WorkBuddy 或 Qoder 处理同一份需求。浏览器工作台负责建档、导入、分轮记录和 **832 条源码地图**，智能体通过本机 MCP 查资料、读取本轮说明和追加交接。可以只装一个客户端，也可以同时安装。

[下载通用版 ZIP](https://github.com/qqzj-1314/source-intake/archive/refs/heads/universal.zip) · [源码及测试](https://github.com/qqzj-1314/source-intake/tree/main/integrations/universal) · [Orca 版](https://github.com/qqzj-1314/source-intake/tree/orca-plugin)

## 从 Git 安装

准备 [Node.js](https://nodejs.org/) 22.19+ 和 [Python](https://www.python.org/downloads/windows/) 3.10+ 标准安装（含 Tk）。确保在新开的 PowerShell 能运行 `node --version` 和 `python --version` 或 `py -3 --version`。使用 Git 克隆还需 Git for Windows。运行文件已随包提供，无需 Orca、npm install 或编译。

先退出要配置的客户端，在希望长期保留程序的位置执行以下命令。

```powershell
git clone --depth 1 --single-branch --branch universal https://github.com/qqzj-1314/source-intake.git source-intake-universal
cd source-intake-universal
node .\install.mjs --client all
node .\check.mjs
.\start.cmd
```

只安装一个客户端时，把 `all` 换成 `workbuddy` 或 `qoder`。下载 ZIP 时先完整解压，双击 **install.cmd** 选 1、2 或 3，再双击 **start.cmd**。如果克隆的是主分支，进入 `universal` 子目录，直接从安装步骤开始。安装后请保留整个目录，客户端要从这里启动服务。

1. 重启客户端，在连接器或 MCP 列表中找到 **source_intake**，核对命令指向本机 Node 和本目录的 `mcp.mjs`，按客户端提示启用、授权并新建会话。
2. 在新会话试一句“用 source_intake 查源码地图的 60335，告诉我入口文件和名称”。新账号应得到“采血排队”和 `dhcem.bloodline.csp`。也可以说“打开我的需求”，或双击 **start.cmd**。无需 BOS 账号即可手工建档、使用本地练习和参考地图。
3. 在工作台「设置」选好工作目录。建档并保存本轮说明后，点 **复制项目路径** 在客户端打开项目，再点 **复制开发指令** 粘贴到对应会话。指令只引用已保存的轮次。通用版没有 Bot 发送功能。点「继续处理」或定位文件时，Windows 资源管理器会选中对应文件。
4. 切换客户端时，用同一 Windows 用户和通用版账号打开同一项目。让智能体先读本轮说明、附件与交接，再继续处理。避免两端同时改同一文件。

## 工作台和源码地图

- **需求与项目**　可查 BOS 个人需求、切换状态、手工建档、查看历史和附件、维护分轮修改说明。BOS 需单独配置接受人和本人获授权的凭据。
- **源码准备**　可离线粘贴、本地补入、预览差异、查看项目入口和主方法、按批次核对原件和撤回。医院拉取需已授权的设备及[配对工具](https://github.com/qqzj-1314/source-intake/tree/main/integrations/remote-source)，在页面确认医院和取码范围。
- **源码地图**　新账号内置 120 个菜单入口、88 个子页、581 份脚本、样式和类、43 份报表记录。蓝色列可编辑，按账号保存。可到「源码目录」索引获授权的本组源码、导入本院菜单表。同路径同文件的标注会保留。参考地图不含医院源码，也不能用来授权取码。

| 想做的事 | MCP 工具 |
| --- | --- |
| 自检、打开本地工作台 | `intake_status`、`intake_open_workbench` |
| 查源码地图、检索已建索引 | `intake_source_map`、`intake_directory_search` |
| 查 BOS 配置状态、只读查单 | `intake_bos_status`、`intake_bos_query` |
| 查最近项目、列轮次、读上下文、追加交接 | `intake_recent`、`intake_list_requirements`、`intake_context`、`intake_append_handoff` |
| 导入独立材料，先预览、同一连接确认写入、查历史 | `intake_plan`、`intake_apply`、`intake_history` |

## 安装位置和排查

安装器合并 `mcpServers.source_intake`，并将随包 [Skill](skill/source-intake/SKILL.md) 复制到相应用户目录的 `skills/source-intake`。更改已有配置前会在同目录保存 `.source-intake-*.bak`，可能含其他服务的凭据，请妥善保管。已有同名自定义连接器、用户改动的 Skill、格式不明或含重复键的相关配置会保留并提示核对。

| 客户端 | 自动配置 | 需要手工添加时 |
| --- | --- | --- |
| WorkBuddy | 按 Windows 4.22.16 布局使用 `~/.workbuddy/.mcp.json`。只有旧版 `mcp.json` 时沿用它。两个文件都存在时不自动改 MCP。 | 从[自定义连接器](https://www.workbuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Connector)添加本地 [stdio MCP](https://open.workbuddy.cn/docs/connector)。 |
| Qoder | 使用 `~/.qoder/settings.json`。已有带 `mcpServers` 的 `~/.qoder/mcp.json` 时一并登记。 | 从[扩展中的连接器](https://docs.qoder.com/zh/qoder/connectors)添加自定义 MCP。旧版 [IDE](https://docs.qoder.com/zh/user-guide/chat/model-context-protocol) 可用设置中的 MCP，使用[命令行](https://docs.qoder.com/cli/mcp-reference)时可运行 `qodercli mcp list`。 |

- 客户端未发现连接器、使用非默认配置目录或需手工管理时，执行 `node .\install.mjs --export-only` 获取本机 JSON。只添加其中的 `source_intake`，切勿替换整个配置或重复注册。若需分栏填写，选择 stdio，命令填 `command` 的值，参数填 `args` 数组里的单个绝对路径。可将 `skill/source-intake` 作为本地技能导入。
- `node .\check.mjs` 在临时账号实际启动 MCP，检查 13 个工具、Python 和地图。它不会测试客户端授权、模型、BOS 或医院网络。若提示找不到 Python，确认标准安装包含 Tk，修复 PATH 后重启客户端。可用 `SOURCE_INTAKE_PYTHON` 指定本机解释器绝对路径。
- 浏览器没有自动打开时，运行 `node .\web.mjs --no-open` 并在本机浏览器粘贴窗口显示的完整地址。地址含临时凭证，请勿分享或发给智能体。服务只监听 `127.0.0.1` 随机端口。手动启动请保留窗口，按 Ctrl+C 停止。手动启动空闲 12 小时、智能体启动空闲 2 小时后服务自动退出。
- 通用版的账号、个人地图修改和本机记录在 `%LOCALAPPDATA%\SourceIntakeUniversal`，工作目录默认为用户目录下的 `Documents\我的需求-通用版`。与 Orca 分开保存，不自动迁移旧档案。手填的 BOS 密钥由 Windows 当前用户加密保护。工作台和客户端需使用相同的账号及凭据来源。只向获授权的智能体提供必要资料。

## 更新与卸载

关闭工作台并退出相应客户端，在原安装目录执行 `git pull --ff-only`，再以原来的 `--client` 参数运行安装命令，重启客户端。移动目录或更换 Node 后也要重新运行安装器。

卸载两个客户端的注册可执行 `node .\install.mjs --client all --uninstall`。安装器只处理自己登记且未经修改的条目和技能。手动添加的连接器请在客户端移除。卸载会保留项目、档案、个人地图和配置备份。

[MIT 许可证](LICENSE) · [工作台第三方许可](THIRD-PARTY.txt) · [MCP 第三方许可](THIRD_PARTY_NOTICES.md)
