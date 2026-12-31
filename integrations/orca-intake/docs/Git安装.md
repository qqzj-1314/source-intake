# 我的需求 · Orca 0.8.0

把下面的地址粘贴到 **Orca → 设置 → 插件 → 添加插件 → 从 Git URL 安装**。确认来源为 `qqzj-1314/source-intake`，核对版本和权限后安装并启用。

```text
https://github.com/qqzj-1314/source-intake/tree/orca-plugin
```

这是预编译分支，包含插件、832 条源码地图、三份 Bot 职责和各自的技能。无需克隆源码、安装 npm 依赖或另行下载配置。保留地址末尾的 `/tree/orca-plugin`。命令行也可运行 `orca plugin install qqzj-1314/source-intake@orca-plugin --json`。

## 第一次运行

1. 使用 Windows 版 [Orca](https://www.onorca.dev/) 和它的 CLI，准备 Git for Windows。插件最低要求为 1.4.324，三角色配置用 1.4.328 验证。在 Orca 中配置并登录自己的 Codex。源码导入和本地选文件还需要 Python 3.10+ 标准安装，包含 Tk 和 pythonw。
2. 打开右侧 **我的需求 → 设置 → 三 Bot 协作**。在 Orca 左栏 **Bots → +** 创建缺少的本机 Codex Bot，名称逐字使用 **研发主管**、**需求分析师**、**质量验收工程师**。已有 Bot 可用「复制创建提示」请它逐张提议创建，由本人确认。已有同名角色请勿重复创建。
3. 点 **重新检查**。若提示待配置，请在角色空闲时点 **备份并应用配置**。插件会替换有差异的 `SOUL.md` 和角色对应的 `skills/<技能>/SKILL.md`。原文件备份在 `%LOCALAPPDATA%\SourceIntakeOrca\bot-backups`。身份不符、暂停或同名冲突会阻止写入。三个角色都已就绪时无需再应用。
4. 打开 **本地练习 → DEMO-01**，点发送按钮旁的箭头，选择 **研发主管（Spec 协作）**，再点 **发送给研发主管**。主管组织分析、定版、单 Worker 开发、独立验收与返工。查看主管会话中的结果和证据，排队回执只代表已接收。默认的「发送给开发 Worker」会走单人开发，同一轮只能选一种方式。

练习只用合成项目，无需 BOS 凭据或医院连接。点发送后会使用自己的模型账号。插件以当前用户身份运行，可读写工作区及自己的存储和密钥库。真实业务需另配本人获授权的 BOS 连接或设备配对。

[使用手册与故障排查](https://github.com/qqzj-1314/source-intake/blob/main/integrations/orca-intake/README.md) · [三份角色原文](https://github.com/qqzj-1314/source-intake/tree/main/integrations/orca-intake/bot-profiles) · [源码与更新记录](https://github.com/qqzj-1314/source-intake)
