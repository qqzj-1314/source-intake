# 04　复用清单与核实依据

[返回总览](README.md)　·　[产品需求](01-product.md)　·　[技术架构](02-architecture.md)　·　[阶段验收](03-roadmap.md)

## 1　「复用」分三类

- **直接沿用**　保留运行中的宿主、既有协议或独立模块，在新入口调用。仍需做兼容、权限和回归测试。
- **提取适配**　保留现有算法、规则或测试样例，拆除 Electron、IPC、旧存储、固定目录、旧执行器等依赖，按新输入输出重新接线。
- **参考重做**　采用工作方法、字段、失败样例或验收标准。没有在本机运行验证的第三方脚本，不计入直接可用的功能。

本次查的是三份不同来源。主线依据 `8e58075ee07152e92e9a44b32d1eb33084c75d9f`，主线链接相对当前工作树。桌面版依据本机 source-intake-desktop 的实际文件，含 `85933f7` 之后未提交的实现。外部资料按 [imedical.agents 固定快照](https://gitee.com/skyler-cook/imedical.agents/tree/81bcaebb6670990b6924aa10560bf8743fea434a) 核对。下列编号供实施表引用。

## 2　本项目和 Orca 的复用位置

| 编号 | 已有位置 | 保留内容及需要做的事 |
|---|---|---|
| R01 | 本机 Orca 1.4.321，[CLI](https://api.onorca.dev/docs/cli/overview)、[插件目录](https://api.onorca.dev/plugins)，本机插件指南 manifest 和 host-api | 直接沿用工作区、编辑、文件树、Bot、会话和 Git 能力。自研中间页、受控动作、常用工作区返回和降级路径 |
| R02 | 主线 [bos-client.mjs](../../plugin/bos-client.mjs)、[bos-materials.mjs](../../plugin/bos-materials.mjs) | 沿用既有查询协议和 `extractBosMaterials` 等纯逻辑。对照桌面版本补足网关必填字符串、超时分段、重连和个人筛选。需验证新网关 |
| R03 | 主线 [requirement_context.py](../../skill/source-intake/scripts/requirement_context.py)、[requirement_index.py](../../skill/source-intake/scripts/requirement_index.py)、[requirement_handoff.py](../../skill/source-intake/scripts/requirement_handoff.py) | 参考既有需求指纹、关联和交接格式。保留可读性，重做跨账号隔离、版本和会话回执。旧交接文件不能证明本次 Bot 已运行 |
| R04 | 桌面 intake-profile.ts（桌面版 src/shared/intake-profile.ts）、filing.ts（桌面版 src/main/intake/filing.ts）、materials.ts（桌面版 src/main/intake/materials.ts）、workspace.ts（桌面版 src/main/intake/workspace.ts）、store.ts（桌面版 src/main/intake/store.ts） | 提取医院别名、建档和材料规则。重新实现插件设置、稳定身份、锁、迁移和本地事务，不共用旧数据库 |
| R05 | 桌面 delivery/spec.ts（桌面版 src/main/intake/delivery/spec.ts） 的 `validateSpec` 与 `specification` | 已有五类结论、必测版本、阻塞与回退要求。提取规则并将判断前移到取码前，补证据出处、逐项缺口、跨产品协同和版本追踪 |
| R06 | 桌面 graph.ts（桌面版 src/main/intake/knowledge/graph.ts）、catalog.ts（桌面版 src/main/intake/knowledge/catalog.ts）、history.ts（桌面版 src/main/intake/knowledge/history.ts）、service.ts（桌面版 src/main/intake/knowledge/service.ts） | 提取 `parseSource`、`matchSources`、别名、歧义、版本和已核验历史。保留有界遍历，另做业务参数保存、反向使用者、不支持资源和盲区提示 |
| R07 | 主线 [remote-v2-client.mjs](../../plugin/remote-v2-client.mjs)、[remote-v2-admin.mjs](../../plugin/remote-v2-admin.mjs) | 直接沿用 2.1 院内助手、配对管理和只读协议。新入口仅发精确名称。管理、审批、停用留在原工具，1.2 手工模式作为独立后备 |
| R08 | 桌面 同名客户端（桌面版 plugin/remote-v2-client.mjs）、settings.mjs（桌面版 plugin/settings.mjs）、hospital.ts（桌面版 src/main/intake/preparation/hospital.ts） | 适配 `onlyIfUnbound` 和绑定锁、`beforeSubmit`、`loadContext`、`persistVerified`、目标核查及回执对账。桌面客户端曾测得忽略行尾后较主线增加 210 行、删除 39 行，不能按文件名判定相同 |
| R09 | 主线 [engine.mjs](../../plugin/engine.mjs)、[preview-cache.mjs](../../plugin/preview-cache.mjs)、[source_intake.py](../../skill/source-intake/scripts/source_intake.py) | 直接沿用 Python 引擎对 HISUI 路径的处理、计划、应用及批次原版。适配本机启动、计划摘要校验和预览生命周期。启动环境由 P0 核实 |
| R10 | 桌面 files.ts（桌面版 src/main/intake/preparation/files.ts）、imports.ts（桌面版 src/main/intake/preparation/imports.ts）、reconcile.ts（桌面版 src/main/intake/preparation/reconcile.ts）、session.ts（桌面版 src/main/intake/preparation/session.ts） | 提取追加去重、覆盖保护、恢复和对账规则。文件选择对接宿主，跨目录连续追加和取消保留已有选择 |
| R11 | 主线 [orca-launch.mjs](../../plugin/orca-launch.mjs) | 提取路径、目录注册、目标唯一性和结果核对。去掉对固定 `codex` 启动路径的依赖。打开目录和发给指定 Bot 使用不同回执 |
| R12 | 桌面 iris-contract.ts（桌面版 src/shared/iris-contract.ts）、query-proof.ts（桌面版 src/shared/query-proof.ts）、verification.ts（桌面版 src/main/intake/delivery/verification.ts）、inspection.ts（桌面版 src/main/intake/delivery/inspection.ts）、iris-call.ts（桌面版 src/main/intake/delivery/iris-call.ts） | 提取契约、查询与导出断言、人工复核和报告失效规则。接入证据等级和独立复现方式。模拟与静态检查均不能证明现场运行 |
| R13 | 桌面 source-proof.ts（桌面版 src/main/intake/delivery/source-proof.ts）、artifacts.ts（桌面版 src/main/intake/delivery/artifacts.ts）、trees-baseline.ts（桌面版 src/main/intake/delivery/trees-baseline.ts） | 提取原始字节对比、任务与设备核对、正式交付限制和文件归集。增加跨单归属、三方只读比较、独立验包与回退演练 |
| R14 | 桌面 tests/desktop（桌面版 tests/desktop）、plugin/test（桌面版 plugin/test） | 直接沿用测试意图和合成输入。把依赖 Electron 或旧存储的测试改为适配器合同测试，再加真实宿主场景 |

**移植顺序**　先登记来源、文件摘要、依赖和相应用例，再抽离纯逻辑。用相同输入比较旧实现和新适配器的结果，任何差异写明原因。最后接宿主。主线和桌面同名模块不整文件覆盖。旧窗口、路由中心、内置 Codex、DSH、独立角色库和定时观察不迁移。

## 3　imedical.agents 值得吸收的具体内容

快照里有 28 份 `.agents-plugin/plugin.json`，未见 `orca-plugin.json`。这些插件不能按原目录直接装入 Orca。对独立函数先做依赖和授权检查，再用固定样本比较行为。当前仅静态核对，以下各项均未作为新插件运行。

| 编号 | 固定版本的原始材料 | 建议的吸收方式 |
|---|---|---|
| R15 | [BOS 处理流程](https://gitee.com/skyler-cook/imedical.agents/blob/81bcaebb6670990b6924aa10560bf8743fea434a/workflows/bos-demand.workflow.md)、[需求澄清](https://gitee.com/skyler-cook/imedical.agents/blob/81bcaebb6670990b6924aa10560bf8743fea434a/plugins/demand-clarification-plugin/skills/demand-clarify/SKILL.md)、[业务基线校验](https://gitee.com/skyler-cook/imedical.agents/blob/81bcaebb6670990b6924aa10560bf8743fea434a/scripts/lib/demand-baseline.js)、[影响分析](https://gitee.com/skyler-cook/imedical.agents/blob/81bcaebb6670990b6924aa10560bf8743fea434a/plugins/demand-clarification-plugin/skills/demand-impact-analysis/SKILL.md) | 字段和反例可直接用作规格评审清单。适配 `checkBaseline` 要求的交付内容、保留行为、验收标准和变更前后、影响对象、确认依据。保留对隐含业务变化的检查 |
| R16 | [菜单同步说明](https://gitee.com/skyler-cook/imedical.agents/blob/81bcaebb6670990b6924aa10560bf8743fea434a/plugins/coding-iris-plugin/references/menu-knowledge-sync.md)、[refresh-menu.js](https://gitee.com/skyler-cook/imedical.agents/blob/81bcaebb6670990b6924aa10560bf8743fea434a/plugins/coding-iris-plugin/scripts/iris-tools/refresh-menu.js)、[sync-menu.js](https://gitee.com/skyler-cook/imedical.agents/blob/81bcaebb6670990b6924aa10560bf8743fea434a/plugins/coding-iris-plugin/scripts/iris-tools/sync-menu.js)、[query-knowledge.js](https://gitee.com/skyler-cook/imedical.agents/blob/81bcaebb6670990b6924aa10560bf8743fea434a/plugins/coding-iris-plugin/scripts/iris-tools/query-knowledge.js) | 借用来源、版本、归一化、对比和本地搜索办法。只接获准导出的本地输入。另写参数、脚本、权限组、过期与冲突识别，不沿用远程连接和目录假设 |
| R17 | [代码图谱说明及限制](https://gitee.com/skyler-cook/imedical.agents/blob/81bcaebb6670990b6924aa10560bf8743fea434a/plugins/iris-codegraph/README.md)、[静态构图](https://gitee.com/skyler-cook/imedical.agents/blob/81bcaebb6670990b6924aa10560bf8743fea434a/scripts/iris-codegraph-static/build-static.js)、[上下游查询](https://gitee.com/skyler-cook/imedical.agents/blob/81bcaebb6670990b6924aa10560bf8743fea434a/plugins/iris-codegraph/scripts/icg-query.js) | 借用 callers、callees、impact 查询定义。第一步在本地索引增加一跳反向引用，补齐共享入口的回归对象。方法级静态解析先做独立对照试验，不引入整套图数据库 |
| R18 | [离线开发](https://gitee.com/skyler-cook/imedical.agents/blob/81bcaebb6670990b6924aa10560bf8743fea434a/plugins/coding-iris-plugin/references/iris-offline-development.md)、[前端编码](https://gitee.com/skyler-cook/imedical.agents/blob/81bcaebb6670990b6924aa10560bf8743fea434a/plugins/coding-iris-plugin/references/frontend-encoding.md)、[源码基线](https://gitee.com/skyler-cook/imedical.agents/blob/81bcaebb6670990b6924aa10560bf8743fea434a/plugins/coding-iris-plugin/references/iris-code-baseline.md)、[清单比较](https://gitee.com/skyler-cook/imedical.agents/blob/81bcaebb6670990b6924aa10560bf8743fea434a/plugins/coding-iris-plugin/scripts/iris-tools/baseline-catalog.js)、[三方比较](https://gitee.com/skyler-cook/imedical.agents/blob/81bcaebb6670990b6924aa10560bf8743fea434a/plugins/coding-iris-plugin/scripts/iris-tools/source-sync-core.js) | 直接采纳原版、当前工作、最新院版分开保留的检查思路。适配清单比较与冲突样例。`mergeLayer` 涉及 Git 和归一化语义，不能替代院版字节核验 |
| R19 | [需求与代码归属](https://gitee.com/skyler-cook/imedical.agents/blob/81bcaebb6670990b6924aa10560bf8743fea434a/docs/demand-code-ownership.md)、[连续验收批次](https://gitee.com/skyler-cook/imedical.agents/blob/81bcaebb6670990b6924aa10560bf8743fea434a/plugins/demand-delivery-plugin/references/acceptance-session.md)、[交付入口](https://gitee.com/skyler-cook/imedical.agents/blob/81bcaebb6670990b6924aa10560bf8743fea434a/plugins/coding-iris-plugin/scripts/iris-tools/source-delivery.js)、[独立验包](https://gitee.com/skyler-cook/imedical.agents/blob/81bcaebb6670990b6924aa10560bf8743fea434a/plugins/coding-iris-plugin/scripts/iris-tools/source-delivery.ps1) | 吸收本人主动确认、仅选中范围、共享只归一次和独立验包。把 `own`、`parent`、`none` 映射为本单拥有、引用主单、无代码。以本地批次和文件摘要替代必须已有推送记录的前提 |
| R20 | [工作区覆盖层](https://gitee.com/skyler-cook/imedical.agents/blob/81bcaebb6670990b6924aa10560bf8743fea434a/docs/workspace-overlay.md)、[任务交接](https://gitee.com/skyler-cook/imedical.agents/blob/81bcaebb6670990b6924aa10560bf8743fea434a/docs/task-handoff.md)、[用户体验](https://gitee.com/skyler-cook/imedical.agents/blob/81bcaebb6670990b6924aa10560bf8743fea434a/agents/_shared/user-experience.md)、[工作台说明](https://gitee.com/skyler-cook/imedical.agents/blob/81bcaebb6670990b6924aa10560bf8743fea434a/tools/agents-workbench/react/README.md) | 借用项目差异配置、事实与未决项交接、关键决定优先展示。场景说明配到既有 Bot。交互采用 Orca 原生能力，不复制其工作台和运行环境 |
| R21 | [无人值守流程](https://gitee.com/skyler-cook/imedical.agents/blob/81bcaebb6670990b6924aa10560bf8743fea434a/workflows/bos-demand-unattended.workflow.md)、[夜间策略](https://gitee.com/skyler-cook/imedical.agents/blob/81bcaebb6670990b6924aa10560bf8743fea434a/docs/night-policy.md) | 仅提取停机条件、失败记录和交接检查项。无人值守、后台轮询、自动提交和回写均不启用 |

### 三个会左右方案的实证

1. **同名菜单不能只靠文件名去重。** [一份历史菜单表](https://gitee.com/skyler-cook/imedical.agents/blob/81bcaebb6670990b6924aa10560bf8743fea434a/vendor/imedical-knowledge/sources/menus/21d788caad8a2569.md)有 9,035 条带链接的记录，含名称标有「停用」的项目，共 6,709 个不同名称。按下述口径，477 个名称有不同链接或参数，149 组相同名称和 URL 仍有不同参数。第 4926、5135、8817 行的「会诊统计」分别为 58119、58467、63574，同指 `dhcem.consultstatis.csp`，对应 `Model=2`、`Model=1` 和空参数。第 4924 行的「会诊明细统计」58117 则指向 `dhcem.consultstatistic.csp`。这些是测试反例，不能作为目标医院事实。
2. **能同步菜单仍可能丢掉业务入口。** 上述 `refresh-menu.js` 第 205 行取 `LinkUrl` 等字段，不能保证另存的 `ValueExpression`、`JavascriptFunction` 被收齐。链接可能自带部分参数。需保存原字段、参数来源和缺失状态。桌面文件解析中去掉查询串的步骤只适合定位文件。
3. **找到外壳不等于拿到完整资源。** 同一历史表约 1,000 行参数涉及 `.raq`，是记录数。第 4954 行「会诊明细表」通过 `dhccpmrunqianreport.csp` 引用报表。[医生站 v9.2 参考清单](https://gitee.com/skyler-cook/imedical.agents/blob/81bcaebb6670990b6924aa10560bf8743fea434a/docs/reference/project-export-map/doctor/v9.2.txt)的 5,353 项里另有 MAC、INC、HTML、CSR。静态图谱也明确列出动态类、宏、嵌入式 SQL、Global 和 CSP 服务端调用等盲区。验收必须覆盖「知道还有资源，当前通道取不到」。

**统计口径和新增测试输入。** 以上数字只描述这份历史表。按未转义的列分隔符读取 9 个字段，18 条含转义竖线的记录也要完整保留。按原表名称和 URL 分组，参数只去首尾空白和成对的外层双引号。保留外层引号时，上述两项歧义数会变成 481 和 154。这个处理仅用于统计。实际定位仍保留原始表达式、脚本、权限与菜单 ID，不能据统计结果自动合并入口。建议将引号差异和转义分隔符纳入 A17。

**使用边界。** 对仓库根部的 [LICENSE](https://gitee.com/skyler-cook/imedical.agents/blob/81bcaebb6670990b6924aa10560bf8743fea434a/LICENSE) 和 [知识快照权属说明](https://gitee.com/skyler-cook/imedical.agents/blob/81bcaebb6670990b6924aa10560bf8743fea434a/vendor/imedical-knowledge/README.md) 分开处理。根仓采用 Apache 2.0，内含上游资料的再分发权限不能由此推定。首版只用自建脱敏样例或经授权的本院资料。后续移植第三方源码时逐文件检查来源、许可、声明和依赖。

## 4　对照《如何建设生产级流水线 agent》

《如何建设生产级流水线 agent》侧重部门建设。个人工作区先落到以下可检验的能力。

| 原章节 | 本版落点 | 保留到以后再做 |
|---|---|---|
| 1、2 目标、规格驱动 | P2A 简短规格、证据、明确不改项。P2C 取回真实源码后补设计与回退。P4A 逐项验收 | 统一部门模板审批 |
| 3 工程接入 | P0 单一宿主。P1 一院多单。P2A 至 P2B 按需导出项目、知识及代码地图 | 部门共享框架仓、统一目录迁移 |
| 4 知识、契约、MCP | P2A 版本化资料和产品衔接，P2B 反向影响，P3 受限工具，P4A 接口与查询验证 | 跨部门在线目录、全量图谱与向量服务 |
| 5、6 Skill 和发布 | P3 小份角色与场景说明。P5 元数据、参考、测试、版本、回退 | 组织级市场和推送安装 |
| 7 权限与数据 | P0 起验证凭据和执行权限。P2C 分开原件与可编辑副本。P3 核对外发范围和工具继承 | 企业统一身份、集中沙箱 |
| 8、9 质量和恢复 | P1 就有操作记录，P2C 故障注入，P3 限次暂停，P4A 证据等级，P5 固定评测 | 跨系统持续集成与正式发布门禁 |
| 10、11 并行、观测和成本 | P1 留运行编号与耗时。P3 单一写入者和隔离复核，P5 按版本统计，费用只作观测 | 云端执行池与集中监控 |
| 12 经验和知识更新 | P2A 版本切换和回退。P5 失败用例、脱敏草案、人工批准、复测后生效 | 自动从全部对话提炼和共享 |
| 13、14 多运行环境和跨团队 | P3 以固定交接内容和回执解耦，跨产品先生成协同清单 | 第二种宿主、跨团队 Agent 直接调用 |
| 15 工作台 | 在 Orca 用一页处理单据和决定，查看真实会话、产物与缺口 | 独立桌面门户 |
| 16 产品组建设 | P2C 验个人取码，P4B 验本地交付，P5 采用可计算的质量指标 | 两条产品线、多宿主验证和部门级验收另立范围 |

## 5　回归起点和已验证边界

| 范围 | 值得优先搬的测试名 | 新增检查 |
|---|---|---|
| 查单与建档 | `bos-client`、`bos-materials`、`bos-reconnect`、`intake-profile`、`intake-filing` | 身份切换、初始化超时、正文更新、附件未核实、手工单关联 |
| 源码定位 | `knowledge-benchmark`、`knowledge-history` | 同一 CSP 不同参数、停用、权限分组、图谱盲区和模板缺失 |
| 取码与恢复 | `remote-v2-managed`、`preparation-remote`、`preparation-picker`、`preparation-code`、`intake-recovery`、`orca-launch` | 跨窗口并发、回执丢失、补拉、路径碰撞、真实宿主与读端 |
| 验证交付 | `delivery-manual-review`、`delivery-verification`、`delivery-subset`、`inspection`、`iris-call` | 证据过期、共享归属、回退缺件、院版漂移、包被改动 |

插件测试位于 `plugin/test/*.test.mjs`，桌面测试位于 `tests/desktop/*.test.ts`。沿用的是已有用例的输入、预期和失败条件，不能直接用旧通过数给新插件验收。

**上一轮已有记录**　旧桌面 7 个测试文件 88 项和插件 5 个测试文件 97 项通过。桌面组含 30 个固定合成定位场景，其中 20 个可定位、10 个应拦截。命令、右侧面板和自定义编辑器的占位声明做过离线校验，零错误，两条脚本缺失提示。上一版浏览器交互稿看过四种视口。

**仍需真实验证**　新插件加载、权限和安装，真实 BOS 与附件、院端取码、模型及会话、IRIS 编译、真实 HISUI、导出和设备。上面的历史数字不说明这些路径可用。本次只修订规划，不执行第三方脚本、不安装插件、不操作线上单据。
