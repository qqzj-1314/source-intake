# P2B 入口与影响

2026-12-29 在 P2A 通过后实施。Windows、Node 22、Orca 1.4.324。开发及验收执行者按 A16 到 A20 分项检查。阶段验收通过，允许进入 P2C。

|编号|验收场景和实测|可重放记录|
|---|---|---|
|A16|独立对照旧桌面 tests/desktop/knowledge-benchmark.test.ts 的原始题目。A、B 两个隔离目录共 30 条。20 条正例均命中入口及各自 4 个精确文件。10 条反例均阻断直接取码。无越界、无额外文件。|[30 条逐项对照](evidence/p2b-summary.md) · [完整引用](evidence/p2b-benchmark.json) · test/locator-benchmark.test.ts|
|A17|同 CSP 同名三组参数及明细入口独立核验。缺参数时列候选，指定参数与权限后选中唯一菜单。停用、异院、异版、权限不符以及同名不支持的资源均不得直接命中。参数原文、权限与脚本分开保留。|test/locator-engine.test.ts · test/locator-ui.test.ts|
|A18|页面、JS、后台类、共享导出能看到引用与反向使用者。精确检索按摘要跳转到授权文件行。另一页面仅作回归参考，不在取回清单里。版本变化后拒绝使用旧摘要。|test/locator.test.ts · test/locator-ui.test.ts|
|A19|动态、宏、超长行、截断、模板、MAC 与 INC 有缺口说明。只取报表外壳不显示齐备。注释、示例字符串、跨目录路径不会自动扩大范围。|test/locator-engine.test.ts · test/locator-source.test.ts|
|A20|真实 Orca 以独立虚拟单验证空索引。指定 DemoQueue.js 后仅确认这一项，复读 ID 一致，首轮标为不完整。合成新依赖保留两次清单及新增项；重新计算范围、更换规格或账号后旧计划拒用，取消选源不会复活其他窗口已撤销的清单。|test/locator.test.ts · test/locator-store.test.ts · test/locator-ui.test.ts|

获准单另取用户本机已留存的一个 JS，只在本机内存静态定位。读取 26375 字节，570 行，检测到 7 个引用，保留未齐状态。未读取它指向的任何其他文件，未向医院发请求。实单和真实源文件均不进入合成回放。

静态索引不执行源码，没有可证明准确的路径时保留人工核对。以同一版中的确认历史和手工别名辅助定位，历史从不单独授予取码权限。样本可用性依赖本机授权与编码。源文件快照和菜单容量见 README。30 条合成回放只测回归，不能据此推算医院命中率。

完整回归 149/149 通过，无取消和跳过。另有 Orca test 1/1、插件 validate、check、严格 TypeScript 与独立编码组件打包解码通过。已确认新增只读 locateGet 不选文件、不冻结计划、不建档。
