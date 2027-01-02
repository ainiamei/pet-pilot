import { wordDocument, verifyDraft } from '../export/documentBody';
import { decodeText, type Attachment } from './tables';
import { illustrate } from './wordLayout';
import type { ReportTask } from './intent';

const pending = '待确认';
const eight = [
  ['D1 团队与职责', 'D1|团队|成员|负责人'],
  ['D2 问题描述', 'D2|问题描述|不良现象|现象|客诉|问题'],
  ['D3 临时围堵', 'D3|临时措施|临时围堵|遏制措施|围堵|隔离'],
  ['D4 根因与证据', 'D4|根因|原因分析|原因'],
  ['D5 永久纠正措施', 'D5|永久措施|纠正措施|纠正|措施'],
  ['D6 实施与效果验证', 'D6|验证结果|效果验证|验证'],
  ['D7 防止再发', 'D7|预防措施|预防|防止再发'],
  ['D8 结案确认', 'D8|结案|关闭']
];

export async function industrialDocument(
  task: ReportTask,
  title: string,
  prompt: string,
  files: Attachment[]
) {
  const templates = files.filter((f) => /\.docx$/i.test(f.name));
  const photos = files.filter((f) => /\.(png|jpe?g|webp)$/i.test(f.name));
  const notes = files.filter((f) => /\.(txt|md)$/i.test(f.name));
  if (templates.length > 1 || photos.length + templates.length + notes.length !== files.length)
    throw Error('可附现场照片、TXT 或 Markdown 要点，以及一份含 {{正文}} 段落的 DOCX 模板。');
  if (!templates.length && /(?:套用|使用|按照|按).{0,8}模板/.test(prompt))
    throw Error('请附含 {{正文}} 段落的 Word 模板。');
  const material = [prompt, ...notes.map((n) => decodeText(n.bytes))].join('\n');
  if (material.length > 30000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(material))
    throw Error('请使用三万字以内的纯文本要点。');
  const blocks: Parameters<typeof wordDocument>[1] = [];
  const paragraph = (text: string, level = 0) => blocks.push({ type: 'text', text, level, prefix: '' });
  const table = (rows: string[][]) => blocks.push({ type: 'table', rows });
  const field = (aliases: string) =>
    [
      ...material.matchAll(
        new RegExp(
          '(?:^|[\\s,，。；;：:])(?:' +
            aliases +
            ')[ \\t]*[:：=][ \\t]*([^\\n；;]+?)(?=[，,]\\s*[\\p{L}\\d]{1,10}[:：=]|[\\n；;]|$)',
          'giu'
        )
      )
    ]
      .map((m) => m[1].trim())
      .join(' / ') || pending;
  const photo = (index: number) => paragraph('图 ' + (index + 1) + ' · ' + photos[index].name);
  const list = material
    .split(/\n|[;；]|(?:步骤|第)\s*\d+\s*(?:步|[.、:：])|(?:^|\s)\d+[.、]\s*/g)
    .map((s) => s.trim())
    .filter(Boolean);
  const rawSteps = material.match(/(?:步骤|工序|流程|检验项目|操作要点)[ \t]*[:：=][ \t]*([^\n]+)/)?.[1];
  const steps = rawSteps
    ? rawSteps
        .split(/(?:→|->|；|;|、|，|,)/)
        .map((s) => s.trim())
        .filter(Boolean)
    : list.slice(1).filter((l) => !l.match(/^[^:：=]{1,12}[:：=]/));
  const pair = task === 'sop' && photos.length === steps.length && photos.length > 0;
  paragraph('评审草稿  ·  未经批准不得作为生产或放行依据');
  table([
    ['产品或工序', '图号或物料号', '批次', '版本'],
    [field('产品|工序名称|产品名称|零件'), field('图号|物料号|料号'), field('批次|批号'), field('版本|版次')]
  ]);
  if (task === 'eight') {
    for (const [index, [name, aliases]] of eight.entries()) {
      paragraph(name, 1);
      const fact = field(aliases);
      if (index === 1 && fact === pending) {
        const description = prompt
          .split(/[，。；\n：:]/)
          .find((line) => /不良|异常|异响|投诉|开裂|松动|偏差|超差|漏装|毛刺|刮伤|破损/.test(line));
        paragraph(description ? '用户描述 · ' + description : pending);
      } else paragraph(fact);
      if (index === 1)
        table([
          ['发生时间', '工位', '影响数量', '影响范围'],
          [field('时间|日期'), field('工位|地点'), field('数量|不良数量'), field('范围|影响范围')]
        ]);
      if (index === 3) {
        paragraph('5 Why 追溯', 2);
        table([
          ['层次', '原因假设', '核实证据'],
          ...Array.from({ length: 5 }, (_, i) => [
            String(i + 1),
            field('Why\\s*' + (i + 1) + '|为什么' + (i + 1)),
            field('证据' + (i + 1))
          ])
        ]);
      }
      if (index === 5)
        table([
          ['责任人', '完成期限', '复测样本', '判定依据'],
          [field('责任人'), field('期限'), field('样本'), field('判定依据')]
        ]);
    }
  } else if (task === 'fmea') {
    paragraph('过程失效模式分析', 1);
    table([
      ['过程或功能', '失效模式', '后果', '潜在原因'],
      [field('工序|功能'), field('失效模式|失效'), field('后果|影响'), field('原因|根因')]
    ]);
    table([
      ['预防控制', '探测控制', '建议措施', '责任人'],
      [field('预防控制'), field('探测控制'), field('建议措施|措施'), field('责任人')]
    ]);
    paragraph('风险评审', 1);
    table([
      ['严重度 S', '发生度 O', '探测度 D', '评分依据'],
      [field('严重度|S'), field('发生度|O'), field('探测度|D'), field('评分依据')]
    ]);
  } else if (task === 'sip') {
    paragraph('检验与记录', 1);
    table([
      ['检验项目', '依据或限值', '方法或量具', '抽样', '实测与判定'],
      ...(steps.length ? steps : [field('项目')]).map((step) => [
        step,
        field('标准|限值|检验标准'),
        field('方法|量具'),
        field('抽样|抽样方案'),
        pending
      ])
    ]);
    paragraph('不合格处置与复检', 1);
    paragraph(field('处置|复检'));
  } else {
    paragraph('作业准备', 1);
    table([
      ['工具与工装', '物料', '安全要求'],
      [field('工具|工装'), field('物料'), field('安全要求|安全注意事项')]
    ]);
    paragraph('操作顺序', 1);
    if (pair)
      steps.forEach((step, i) => {
        paragraph(i + 1 + '  ' + step, 2);
        photo(i);
        paragraph('核对要点 · ' + field('要点' + (i + 1)));
      });
    else
      table([
        ['序号', '操作内容', '核对要点'],
        ...(steps.length ? steps : [pending]).map((step, i) => [String(i + 1), step, field('要点' + (i + 1))])
      ]);
    paragraph('完工核对与异常处理', 1);
    table([
      ['完工要求', '异常处置'],
      [field('完工要求|验收标准'), field('异常处置|异常处理')]
    ]);
  }
  if (!pair && photos.length) {
    paragraph('现场照片 · 按附件顺序', 1);
    photos.forEach((_, i) => photo(i));
  }
  paragraph('原始说明与评审记录', 1);
  for (const line of material.split(/\r?\n/)) if (line.trim()) paragraph(line.trim());
  table([
    ['编制', '审核', '批准'],
    [pending, pending, pending]
  ]);
  const lines = blocks
    .flatMap((b) => (b.type === 'table' ? b.rows.flat() : [b.text]))
    .map((s) => s.normalize('NFKC').replace(/[\s\u200b\u00ad]/gu, ''))
    .filter(Boolean);
  const bytes = await illustrate(await wordDocument(title, blocks), photos, templates[0]);
  await verifyDraft(bytes, 'docx', title, lines);
  return {
    bytes,
    summary:
      (templates.length ? '已套用 Word 模板。' : '') +
      '已整理为可编辑的评审草稿。' +
      (photos.length
        ? '已嵌入 ' +
          photos.length +
          ' 张照片，' +
          (pair ? '按附件顺序与步骤对应。' : '请核对照片与工序的对应关系。')
        : '') +
      '未提供的字段标为「待确认」，请核实后再批准。',
    check: photos.length ? '已回读核对正文、表格、原始说明和图片引用。' : '已回读核对正文、表格和原始说明。'
  };
}
