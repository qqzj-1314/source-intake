// 159 / Sheet1, reviewed against December 2026 BOS modules and local changes.
// IDs identify examples in this export only. They never grant hospital access.
// An empty ID list denotes a supporting page, not a menu.
export type TeamPage={area:string;caption:string;ids:number[];terms:string[];variants?:string[]}
// Descriptions of this workbook only. Never supply these as hospital parameters.
const variants=new Map<number,string>([
  [59250,'EmType=Doc'],[59251,'EmType=Doc'],[59254,'EmType=Nur'],[59255,'EmType=Nur'],
  [58103,'CsType=Doc'],[58108,'CsType=Doc'],[60595,'CsType=Doc'],[58721,'CsType=Nur'],[59873,'CsType=Nur'],
  [58317,'CsType=Nur'],[61754,'CsType=Nur'],[58318,'CsType=Nur'],[61755,'CsType=Nur'],
  [58105,'Model=2'],[58119,'Model=1'],[58467,'Model=1'],[62131,'Model=1'],[62170,'Model=1'],[62182,'Model=1'],
  [59849,'SwitchSysPat=Y'],[60373,'动态参数'],[60469,'动态参数']
])
type Page=[stem:string,caption:string,ids:number[],terms?:string[]]
const routes=new Map<string,TeamPage>()
function pages(folder:string,prefix:string,area:string,items:Page[]){
  for(const [stem,caption,ids,terms=[]] of items){
    const path='src/frontend/'+folder+'/csp/'+prefix+stem+'.csp'
    if(routes.has(path))throw Error('本组入口重复 '+path)
    const detail=ids.filter(id=>variants.has(id)).map(id=>id+' · '+variants.get(id))
    routes.set(path,{area,caption,ids,terms,...(detail.length?{variants:detail}:{})})
  }
}
pages('emnur','dhcem.','急诊预检分诊',[
  ['patchecklev.hisui','预检分级',[55325,62095],['急诊分诊','预检分诊','护士分级','分诊时自动','抢救室默认','自动拉进抢救室','分诊干预','群伤管理','重大事件管理','无名氏']],
  ['register','预检分级查询',[56384,63177],['分诊记录查询','预检分诊查询']],
  ['checklevdataanalysess','分诊统计视图',[57629],['分诊统计查询']],
  ['triagedailyworkload','急诊预检分级日工作量上报',[59104,60635]],
  ['emvisitagain','急诊复诊',[60097]],['patRentList','出租用品',[56461],['出租用品管理']],
  ['patcurstatus','状态视图',[63064],['患者就诊视图']],
  ['green.audit','绿色通道审核',[61040],['急诊绿色通道管理']],
  ['green.rec','绿色通道登记',[],['取消绿通','绿通原因','绿色通道记录']],
  ['patchecklevinfo','患者分诊信息',[]],
  ['patgrouphurt','群伤登记',[]],['grouppat','群伤录入',[]],['grouppatmajor','重大事件患者关联',[]],
  ['levkey','分级指标关键字',[]],['levtheme','分级指标主题库',[]],['levfuncat','分级指标函数分类库',[]],
  ['gcs','GCS 评分',[]],['mews.hisui','MEWS 评分',[]],['esi.hisui','ESI 评分',[]],
  ['painlev.hisui','疼痛评级',[]],['patpain.hisui','疼痛评分',[]],['rems.hisui','REMS 评级',[]],
  ['childemr.hisui','儿童早期预警评分',[]],['falllev.hisui','跌倒评分',[]],['hurtlev.hisui','创伤评分',[]]
])
pages('emnur','dhcem.','门急诊护士与留观',[
  ['nur.main.hisui','护士执行',[55369],['门诊护士执行','急诊护士新','留观护士执行','采血叫号','来邦叫号','护士执行医嘱概览']],
  ['nur.exec.hisui','执行医嘱明细',[],['护士执行医嘱管理','执行单打印','输液瓶签','执行记录打印','检验号查询','自动执行打印','自动打印','条码打印']],
  ['bloodline','采血排队',[60335],['采血室排队管理','采血队列','登记号入队','采血排号']],
  ['bloodstatis','采血工作量',[60781]],['nuraddorder','护士补录医嘱',[56437]],
  ['nurorder','诊疗',[59849],['护士诊疗']],['obsroomseatnew','急诊床位图',[57547],['留观床位图','留观床位管理']],
  ['patientseatnew','输液室座位安排',[56430],['输液室座位图','门诊输液座位图']],
  ['patkeptobs','留观患者查询',[56477]],['keptpatana','留观统计视图',[57628],['留观统计']],
  ['showordnum','已执行医嘱查询',[57944,63501],['执行医嘱查询','已执行医嘱管理']],
  ['transfusion','输液记录查询',[61011]],['waittohospat','待入院管理',[58951]],
  ['warddailyworkload','急诊病区日工作量统计',[59101]],
  ['deathregquery','患者死亡登记',[58787,62126]],['disambulance','急诊救护车派车管理',[59102]],
  ['skinTest','皮试管理',[],['皮试管理模块']],['patbottlelable','输液瓶签打印',[]],
  ['ordexecdetail','医嘱执行明细',[]],['nur.execformset.hisui','门诊护士执行设置',[]],
  ['nurshiftindex','急诊交班本指标项',[]]
])
pages('emdoc','dhcem.','急诊医生与交班',[
  ['patlistmain','急诊患者查询',[57448,62269],['急诊患者管理','急诊医生新','急诊医生统计查询']],
  ['patlist','急诊患者列表',[]],['patoverviews','急诊患者信息总览',[]],
  ['doctrepatlist','医生收治病人列表',[59095,59125,59127]],
  ['empatchecklev','更改急诊患者分级',[57314],['急诊患者级别变更']],
  ['emstateview','急诊患者状态查询',[60465]],['visitstat','急诊患者状态改变',[50249,53972],['急诊病人状态改变','留观病人状态修改']],
  ['gua.guarantee','急诊担保申请',[57673]],['dictype','外院科室维护',[63178],['急诊基础字典维护']],
  ['bedsideshiftsdoc','医生交班本',[59249],['急诊医生交班','急诊医生交接班管理']],
  ['bedsideshiftsnur','护士交班本',[59253],['急诊护士交班本','急诊留观区交班','急诊抢救区交班']],
  ['bedsideshiftquery','交班本查询',[59250,59254]],['shiftpatquery','交班病人查询',[59251,59255]],
  ['bedsideshiftprint','交班本打印',[]],['shiftwrite','交班书写',[]],['stayobsleavehos','留观离院',[]]
])
pages('emdoc','dhcemc.','急诊评分',[
  ['scorepersys','急诊医生评分',[59800,59816],['急诊评分管理','评分评级管理']],
  ['scorequery','评分量表查询',[59812]],['scoretabmain','评分量表维护',[],['TI评分必填','评分表维护','必填配置']],
  ['scoretabreview','评分量表录入',[],['TI评分','评分表保存','评分写回','评分必填校验','量表预览']]
])
pages('cons','dhcem.','会诊管理',[
  ['consultmain','会诊申请',[58094,58468,58317,61754,62020,62179],['医生会诊申请','护士会诊申请','护士会诊']],
  ['consultaudit','会诊审核',[58103,58108,58721,59873,60595,62021]],
  ['consultquery','会诊处理',[58102,58318,58465,61755,61804,62063,62129,62176,62180,62510],['会诊执行','会诊处理列表']],
  ['findconsult','会诊查询',[58121,58466,62130,62181,62922],['会诊查询会诊评价','医务管理会诊查询']],
  ['consultpathis','会诊查询',[58677],['患者会诊历史']],
  ['consultstatbymon','会诊统计按月',[61081,62183]],['consultstatis','会诊统计',[58105,58119,58467,62131,62170,62182],['全院会诊统计']],
  ['consultstatistic','会诊明细统计',[58117],['会诊明细','会诊汇总','会诊导出']],
  ['consultwrite','会诊记录单',[60373],['书写会诊意见','会诊记录书写','会诊病区','完成会诊','会诊评价','病人不在','会诊提醒']],
  ['consult','会诊申请明细',[]],['consultnur','护理会诊申请',[]],['consultauditnur','护理会诊审核',[]],
  ['consschedul','会诊排班',[],['会诊值班表','批量排班']],['consultord','会诊医嘱',[]],['consultorder','会诊开嘱',[]],
  ['consultstatiseval','会诊评价统计',[]],['consapptable','会诊评价表',[]],
  ['consultsee','会诊查看',[]],['consultarr','会诊到达登记',[],['取消到达']],
  ['printconinterface','会诊归档打印',[],['会诊归档','会诊CA签名','会诊签名图片','批量归档','按就诊归档']],
  ['printconsone','会诊记录单打印',[],['会诊单打印','单条打印','多科合并打印','HIS会诊打印']],['consultmoreprint','多学科会诊讨论记录打印',[]],
  ['consworkflow','会诊工作流',[]],['consultgroup','会诊组',[]],['consultdictype','会诊字典',[]]
])
pages('mdt','dhcmdt.','多学科会诊 MDT',[
  ['main','MDT会诊申请',[59261,59273,62023]],['platform','MDT会诊处理',[59262,59712,59758,61938,62912],['MDT会诊安排']],
  ['conslistmain','MDT会诊执行',[59264,59274,61806,62803],['MDT会诊执行-医技']],
  ['consportal','MDT会诊中心',[59263],['MDT会诊中心管理']],['batmodexp','批量修改专家',[59768]],
  ['consrequery','MDT会诊数据统计',[60450],['MDT统计分析']],['consfeestas','MDT各组会诊费用统计',[60452]],
  ['consgroupstat','MDT各组会诊总量统计',[60451]],['controlstat','MDT各组会诊质控统计',[60453]],
  ['disgroupstat','MDT全院病种统计',[59266]],['docworkloadstat','MDT全院医师工作量统计',[59268]],
  ['hosmdtstat','MDT全院统计',[59265]],['reqlocstat','MDT全院科室会诊统计',[59267]],
  ['tumstagestas','MDT病例不同分期情况所占比例',[60454]],['write','会诊记录单',[60469],['MDT会诊记录单']],
  ['consarrange','MDT安排',[]],['consdiscuss','MDT会诊讨论',[]],['consopinion','MDT会诊意见',[]],
  ['printconsmdtopin','MDT会诊记录打印',[],['MDT会诊意见打印']],['printconsmdt','MDT会诊申请单打印',[]],
  ['printconsinfotoemr','MDT病历归档打印',[]],
  ['expertman','MDT专家管理',[]],['makeresources','MDT资源管理',[]],['dictype','MDT配置管理',[]]
])
pages('emdoc','doc.emdoc.emc','胸痛中心',[
  ['chestpaincenter','胸痛工作站',[62311,62333,62899],['胸痛中心工作站','胸痛中心工作流管理']],
  ['chestpainmain','胸痛中心首页',[62309,62331,62495]],['chestpainpatlist','胸痛查询',[62310,62332,62898],['胸痛中心患者管理','胸痛中心查询统计']],
  ['chestpainpattrend','胸痛患者趋势图',[62314,62335],['胸痛中心统计视图']],
  ['chestpaintarget','胸痛质控指标',[62312,62313,62334,62336],['胸痛认证指标','胸痛中心质控分析']],
  ['chestpainregister','胸痛登记',[]],['chestemergency','胸痛急诊处置',[]],['chesttimeline','胸痛时间轴',[]],
  ['chestoperandintervene','造影及介入治疗',[]],['chestcardiologytreat','胸痛心内科治疗',[]],
  ['chestconduit','胸痛导管室',[]],['chestpainprint','胸痛打印',[]]
])
pages('emdoc','doc.emdoc.emc','卒中中心',[
  ['strokecenter','卒中工作站',[62318,62339,62499],['卒中中心工作站']],
  ['strokemain','卒中中心首页',[62316,62337,62497]],['strokepatlist','卒中查询',[62317,62338,62498],['卒中中心查询统计']],
  ['strokepattrend','卒中患者趋势图',[62320,62341,62501]],['stroketarget','卒中质控指标',[62319,62340,62500]],
  ['strokeemwithinhosp','卒中院内急诊',[],['采血标本接收人','头颅CT检查技师','specimenReceiver','headCTTechnician']],
  ['strokeprehosp','卒中院前',[]],['strokeward','卒中病房',[]],['strokeoutcome','卒中转归',[]],['strokeprint','卒中打印',[]]
])
pages('emdoc','doc.emdoc.emc','创伤中心',[
  ['traumacenter','创伤工作站',[62324,62344,62903],['创伤中心工作站','创伤中心工作流管理']],
  ['traumamain','创伤中心首页',[62322,62342,62901]],['traumapatlist','创伤查询',[62323,62343,62902]],
  ['traumapattrend','创伤患者趋势图',[62326,62346,62905]],['traumatarget','创伤质控指标',[62325,62345,62904]],
  ['patchecklev','创伤预检分诊',[],['创伤登记','创伤分诊']],['traumain.v2','创伤住院信息',[]],
  ['traumapre.v2','创伤院前',[]],['traumaoutcome','创伤转归',[]],['traumaprint.v2','创伤打印',[]],
  ['traumapi.v2','创伤患者信息',[]],['traumaoe.v2','创伤门急诊信息',[],['创伤院内接诊']],
  ['traumatrf','创伤转院信息',[]],['traumapatlist.v2','创伤患者列表',[]]
])
pages('emph','doc.emph.','院前急救与 120',[
  ['disambman','急救派车',[62362,62454],['医院院前急救派车管理','急救派车(院前)']],
  ['dispatchtask','调度任务',[62364],['院前急救任务管理','院前急救任务调度']],
  ['eventmonitor','急救事件查询',[62387]],['medrec','急救病历',[62370],['院前急救电子病历','院前急救医疗工作站']],
  ['medrecaudit','病历审核',[62371]],['medrecquery','病历查询',[62369]],['orgman','基础数据',[62378]],
  ['preinjoin','院前院内衔接大屏',[62379],['院前急救信息衔接','院前急救院内信息共享']],
  ['queryconsult','会诊查询',[62367],['远程会诊查询']],['remconsult','远程会诊',[62366]],
  ['taskstats','急救任务统计',[62388]],['prehosreg','院前登记',[]],['prehosvisreg','急诊院前出诊记录',[]],
  ['medrecprint','急救病历打印',[]],['monitorplat','院前监护平台',[]],['patprehosinf','患者院前信息',[]]
])
pages('emnur','nur.emph.','院前急救护理',[
  ['medrecnur','护理病历查询',[62373]],['nurcheckup','护士上班检查',[62375]]
])
pages('preadt','dhcpresc.','处方智能审核',[
  ['main','门诊处方审核',[61587,61615,61633],['门诊处方前置审核','处方审核','门诊审方']],
  ['mainin','住院医嘱审核',[61614,61616,61634,61726],['医嘱审核','住院处方审核','住院医嘱审核-处方','住院审方']],
  ['dicscheme','审方资源管理',[61588,61617,61618,61619,61620],['审方科室分配']],
  ['dictype','审方字典维护',[61589]],['queryaudit','医嘱审核查询',[61590,61812]],
  ['sharelist','已分享审核记录查询',[62052]],['interventionquerybydrug','审核干预情况(按药品)',[61591]],
  ['interventionquerybyloc','审核干预情况(按科室)',[61592]],['interventionquerydoc','审核干预情况(按医生)',[61594]],
  ['interventionquerypha','审核干预情况(按药师)',[61593]],['auditdetail','审方明细',[]],
  ['auditstart','启动审方',[]],['batchview','批量审核查看',[]],['dicschemeloc','审方科室',[]]
])
pages('pdss','dhcckb.','安全用药与临床知识库',[
  ['basedemo','智能审查',[61577],['合理用药审查']],['checkrule','知识适配',[61567]],
  ['ckbdictionnew','实体注册',[61559]],['datacontrastandstorage','知识映射',[61569]],
  ['dictionary','标准字典目录',[61562]],['dictionaryext','项目字典目录',[61595]],
  ['drugdetail','规则管理',[62571]],['drugrank','处方审核结果分析',[62467,62490]],
  ['editdictionary','字典属性维护',[62576]],['editprop','药品属性维护',[61564]],
  ['flowcenter','流量中心',[61578]],['grantauth','知识授权',[61568]],['importcompare','对照信息导入',[61598]],
  ['intrevmonitor','监测中心',[61558]],['operationcenternew','运营中心',[61574]],
  ['pdss.index','药品知识查询',[61571,62474],['药品知识库']],['phaclsdrugmanage','药学分类查询',[61563,61572],['结构化知识维护']],
  ['problemscenter','问题中心',[61576]],['property','属性注册',[61560]],['rule.index.edit','药品规则管理',[61565]],
  ['rule.priority','知识管控',[61579]],['searchcondic','未匹配药品查询',[62247]],
  ['rule.editor','药品规则编辑',[]],['drugrankdetails','处方审核结果明细',[]],['pdss.instruction','药品说明书',[]]
])
export const teamPages:ReadonlyMap<string,TeamPage>=routes

// Templates are never executable routes. A same-stem RPX is listed as
// reference material when the export asks for RAQ, never as an exact match.
export const teamReports=new Map<string,TeamPage>()
for(const [stem,caption,ids] of [
  ['DHCEM_NoVisit','未就诊统计',[57266]],['DHCEM_AvgObservationTime','平均留观时间统计',[57267]],
  ['DHCEM_LevelNum','各分级人数统计',[57268,61128,61201]],['DHCEM_AdmNum','时间段就诊人次统计',[57269]],
  ['DHCEM_PatCheckLevCountOfPart','预检分级分区统计',[57270,60619]],
  ['DHCEM_PatCheckLevReturnOfAdm','72小时重返统计',[57271,60621,61135,61198]],
  ['DHCEM_PatCheckLevFirstVisOfAdm','预检分级首诊分布',[57272,60622]],
  ['DHCEM_PatCheckLevVisitStatus','预检分级转归状态统计',[57273]],
  ['DHCEM_PatCheckLevInpatStat','预检分级患者转住院按科室统计',[57274]],
  ['DHCEM_分诊红区统计来诊方式总计','红区患者来诊方式统计',[57275,60618]],
  ['DHCEM_分诊统计分诊科室总计','急诊患者分诊科室统计',[57276]],
  ['DHCEM_PatTypeNum','特殊人群的统计',[57842]],['DHCEM_PatSourceNum','患者来源的统计',[57843]],
  ['DHCEM_PatScreenNum','筛查的患者统计',[57844,60632]],['DHCEM_PatSpecNum','六大病种的统计',[57845]],
  ['DHCEM_PatCombNum','复合伤统计',[58118,60620]],['DHCEM_Green','绿色通道患者统计',[58162]],
  ['DHCEM_LevelRep','急诊预检分级报告',[58163]],['DHCEM_PatCare','入院患者号别统计及明细',[58167,60616]],
  ['DHCEM_PatCareAll','分诊号别统计及明细',[58168,60633]],['DHCEM_NumByAge','发烧38度以上患者统计',[58169,60617]],
  ['DHCEM_EmPatHBRateStat','急诊患者输血前HB比例',[59100]],['DHCEM_DailyWorkLoad','急诊科工作报表',[59103,60634]],
  ['急诊分诊与急诊就诊患者例数之比','急诊分诊与急诊就诊患者例数之比',[60417,60623]],
  ['急诊高危患者停留时间','急诊高危患者停留时间',[60418,60624]],
  ['急诊抢救室人数与死亡例数','急诊抢救室总人数与死亡例数',[60420,61132,61195]],
  ['急诊高血压规范化管理项目患者人数明细表','急诊高血压规范化管理项目患者人数明细表',[60421,60625]],
  ['危险性上消化道出血患者登记人数','急诊危险性上消化道出血患者登记人数',[60422,60626]],
  ['急诊中毒患者登记人数','急诊中毒患者登记人数',[60423,60627]],['急诊创伤患者登记人数','急诊创伤患者登记人数',[60424,60628]],
  ['急诊卒中患者登记人数','急诊卒中患者登记人数',[60425,60629]],['急诊胸痛患者登记人数','急诊胸痛患者登记人数',[60426,60630]],
  ['急诊清创手术病人总数','急诊清创手术病人总数',[60427,60631]],
  ['急诊年急诊输液病人数统计表','急诊年急诊输液病人数统计表',[60428]],['急诊住科院','急诊住科院统计',[60429,60614]],
  ['急诊患者分诊率','急诊患者分诊率',[60969,62537,62882]],['DHCEM_DocRatio','急诊医患比',[61127,61199]],
  ['DHCEM_AvgObservationTimeMed','抢救室滞留中位数',[61129,61192]],['DHCEM_SurRatio','急诊手术患者死亡率',[61133,61196]],
  ['DHCEM_NurRatio','急诊护患比',[61136,61200]],
] satisfies Page[])teamReports.set(stem+'.raq',{area:'急诊质控统计',caption,ids,terms:[]})
for(const [stem,ids] of [
  ['急诊急性心肌梗死患者门药时间',[60967,61130,61193]],['急诊急性心肌梗死患者门球时间',[61131,61194]],
  ['急诊高危患者绿色通道停留时间收住院比例',[60968]]
] as [string,number[]][])teamReports.set(stem+'.rpx',{area:'急诊质控统计',caption:stem,ids,terms:[]})
