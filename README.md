# 我的需求 · Orca / WorkBuddy / Qoder

从 BOS 查单或手工建档，用 **832 条内置源码地图** 找入口、脚本、类和报表。支持离线粘贴、本地补入和已配对设备拉取。需求原文、附件和补充说明按修改轮次保存，方便接续开发。

**直接在 Orca 安装**　把下面这一行粘贴到「设置 → 插件 → 添加插件 → 从 Git URL 安装」。确认来源与权限后，打开右侧「我的需求 → 设置 → 三 Bot 协作」。[首次配置和试跑 DEMO-01](orca/README.md)

```text
https://github.com/qqzj-1314/source-intake/tree/orca-plugin
```

| 使用环境 | 直接安装 | 界面与交接方式 |
| --- | --- | --- |
| WorkBuddy、Qoder | [通用版 1.0.0](https://github.com/qqzj-1314/source-intake/tree/universal) · [下载 ZIP](https://github.com/qqzj-1314/source-intake/archive/refs/heads/universal.zip) | 本机浏览器工作台，复制项目路径和本轮开发指令，两个客户端可共用同一份项目和地图 |
| Orca | [Orca 插件 0.8.0](https://github.com/qqzj-1314/source-intake/tree/orca-plugin) | 内嵌面板，内置三份角色配置，支持单 Worker 开发和 Spec 协作 |

[通用版手册](universal/README.md) · [Orca 手册](integrations/orca-intake/README.md) · [源码地图与业务对照](integrations/orca-intake/docs/本组源码地图-20261231.md) · [更新记录](CHANGELOG.md)

## 安装 WorkBuddy 和 Qoder 通用版

准备 Windows、Node.js 22.19+ 和 Python 3.10+ 标准安装（含 Tk）。退出要配置的客户端，在长期存放程序的位置打开 PowerShell。包中已含工作台、源码地图、MCP 和 Skill，无需安装 Orca 或运行 npm。

```powershell
git clone --depth 1 --single-branch --branch universal https://github.com/qqzj-1314/source-intake.git source-intake-universal
cd source-intake-universal
node .\install.mjs --client all
node .\check.mjs
.\start.cmd
```

- **只装一个客户端**　将 `all` 换成 `workbuddy` 或 `qoder`。已克隆主分支可直接进入 [universal](universal) 目录，或下载通用版 ZIP 并解压。双击 `install.cmd` 选择客户端，再双击 `start.cmd` 打开界面。请保留安装目录。
- **验证安装**　重启客户端，核对并启用 `source_intake` 连接器。新会话中试着说“用源码地图查 60335”或“打开我的需求”。如果客户端未显示连接器，用 `node .\install.mjs --export-only` 获取本机 JSON，按[配置和排查说明](universal/README.md#安装位置和排查)添加。
- **接续开发**　在工作台保存本轮说明后，点「复制项目路径」在智能体中打开项目，再点「复制开发指令」粘贴到当前会话。通用版无 Bot 发送入口，文件操作使用资源管理器定位。两端共享通用版当前账号的记录，和 Orca 的本机档案分开保存。

## 安装 Orca 插件

本仓库的 [orca 目录](orca) 含 0.8.0 版。点右侧「我的需求」即可边看需求边核对中间的代码。说明可以选目录反复保存，收到已接收或排队回执后才计一次交办。支持长代码一次粘贴、自动分段传送。每批最多 40 个文件，合计 16 MiB。升级前请先备份未保存的草稿。

**0.8.0 三 Bot 协作。** 在设置里检查「研发主管」「需求分析师」「质量验收工程师」。按提示在 Orca 新建缺少的本机 Codex Bot，再点「重新检查 → 备份并应用配置」。插件内置[角色职责和专属技能](integrations/orca-intake/bot-profiles)，无需复制个人目录。选「本地练习 → DEMO-01 → 研发主管（Spec 协作）」可用合成项目走完整流程。使用自己的 Codex 登录，不需要 BOS 凭据。

**0.7.8 手动查找页面。** 在「源码目录」点「手动搜 CSP」，输入文件名、路径、标题或按钮文字。地图未收录时点「补查本地目录」临时搜索整个模块。可以跨搜索勾选、手填文件名，一次带回本单粘贴。

**0.7.7 默认直接开发。** 保存本轮说明后，点「发送给开发 Worker」，由一个 Codex Worker 读取需求说明和本轮补充说明，修改工作副本并自测。需要 Spec 协作时，先点右侧箭头选择「研发主管（Spec 协作）」，再点「发送给研发主管」。同一轮只交办一种开发方式，仍可单独请 Bot 分析或验收。

使用 Windows 版 Orca 1.4.324 或以上版本，在设置里启用插件。准备好 Orca CLI、Git for Windows 和 Python 3.10+ 标准安装（含 `pythonw.exe` 和 Tk）。安装包已编译好，无需运行 npm 或安装开发依赖。

**命令行安装**。已用上方 Git 地址安装可跳过。也可在 PowerShell 中运行下面这条命令。请保留 `@orca-plugin`，它指定可直接安装的分支。

```powershell
orca plugin install qqzj-1314/source-intake@orca-plugin --json
```

**或者克隆完整仓库后安装**。默认分支的 [orca 目录](orca) 就是可安装的插件。已下载 GitHub ZIP 的用户解压后在仓库根目录执行最后一行即可。

```powershell
git clone https://github.com/qqzj-1314/source-intake.git
cd source-intake
orca plugin install .\orca --json
```

两种方式选一种即可。第一次看到 `approval_required` 时，核对来源、名称「我的需求」、版本和权限，再执行本机返回的 `error.data.command`。插件以当前用户身份运行，可读写工作区，并使用自己的存储与密钥库。不要复用别人的审批指纹。

升级时沿用原来的安装来源。GitHub 安装的用户可在 Orca 插件管理中更新。克隆仓库的用户在仓库根目录执行 `git pull --ff-only` 后，重新执行本地安装命令。无需卸载旧版。

### 第一次打开 Orca 插件

1. 在 Orca 右侧点叠层图标「我的需求」。列表和详情直接显示在右栏。栏窄时点单据看详情，点「返回列表」切换单据。旧版留下的 `我的需求.bosdesk` 标签可以关闭。
2. 点顶部「源码地图」，搜索 `60335` 或「采血排队」。新账号应能看到 `src/frontend/emnur/csp/dhcem.bloodline.csp`。无需先配置 BOS、连接医院或导入数据库。
3. 点「本地练习」试用示例单，或点「手工建档」建立自己的项目。导入前先看文件来源和路径，导入后可在「文件与操作」查看原件、差异和撤回条件。

## 源码地图与本地索引

| 你想做的事 | 操作 |
| --- | --- |
| 查入口、文件名或参考菜单 ID | 打开「源码地图」。内置表有 120 个菜单入口、88 个子页、581 份脚本、样式和类、43 份报表记录。 |
| 维护组内叫法 | 编辑蓝色列并保存。修改和个人标注仅对本机当前账号生效。 |
| 按源码内容和引用查找文件 | 在「源码目录」选择「索引本组源码」，指定获授权的本机源码目录。索引后地图显示实际文件，同路径、同文件的修改会保留。 |
| 核对本院菜单和入口 | 在「源码目录」导入本院菜单表，核对医院、院区、版本、参数和权限。 |

内置地图只提供参考路径和业务映射。Git 仓库不附带医院源码、实际菜单工作簿、个人档案、配对信息或 BOS 凭据。参考编号不会授予取码权限。已有本地索引优先显示，不会被内置表覆盖。

## 按需连接其他服务

- **BOS**　在「设置」填写本人接受人和获授权的凭据。默认显示「分配」和「活动」，可以切换状态或按单号查找。
- **医院拉取**　先完成[院内助手与收件工具配对](integrations/remote-source/README.md)，再在单据上选设备、核实文件清单。离线使用「本地补入」或「粘贴代码」即可。
- **Orca 开发与协作**　直接开发需要当前项目可用的 Codex，无需配置 Bot。Spec 协作请先在「设置 → 三 Bot 协作」核对三个角色。手工处理可用「继续处理」。

项目文件保存在设置中指定的工作目录，Orca 版的本机索引和档案位于 `%LOCALAPPDATA%\SourceIntakeOrca`，通用版位于 `%LOCALAPPDATA%\SourceIntakeUniversal`。升级前请分别备份需要保留的数据。

## 仓库导航

- [构建、测试和发布](CONTRIBUTING.md) · [通用版源码](integrations/universal) · [Orca 源码](integrations/orca-intake/src) · [菜单与页面映射](integrations/orca-intake/src/directory-map.ts) · [脚本、类和报表清单](integrations/orca-intake/src/reference-files.ts)
- [其他客户端的安装和使用](docs/其他客户端.md)涵盖 Codex、Web、MCP 和 Skill。根目录的 `install.ps1` 用于 Codex，`启动源码导入Web.cmd` 是旧版导入页。
- [MIT 许可证](LICENSE) · [Orca 插件第三方许可](orca/THIRD-PARTY.txt)
