# 入口与文件定位回放

复用桌面版 tests/desktop/knowledge-benchmark.test.ts 中的两套隔离样本。20 个正例的入口、4 个文件及所在样本均需严格一致，10 个反例必须阻断直接取码。以下均为合成输入。

|序号|范围|业务描述|预期入口|实测与原因|
|---|---|---|---|---|
|1|A|请为会诊明细统计增加会诊人筛选，导出同步|AConsult.csp|AConsult.csp · AConsult.js · web.AConsult.cls · AConsultXls.csp|
|2|A|急诊的“预检分诊记录”新增绿色通道原因|ATriage.csp|ATriage.csp · ATriage.js · web.ATriage.cls · ATriageXls.csp|
|3|A|护士执行单按条码定位就诊，支持打印|ANurse.csp|ANurse.csp · ANurse.js · web.ANurse.cls · ANurseXls.csp|
|4|A|改处方明细查询，增加收费状态|ADrug.csp|ADrug.csp · ADrug.js · web.ADrug.cls · ADrugXls.csp|
|5|A|卒中检诊登记要加拍照入口|AStroke.csp|AStroke.csp · AStroke.js · web.AStroke.cls · AStrokeXls.csp|
|6|A|病区统计报表按月统计|AWard.csp|AWard.csp · AWard.js · web.AWard.cls · AWardXls.csp|
|7|A|采血排队列表支持跨科室显示|ABlood.csp|ABlood.csp · ABlood.js · web.ABlood.cls · ABloodXls.csp|
|8|A|医生站里病案归档清单增加筛选|AAudit.csp|AAudit.csp · AAudit.js · web.AAudit.cls · AAuditXls.csp|
|9|A|检验结果浏览元素对齐|ALab.csp|ALab.csp · ALab.js · web.ALab.cls · ALabXls.csp|
|10|A|补打记录查询中展示工号|APrint.csp|APrint.csp · APrint.js · web.APrint.cls · APrintXls.csp|
|11|A|同名会诊页|拦截|多个同名或不同业务入口均匹配，请明确选择。|
|12|A|动态调用页|拦截|AD.csp 第 2 行 · 需人工确认后台类 · 动态后台调用 L2|
|13|A|无效导出页|拦截|AM.csp 第 2 行 · 授权样本缺件，请确认精确路径后补取 · Missing.csp，待核实的缺件 · Missing.csp|
|14|A|跨目录页面|拦截|AP.csp 第 2 行 · 引用越界、动态或路径不受支持 · ../other.js|
|15|A|找不到的菜单|拦截|无匹配入口，请提供授权样本或手工指定文件。|
|16|B|请为会诊明细统计增加会诊人筛选，导出同步|BConsult.csp|BConsult.csp · BConsult.js · web.BConsult.cls · BConsultXls.csp|
|17|B|急诊的“预检分诊记录”新增绿色通道原因|BTriage.csp|BTriage.csp · BTriage.js · web.BTriage.cls · BTriageXls.csp|
|18|B|护士执行单按条码定位就诊，支持打印|BNurse.csp|BNurse.csp · BNurse.js · web.BNurse.cls · BNurseXls.csp|
|19|B|改处方明细查询，增加收费状态|BDrug.csp|BDrug.csp · BDrug.js · web.BDrug.cls · BDrugXls.csp|
|20|B|卒中检诊登记要加拍照入口|BStroke.csp|BStroke.csp · BStroke.js · web.BStroke.cls · BStrokeXls.csp|
|21|B|病区统计报表按月统计|BWard.csp|BWard.csp · BWard.js · web.BWard.cls · BWardXls.csp|
|22|B|采血排队列表支持跨科室显示|BBlood.csp|BBlood.csp · BBlood.js · web.BBlood.cls · BBloodXls.csp|
|23|B|医生站里病案归档清单增加筛选|BAudit.csp|BAudit.csp · BAudit.js · web.BAudit.cls · BAuditXls.csp|
|24|B|检验结果浏览元素对齐|BLab.csp|BLab.csp · BLab.js · web.BLab.cls · BLabXls.csp|
|25|B|补打记录查询中展示工号|BPrint.csp|BPrint.csp · BPrint.js · web.BPrint.cls · BPrintXls.csp|
|26|B|同名会诊页|拦截|多个同名或不同业务入口均匹配，请明确选择。|
|27|B|动态调用页|拦截|BD.csp 第 2 行 · 需人工确认后台类 · 动态后台调用 L2|
|28|B|无效导出页|拦截|BM.csp 第 2 行 · 授权样本缺件，请确认精确路径后补取 · Missing.csp，待核实的缺件 · Missing.csp|
|29|B|跨目录页面|拦截|BP.csp 第 2 行 · 引用越界、动态或路径不受支持 · ../other.js|
|30|B|找不到的菜单|拦截|无匹配入口，请提供授权样本或手工指定文件。|

[逐行引用、候选、命中率与完整证据](p2b-benchmark.json)

源文件的输入生成和定位算法由 test/locator-benchmark-fixtures.ts 重放。额外场景独立测试，不改变上表原有分母。
