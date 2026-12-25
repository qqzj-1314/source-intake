# 源码导入 / Source Intake

整理从内网复制的源码、需求材料与修改说明，先建立可追溯的本地基线，再交给 AI 改需求。支持标准 MCP 和可搬迁 Skill；Codex 保留内嵌面板，Claude Code、Qoder、Trae、WorkBuddy 等工具可使用通用入口。

插件入口：`plugin://source-intake@source-intake-local`。面板嵌在 Codex 中，选择文件时使用系统对话框。

本项目以 [MIT License](LICENSE) 开源。独立 Skill 包同样附带许可证；预编译运行时的第三方许可见 [THIRD_PARTY_NOTICES](bin/THIRD_PARTY_NOTICES.md)。参与开发见 [贡献说明](CONTRIBUTING.md)。

## 院内源码助手 1.2

[下载 Windows 绿色版 ZIP](integrations/remote-source/院内源码助手-1.2-绿色版.zip) · [使用与绑定说明](integrations/remote-source/README.md)

公开包不含设备绑定或数据库凭据。院内端可在本地读取和预览，接收需求清单或发布前需由管理员单独提供本机专属的 1.2 绑定文件。

## 安装

通用 MCP / Claude Code / Qoder / Trae / WorkBuddy：下载完整发行包并解压，准备 Node.js 22.19+ 和 Python 3.10+，无需先安装 npm 依赖：

```sh
node scripts/configure.mjs --client all
node plugin/doctor-launch.mjs --config plugin/.local/clients/generic.json
```

将对应配置添加到宿主 MCP 设置。Claude Code 也可使用 `claude --plugin-dir <本项目目录>` 加载原生本地插件。具体命令、宿主验证情况和边界见 [兼容性与安装](docs/compatibility.md)。通用入口不要求 Codex 或 Tk；不会在启动时自动联网装依赖。

只使用 Skill 的工具可下载 `source-intake-skill-<版本>.skill` 或同内容 ZIP，使用宿主的导入入口，或解压后将 `source-intake` 目录放入其 Skills 目录。Skill 的 Python CLI 仅用标准库，不需要 Node.js；各宿主的实际导入验证情况见兼容性记录。

以下为 **Codex 内嵌面板** 安装方式：

Windows、Node.js 22.19+、npm、Python 3.10+（含 Tk），以及支持本地插件的 Codex Desktop。

下载源码包并解压到长期保留的目录，在 PowerShell 中运行：

```powershell
./install.ps1
# 多个 Python 环境时可指定：
./install.ps1 -Python 'C:\path\to\python.exe'
# 只安装依赖并生成本地市场文件，不注册到 Codex：
./install.ps1 -PrepareOnly
```

安装后重启 Codex，打开“源码导入”。安装器根据当前机器重新生成绝对路径，不使用作者机器的路径。插件运行依赖解压目录，请勿移动或删除；移动后重新安装即可。

## 从本机浏览器打开

Codex 内嵌面板和本地 Web 使用同一份页面和面板后端。两者共用本机项目设置、提示词模板和远端配置，草稿、临时材料和导入预览各自独立。Web 连接的是真实本地文件系统，点击导入会写入选定项目。

Windows 双击项目根目录的 **启动源码导入Web.cmd**，保留命令行窗口。也可以在仓库根目录执行以下命令，手动打开终端打印的完整地址。

```sh
npm --prefix plugin run web
```

需要 Node.js 22.19+、Python 3.10+ 和面板依赖。已在本目录安装过面板依赖可以直接运行。首次使用源码包且缺少依赖时，先执行 `npm --prefix plugin ci --ignore-scripts`。系统文件选择器需要 Tk。使用 BOS 时请从已配置相应环境变量的终端启动。验收用的 `npm --prefix plugin run harness` 只使用模拟数据。

- 服务仅监听 127.0.0.1，每次启动随机分配端口和访问令牌。请勿转发启动地址或保存为长期书签。
- 每次刷新页面会开启新会话，先处理好尚未导入的材料。闲置 12 小时后会话会过期。
- 使用完毕在启动窗口按 Ctrl+C 停止服务。单独关闭浏览器不会结束进程。
- 更换版本后重启服务。Codex 内嵌入口需重启相应 MCP 进程或 Codex 才能加载新代码。

## 独立桌面版（Electron + React + TypeScript）

桌面版代码在仓库根目录（`src/main`、`src/preload`、`src/renderer`），直接复用 `plugin/` 后端与 `skill/` Python 内核；`plugin/` 原有 MCP、Web 和 Skill 入口保持不变。文件/目录选择、剪贴板文本与截图已改用 Electron 原生能力，不再依赖 Tk。

```powershell
npm install
npm --prefix plugin ci --ignore-scripts
npm run dev          # 开发模式（HMR）
npm run build:engine # 先用 PyInstaller 构建 4 个内核 exe（桌面测试强制要求 4 个 exe 均存在）
npm run build        # 构建主进程、preload 与 React 渲染层到 out/
npm test             # 桌面端测试（tests/desktop/，含免 Python 内核实测）
npm run package      # 免安装目录打包到 release/win-unpacked/（自动先执行 build:engine）
npm run dist         # NSIS 安装包与 ZIP 打包
npm run smoke        # 对已打包的 release/win-unpacked/源码导入.exe 执行真实界面冒烟测试
```

- 桌面版通过随包的 PyInstaller 单文件可执行文件（`source_intake`、`requirement_context`、`requirement_index`、`requirement_handoff`）直接运行内核，**最终用户无需安装 Node.js 或 Python**。构建脚本在 `build/pyinstaller-venv` 独立虚拟环境中安装 PyInstaller，不修改全局 Python 包。
- 缺少任一随包可执行文件时自动回退到 `python script.py`（需本机 Python 3.10+，可用 `SOURCE_INTAKE_PYTHON` 指定解释器）。`plugin/engine.mjs` 通过 `SOURCE_INTAKE_ENGINE_BIN_DIR` 定位随包可执行文件目录，默认不设置，不影响原 MCP / Skill 入口。
- 桌面工作区为**纯 React 界面**，不使用 iframe、自定义 `si-panel:` 协议或 DOM 桥接。全部 11 个页签（关联需求、BOS 查询、拉取代码、粘贴代码、代码预览、来源清单、需求附件、目录规则、已有需求、预览与导入、AI 提示词）以及项目侧栏、目录树和底栏都由 React 组件渲染。原 `window.__siBridge` 已从 `panel.js` 移除；插件自身的 MCP Apps 桥 `panel-bridge.js` 与原面板入口保持原样。
- 状态与操作集中在可独立测试的纯状态控制器 `src/shared/workspace/controller.ts`（`WorkspaceController`），通过 `window.sourceIntakeDesktop.callTool` 调用复用后端 `plugin/server.mjs` 暴露的 `panel_*` 工具（内存 MCP 传输，见 `src/main/backend.ts`），业务规则（请求构造、BOS 归一化与关联、目录规则、预览令牌与冲突策略）与插件共用同一后端实现。草稿按规范化项目路径分别保存在 `drafts` 中，切换页签和 A→B→A 切换项目不会丢失；一键清屏只清理当前项目草稿。
- 桌面端右上角 **设置** 提供统一配置入口：
  - **BOS 查询凭据**：直接填写 `IMEDWAY_GATEWAY_KEY` 和 `IMEDWAY_BOS_TOKEN`（密码框，可切换显示；已保存项只显示末四位，留空表示不修改），或一键清除。凭据经 Electron `safeStorage`（Windows 上为 DPAPI）加密后保存在本机 `userData/desktop-settings.json`（如 `%APPDATA%/源码导入/desktop-settings.json`，具体目录随 Electron `userData` 而定），**不明文落盘**；系统安全存储不可用时只在本次会话内存生效并明确提示，绝不写明文。界面保存的完整一对凭据优先于启动时的进程环境变量，清除后自动回退到环境变量；密钥仅注入 BOS 客户端，不修改全局 `process.env`，因此不会传给 Python 或 Orca 子进程。保存后旧 BOS 连接立即断开，下次查询用新凭据重连，无需重启应用。
  - **工作区页签偏好**：配置默认激活页签、默认打开的页签（至少保留一个）以及页签顺序（上移/下移调整，作用于“＋”菜单与默认打开排列）。点击 **保存工作区偏好** 后立即应用到当前界面，并作为下次启动和“恢复默认页签”的默认值。
- 设置并发与模板记忆：`plugin/settings.mjs` 的 `saveProject` 与 `savePromptPreferences` 均使用原子 `mkdir` 锁目录与目录内唯一不可变持有者令牌文件的跨进程互斥锁：释放时只删自己的具体令牌文件并仅在目录为空（`rmdir` 遇 `ENOTEMPTY` 自动失败）时移除锁目录，回收只删已核实的特定死进程令牌文件或超期损坏令牌、绝不重命名挪走锁目录；兼容旧版遗留文件锁且在其持有者确认死亡并超期后才回收；活进程持有的锁不会因子系统休眠或 I/O 卡顿导致时间变旧而被抢占。项目设置按项目维度记录 `project_revisions`，且每个项目草稿绑定自己读取时的基准版本 `baseProjectRevision`：不同项目的并发修改在锁内合并，其他项目保存或全局刷新不会升级旧草稿的基准；同一项目的过期写入拒绝并反馈，冲突后后续自动保存也不会写回，用户可点击“重新读取最新项目规则/重新读取项目规则”显式载入最新基准后再编辑保存；提示词偏好的 `revision` 检查与写入在同一跨进程锁内完成。关闭“记住上次选择”时模板选择仅作用于当前会话，不写回持久化默认值。
- 冒烟测试隔离：`scripts/smoke-desktop.mjs` 使用 `playwright-core` 的 `_electron.launch({ executablePath: 成品路径, args: ['--user-data-dir=' + 临时profile目录, '--disable-gpu'], env })` 启动打包成品，`env` 将 `APPDATA`、`LOCALAPPDATA`、`USERPROFILE`、`HOME` 全部指向预先创建的临时目录，清除 `IMEDWAY_*`（BOS 变量）、`ORCA_*`、`ELECTRON_RUN_AS_NODE`、`ELECTRON_RENDERER_URL`、`SOURCE_INTAKE_ENGINE`、`NODE_OPTIONS`，并指定无效的 `SOURCE_INTAKE_PYTHON` 强制使用随包内核 EXE。由 Playwright 自动分配临时本机调试端口供测试临时连接，脚本不指定固定端口，应用正常启动不需要调试参数；脚本不禁用沙箱、不使用固定 profile，结束后通过 `app.close()` 关闭并清理临时目录。
- 若 Electron 二进制从 GitHub 下载失败，可设置 `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/`，或在本机打包时使用 `npx electron-builder --dir --config.electronDist=node_modules/electron/dist`。

## 使用

在左栏选择已保存的项目，或用“＋”填写项目名并选择目录。尚不存在的目标目录会在导入时创建。同名项目可以按路径区分。窗口较窄时，用顶部的“项目”和“目录树”切换侧栏。

中间默认打开关联需求、拉取代码、粘贴代码和代码预览。页签旁的“＋”可以打开来源清单、需求附件、目录规则、已有需求、预览与导入及 AI 提示词。关闭页签只隐藏当前页面。切换项目保留当前窗口内的独立草稿，原导入计划失效。

在拉取代码页筛选和勾选文件，拉取完成后点“查看本批源码”切换查看暂存文件，也可从右侧目录树查看本地文件。代码预览只读，不会添加来源或写入文件。文本预览上限为 512 KiB，支持 UTF-8 和 GB18030。文件树按层读取，默认每次最多列出 200 项，目录联接和符号链接不展开。

填写需求、收集源码或附件后，点击“预览导入”检查路径和冲突，再点击“导入”。未确认替换时请保持同名文件默认跳过。

开始下一条需求时，点“一键清屏”即可清掉本次需求、补充提示词、BOS 查询结果、粘贴草稿、源码和附件清单、预览及导入结果。清屏会保留项目目录和导入规则，磁盘上已经导入的文件也会保留。

粘贴代码加入清单后可点“预览代码”查看只读原文。点击“粘贴代码 / 图片”，在输入区直接 Ctrl+V / ⌘V 粘贴截图，会自动加入需求附件并显示缩略图；可连续粘贴不同图片，已有代码草稿保持不变。图片项提供“预览图片”，支持适应窗口、原始尺寸与滚动查看；关闭预览不影响已有导入计划。已选择的本地源码文件也可在来源清单中查看原文。

图片预览支持 PNG、JPEG、GIF、WebP、BMP，单张不超过 20 MiB；每次打开重新读取已收集的文件，损坏或不支持的图片会显示错误。输入区只使用本次粘贴事件的图片，不读取系统剪贴板历史。若宿主没有提供图片粘贴事件，仍可选择附件或使用原有“收集剪贴板截图”。

源码可按 HISUI 目录规则或平铺布局导入；真实文件保留原始字节。默认跳过同名目标，主动选择备份后替换时先留备份。`.source-intake/batches/` 保存每批原始版本、需求快照和状态。

需求材料和 AI 阅读入口的具体布局见面板导入结果。可以只建立需求目录，再自行放入截图或文档。后续向 AI 提供需求目录，并要求先阅读其中的 README 和修改说明，再执行需求。

需求附件可通过文件选择、复制的文件列表或“收集剪贴板截图”添加。截图支持 Windows 常见 PNG、24/32 位 DIB 格式；其他格式可先保存成图片再选择。每个需求工作包使用独立目录，重复导入保留以前的材料：

```text
项目/
  requirements/需求编号-唯一标识/
    README.md         AI 阅读入口、源码链接和附件清单
    requirement.json  结构化需求快照
    修改说明.md       补充提示词原文
    attachments/      截图、文档及后来手动添加的材料
    handoffs/         后续按需追加的工作进度、验证与下一步
```

创建空白需求目录会保存当前需求说明并创建空的 attachments；不会同时导入清单中的文件。正常导入则保存源码与附件。导入结果中提供可复制给 AI 的完整目录提示词。

### 选择或自定义提示词

导入成功或创建空白需求目录后，在 **交给 AI 的提示词** 中选择模板。已有需求可直接按编号或标题查找，在对应记录点 **重新生成提示词**。核对预览上方的编号和目录后点 **复制提示词**。若宿主限制剪贴板，按提示使用 Ctrl+C 或 ⌘C。生成及复制都不会自动派工、重新导入或修改历史材料。

- 默认沿用通用开发提示词。也可以选择 Codex、Qoder 独立开发、Agents 协作台派工、仅分析、接续开发，或 Orca 的单 Qoder、双 Qoder 前后端并行及两种带 DeepSeek 审查的组合。
- 点 **新建模板** 从空白开始，或选中内置模板后点 **另存为自定义**。自定义模板可编辑、更名或二次确认删除。最多 30 个，每个名称不超过 50 个字符，正文不超过 12000 个字符。仅修改预览不会更改模板，点 **重新生成** 即可恢复。
- 在编辑器中点击变量按钮，插入 `{{requirement_id}}`、`{{requirement_title}}`、`{{project_dir}}` 或 `{{requirement_dir}}`。角色变量 `{{coordinator}}`、`{{executor}}`、`{{reviewer}}` 默认对应 Codex、Qoder CLI、Codex。`{{execution_rules}}` 插入验证、交接及提交限制。其他分工可直接写进正文。
- 模板保存在本机 SourceIntake 设置目录的 `prompt-preferences.json`，跨项目共用。关闭 **记住上次选择** 后，新面板默认使用通用模板，保留自定义模板。请避免将账号、凭证或患者信息存入模板。

### 一键发送到 Orca

本机需安装并启动 Orca，确保 Orca CLI 可用，Codex 和模板指定的执行端已登录。可在 Codex 的源码导入面板操作，也可在已加载本插件的 Orca 原生 Codex Chat 中发送“请调用 source_intake 的 open_panel 打开源码导入面板”。

1. 导入后或从已有需求重新生成提示词后，选择模板。希望 Codex 规划验收、Qoder 实施时，选 **Orca · Codex + Qoder**。按钮始终启动新 Codex 会话，是否派工及派给谁由预览内容决定。
2. 核对 **Orca 项目** 和预览，点 **发送到 Orca 并开始开发**。插件按导入项目的完整路径匹配本机工作区，未登记时按原路径添加 Git 仓库或普通文件夹。路径冲突或无法核实会停止发送。
3. 插件将当前预览原文（含临时编辑，最多 24000 字符）作为 Orca CLI 参数发送。请勿填写密钥或患者信息。收到会话编号后，前往 Orca 查看实际派工、执行和验收进度。

同一次发送成功后按钮会锁定。回执不明确时先在 Orca 核对，避免重复派工。确需另开会话时，重新查找已有需求并生成提示词即可。

### BOS 只读查询（可选）

部署方获得相应内网服务授权后，可按使用入口配置 `IMEDWAY_GATEWAY_KEY` 和 `IMEDWAY_BOS_TOKEN`：

- **桌面端（推荐）**：点击右上角 **设置**（或 BOS 页签未配置提示里的 **打开设置配置 BOS**），直接粘贴两个值并点 **保存凭据**。凭据用系统安全存储加密保存在 `desktop-settings.json`，界面只回显末四位；**界面保存的完整凭据优先于环境变量**，点 **清除界面凭据** 后回退到环境变量（环境变量在应用启动时读取，修改系统环境变量需重启应用）。若系统加密存储不可用，凭据仅保留在本次运行内存中，不会写入磁盘。
- **MCP 服务器 / CLI / Web 模式**：仍在 **MCP 服务器进程环境**中配置这两个变量。

密钥不会作为工具参数传递或写入日志；桌面端也不会把界面保存的密钥写进 `process.env`，因此 Python 内核子进程不会继承它。未配置或上游不可用不影响手工填写、预览、导入和交接等本地功能，启动时也不会自动连接 BOS。

Codex 面板可按需求序号精确查询，也可按接受人、接受组、创建日期和标题筛选。高级筛选至少需要一个组或人，日期默认按香港时间从今天到明天。查询结果可展开查看 MCP 返回的字段，包括审批意见和附件信息。查询和选择不会覆盖当前需求，也不会下载文件。

**同一界面对应多条需求时**，在“需求序号”一次粘贴多个编号，如 `10001，10002，10003`，点击“查询 BOS”。可用中英文逗号、空格、换行、顿号或分号分隔，重复编号会合并，每次最多 20 条。核对默认勾选的结果，点“关联所选需求”。查询失败的编号可单独重试。

已带入单条需求后，可再次查询，选中另一条并点“追加关联”。已关联的条目可以逐条解除，手工材料、源代码和公共补充说明会保留。关联列表变化后请重新预览。

源码只需添加一次。预览后导入会生成一个批次和一个工作包。包内 README 按编号列出每条需求及对应材料，`requirement.json` 的 `requirement.linked_requirements` 保存并列记录。已关联需求的截图和文件按需求号区分。用“已有需求”查任意一条的编号或标题，都能找到这个包。

**单条需求**仍可选择“带入需求”。面板填写编号、标题、描述及操作时间，保留补充提示词和手工添加的材料，并使旧预览失效。面板会把所选记录的 `BOS原始记录-<需求号>.json` 快照、描述里的图片和附件列表中的文件加入需求附件清单。再次单条带入会替换上一次自动收集的材料。

下载仅访问 `https://xt.imedway.com/ylxt/FtpFile/` 下的文件。每条需求最多自动下载 20 个文件，每个文件最多 20 MiB，合计最多 64 MiB。若结果有截断提示或下载失败，请核对材料，缺失的文件可手动添加。

检查清单后，点“预览”再导入。材料随需求一起保存到项目的 `requirements/<需求目录>/attachments/`。JSON 快照的 `record` 字段保留查询时返回的内容，表单里编辑后的内容另存到 `requirement.json`。修改编号或切换至手工填写后，面板会移除当前清单中自动收集的 BOS 材料。

通用 MCP 提供同名能力的 `intake_bos_status` / `intake_bos_query`，面板使用 App-only 的 `panel_bos_status` / `panel_bos_query`。`configured` 只表示当前生效来源的两个凭据齐全，不等于已经连接。查询会把用户输入的筛选条件发送到部署方授权的远端服务；认证头仅用于该远端 HTTPS 连接，不发送项目源码或附件。服务只读，不写回 BOS 状态。显式带入后的需求字段会按用户确认保存在本地项目快照中。面板不会自动执行、编译或发布导入的源码。

换智能体继续工作时，`intake_context` 会同时读取已有交接记录，提示需求材料与记录时相比是否变化。`intake_append_handoff` 可保存已改文件、验证结果、未决问题和下一步；纯 Skill 也有 Python CLI。记录独立追加，保留原始需求和修改说明。材料相同不能证明业务源码或测试仍有效，交接状态也不代表用户已验收。用法见 [工作交接](skill/source-intake/references/handoff.md)。

## 开发与验证

```powershell
cd plugin
npm ci --ignore-scripts
npm test
cd ..
python -B -X utf8 -m unittest discover -s tests -v
```

`plugin/` 是 MCP Apps 面板与 stdio 服务，`skill/source-intake/` 是 Skill 与 Python 导入内核，`tests/` 是内核测试。Skill 可单独复制到 Codex 的 skills 目录。

`plugin/universal-server.mjs` 是所有标准 MCP 客户端共用的无界面入口；`scripts/configure.mjs` 导出配置，`scripts/doctor.mjs` 实际连接服务器检查内核。其他智能体可用其 Skill 导入入口加载 `skill/source-intake/`，或直接按 SKILL.md 执行 CLI。

每次跨工具接续需求时使用 `intake_context`，或执行 `python skill/source-intake/scripts/requirement_context.py --directory <需求目录>`，重新汇总补充提示词和后来添加的附件，再实际阅读图片或文档。
只知道项目目录时，可用 `intake_list_requirements` 或 `python skill/source-intake/scripts/requirement_index.py --root <项目目录> --query <编号或标题>` 查找。Codex 面板提供同样的“已有需求”入口；同编号多个工作包会分别列出，材料归档不代表业务需求已经完成。

产品改进见 [CHANGELOG](CHANGELOG.md)，持续迭代计划见 [产品计划](docs/PRODUCT-ROADMAP.md)。

测试默认使用临时目录和合成输入。可选的现场只读集成测试在没有对应本地样例时跳过；不会将现场项目放入此仓库。

源码开发时先 `node scripts/build-standalone.mjs`，再运行测试并提交。提交完成后运行 `python scripts/build-release.py` 生成完整项目包、独立 Skill 包及 SHA256 校验文件。脚本仅打包 Git 已提交内容，Skill 也从该提交的原始字节生成；重复打包同一提交的 ZIP 元数据固定。

发布包不包含本机配置、凭据、个人偏好、真实需求附件、导入批次或 node_modules。`bin/` 包含预编译的通用服务与健康检查器，以及依赖声明和第三方许可文本；源文件与产物哈希不匹配时不会在无依赖环境中执行陈旧产物。Node.js 和 Python 本身仍需提前具备。

`bin/*.mjs` 是生成物，请修改源码并重新构建。开发环境装有依赖时可回退源码，健康检查中的 `runtime_mode` 区分 `standalone` 与 `source`。Codex 内嵌面板继续使用原安装流程；通用离线入口和 Skill 是另外两种使用方式。
