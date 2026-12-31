# 我的需求 · Orca 插件

把一条需求整理成可以在 Orca 里继续开发的项目。可以从 BOS 查单，也可以手工建档。用内置的 **832 条源码地图** 查找页面、脚本、类和报表，选好文件后离线粘贴、本地导入或从已配对的设备拉取。每次修改的原文、附件和补充说明都按轮次保存。

[使用手册](integrations/orca-intake/README.md) · [源码地图与业务对照](integrations/orca-intake/docs/本组源码地图-20261231.md) · [插件源码](integrations/orca-intake/src) · [更新记录](CHANGELOG.md)

## 安装 0.7.3

使用 Windows 版 Orca 1.4.324 或以上版本，在设置里启用插件。准备好 Orca CLI、Git for Windows 和 Python 3.10+ 标准安装（含 `pythonw.exe` 和 Tk）。安装包已编译好，无需运行 npm 或安装开发依赖。

**直接从 GitHub 安装**。在 PowerShell 中运行下面这条命令。请保留 `@orca-plugin`，它指定只含运行文件的分支。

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

## 第一次打开

1. 在 Orca 右侧点「我的需求」→「打开我的需求」，也可以从命令面板执行「打开我的需求」。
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
- **Orca Bot**　保存本轮说明后选择已配置的 Bot 并主动发送。只想手工处理时使用「继续处理」。

项目文件保存在设置中指定的工作目录，本机索引和档案位于 `%LOCALAPPDATA%\SourceIntakeOrca`。请将这两处业务数据留在本机，升级前按需备份。

## 仓库导航

- [构建、测试和发布](CONTRIBUTING.md) · [可安装目录](orca) · [菜单与页面映射](integrations/orca-intake/src/directory-map.ts) · [脚本、类和报表清单](integrations/orca-intake/src/reference-files.ts)
- [其他客户端的安装和使用](docs/其他客户端.md)涵盖 Codex、Web、MCP 和 Skill。根目录的 `install.ps1` 用于 Codex。
- [MIT 许可证](LICENSE) · [Orca 插件第三方许可](orca/THIRD-PARTY.txt)
