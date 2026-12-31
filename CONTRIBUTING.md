# 参与开发

欢迎通过 Issue 描述问题，或通过 Pull Request 提交修改。请说明实际宿主、操作系统、Node/Python 版本、复现步骤和预期行为；提供合成示例，保留医院源码、患者信息、登录配置和真实需求材料在自己的环境中。

## Orca 插件

在 Windows 上准备 Orca 桌面版和 CLI、Node.js 22.19+、Python 3.10+（含 Tk），在仓库根目录运行以下命令。

```powershell
npm --prefix plugin ci --ignore-scripts
npm --prefix integrations/orca-intake ci --ignore-scripts
npm --prefix integrations/orca-intake run check
npm --prefix integrations/orca-intake run package:git
npm --prefix integrations/orca-intake run verify:git
orca plugin test .\orca --json
```

修改 [插件源码](integrations/orca-intake/src) 后重建并提交 `orca/`。发布目录只包含清单许可的运行文件，不要手改压缩后的 JS。源码地图由 [页面定义](integrations/orca-intake/src/directory-map.ts) 和 [其余文件清单](integrations/orca-intake/src/reference-files.ts) 组成。更新时只提交核准的相对路径、参考 ID 与业务名称，不能提交数据库、源文件内容或账号资料。

发布时将默认分支的 `orca/` 子树同步到 `orca-plugin` 分支，保持根目录存在 `orca-plugin.json`。用 `git rev-parse origin/main:orca` 和 `git rev-parse 'origin/orca-plugin^{tree}'` 核对两个目录的 Git 树相同。使用正常快进推送，保留旧版历史。

## WorkBuddy 和 Qoder 工作台

通用版使用 [独立宿主和构建入口](integrations/universal)，共享 Orca 版的界面与业务源码。适配只在构建通用包时应用。宿主接口或 Bot 入口有变化时，先核对构建中的替换检查。发布文档和技能分别编辑 `integrations/universal/README.md` 和 `integrations/universal/SKILL.md`。

```powershell
npm --prefix plugin ci --ignore-scripts
npm --prefix integrations/orca-intake ci --ignore-scripts
node integrations/universal/build.mjs
node integrations/universal/build.mjs --verify
node universal/check.mjs
node --test --test-concurrency=2 integrations/universal/test/*.test.mjs
```

测试使用临时用户目录和合成项目。Windows 回归包含凭据保护、安装和卸载、浏览器会话、分轮记录、地图、两端 MCP 接续与撤回。提交 `universal/` 后用 `git subtree split --prefix=universal HEAD` 生成发布提交，以普通快进推送到 `universal` 分支。核对 `git rev-parse origin/main:universal` 和 `git rev-parse 'origin/universal^{tree}'` 一致。再克隆此分支，用 `node check.mjs` 验证无开发依赖的运行包。仅更新通用版时无需发布 Orca。

## 其他通用客户端本地验证

需要 Node.js 22.19+、Python 3.10+。开发构建需要 npm，Tk GUI 测试还需可用的 Tk/显示环境。

```sh
npm --prefix plugin ci --ignore-scripts
node scripts/build-standalone.mjs
node scripts/verify-standalone.mjs
npm --prefix plugin test
python -B -X utf8 -m unittest discover -s tests -v
```

Linux 无桌面环境时用 `xvfb-run -a` 执行 Python 测试。缺少开发机现场样例时，两项只读集成测试会明确跳过；其他测试使用临时目录和合成数据。

修改运行时 JS 或依赖锁后，重新构建并提交 bin 产物。CI 会验证已提交产物，不会先重建来掩盖过期文件。Python Skill 不需要 npm 运行时依赖；保持标准库实现，并验证从无 node_modules 的新目录启动。

测试应覆盖行为和边界。重点保留预览后来源变化拒绝导入、原始字节不变、备份和失败回滚、只读不落盘、目录边界，以及交接记录不覆盖原始说明。涉及新宿主时区分配置可解析、MCP 可连接和真实模型调用，不将其中一项当作全部完成。

提交只包含产品代码、测试、文档和必要构建产物。不要加入 node_modules、本机导出配置、导入批次或需求附件。发布包从已提交的 Git 快照生成，完整包与 Skill 均保留 MIT 许可及适用的第三方声明。
