const tasks = {
  bom: 'BOM 比对',
  shortage: '缺料核对',
  drawing: '图纸参数提取',
  agreement: '技术协议差异',
  quotes: '供应商比价',
  estimate: '机加工估价',
  sop: '作业指导书 SOP',
  sip: '检验规范 SIP',
  eight: '8D 报告',
  fmea: '失效模式分析 FMEA'
};
export type IndustryTask = keyof typeof tasks;
export type ReportTask = Extract<IndustryTask, 'sop' | 'sip' | 'eight' | 'fmea'>;
export interface IndustrialRequest {
  task: IndustryTask;
  title: string;
  prompt: string;
  files: string[];
  clarify?: string;
}

/** Match bounded file jobs only. Explanations, editing a program and ordinary CAD turns keep their routing. */
export function industryRequest(prompt: string, files: string[] = []): IndustrialRequest | undefined {
  const text = prompt.trim();
  if (
    !text ||
    text.startsWith('/') ||
    (!files.length && /^(?:请问|想了解)|(?:能否|可以|能不能).{0,16}(?:吗|么|嘛)[?？。]?$/.test(text)) ||
    /^(?:什么是|请解释|讲解|如何|怎么|为什么)|是什么|怎么做|怎么写|如何写|有什么区别|示例代码|写个?脚本|写个?程序|(?:不[要用必]|别再?|禁止)(?:生成|制作|比对|提取|写)/i.test(
      text
    )
  )
    return;
  const compare = /对照|对比|比较|比对|差异|核对|检查|核查|校对|查漏|找出|标黄|查差|清洗|compare/i.test(text);
  const create =
    /生成|起草|编[写制]|撰拟|写\s*(?=SOP|SIP|8\s*D|FMEA|作业指导书|检验规范)|帮.{0,5}写|写[一个份下]|做|出一份|导出|拟[定写]|整理|制作|创建|撰写|输出|填[写充]|create|draft/i.test(
      text
    );
  const targets: IndustryTask[] = [];
  if (/缺料|物料缺口|库存缺口/.test(text) && (create || compare || /算|分析/.test(text)))
    targets.push('shortage');
  if (
    compare &&
    (/BOM|物料清单|物料编码|料号|零件清单/i.test(text) ||
      (/用量|物料编号/.test(text) && files.some((f) => /\.(xlsx|csv|tsv)$/i.test(f)))) &&
    !targets.length &&
    !/报价|比价/.test(text)
  )
    targets.push('bom');
  if (/技术协议|合同条款|协议条款|两份协议/.test(text) && (compare || /审[核查]/.test(text)))
    targets.push('agreement');
  const machining =
    /报价|估价|加工成本|核算成本|成本估算/.test(text) &&
    (/机加|工时|毛坯|加工|读图|图纸|材料费|零件|成本表|费率表/i.test(text) ||
      files.some((f) => /\.st(ep|p)$/i.test(f))) &&
    !/比价|比较报价|供应商报价/.test(text);
  if (machining) targets.push('estimate');
  if (
    !machining &&
    /比价|报价/.test(text) &&
    (create || compare || /提取|汇总|识别/.test(text) || (files.length && /比价/.test(text)))
  )
    targets.push('quotes');
  if (
    /图纸|工程图|铭牌|公差|粗糙度|技术要求|机械图/.test(text) &&
    /提取|识别|识读|抽取|读出|整理|参数表|OCR/i.test(text) &&
    !targets.length &&
    !files.some((f) => /\.dwg$/i.test(f))
  )
    targets.push('drawing');
  if (create) {
    if (/(?:^|[^a-z0-9])SOP(?![a-z0-9])|作业指导书/i.test(text)) targets.push('sop');
    if (/(?:^|[^a-z0-9])SIP(?![a-z0-9])|检验规范|检验指导书/i.test(text)) targets.push('sip');
    if (/(?:^|[^a-z0-9])8\s*D(?![a-z0-9])|八步改善报告/i.test(text)) targets.push('eight');
    if (/FMEA|失效模式分析/i.test(text)) targets.push('fmea');
  }
  const task = targets[0];
  if (!task) return;
  let clarify: string | undefined;
  if (
    targets.length > 1 ||
    /并(?:且)?(?:发送|上传|提交)|发给|写回|覆盖原|直接下发|更新ERP/i.test(
      text.replace(/(?:不要|无需|禁止|不用)(?:上传|发送|提交|写回|覆盖原|发给)/gi, '')
    )
  )
    clarify = '请每次只指定一项本地任务。只会生成新文件，不会写回系统或对外发送。';
  if (/PPT|幻灯片|演示文稿/i.test(text) && !files.length && !/离线|本地|内网/.test(text)) return;
  if (/PPT|幻灯片|演示文稿|另存为.{0,30}\.pdf/i.test(text))
    clarify = '本地核对输出 Excel，工业文档输出 Word 草稿。请确认需要的文件格式。';
  return { task, title: tasks[task], files, prompt: text, clarify };
}
