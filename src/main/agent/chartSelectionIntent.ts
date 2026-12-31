import type { ChartSelection } from '../office/chartSelection';

const quoted = /[「《“"]([^」》”"\r\n]{1,64})[」》”"]/u;
const axis =
  /(?:以|用|将|把)\s*([「《“"][^」》”"\r\n]{1,64}[」》”"]|[\p{L}\p{N}_()%-]{1,40}?)\s*(?:列\s*)?(?:作为|设为|当作|为|做)\s*(?:横轴|分类轴?|X轴)/iu;
const by =
  /按\s*([「《“"][^」》”"\r\n]{1,64}[」》”"]|[\p{L}\p{N}_()%-]{1,40}?)\s*(?=(?:画|绘制|做)(?:(?:折线|柱状|柱形|饼状?)图|图表))/u;
const category =
  /(?:横轴|分类列|X轴)\s*(?:为|是|用|选|使用|:)\s*([「《“"][^」》”"\r\n]{1,64}[」》”"]|[\p{L}\p{N}_()%-]{1,40})/iu;
const metrics =
  /(?:(?:只|仅)(?:展示|显示|绘制|画|看|选取|选|呈现|包含|使用|取用|用(?=\s*[「《“"]))(?:指标|字段)?|(?:展示|显示|绘制|画出)\s*(?=[「《“"])|(?:指标|数值列|数据系列|纵轴|Y轴)\s*(?:为|是|用|选|使用|:))\s*/iu;

function field(value: string) {
  return (quoted.exec(value)?.[1] ?? value).trim();
}

/** Stop at the boundary of a list. Additional actions must reach the outer intent checks. */
export function metricNames(text: string) {
  const names: string[] = [];
  let rest = text;
  for (;;) {
    const match = quoted.exec(rest);
    if (match?.index !== 0) break;
    names.push(field(match[0]));
    rest = rest.slice(match[0].length).replace(/^\s*列/u, '');
    const separator = /^\s*(?:、|,|和|及|以及|与)\s*(?=[「《“"])/u.exec(rest);
    if (!separator) break;
    rest = rest.slice(separator[0].length);
  }
  if (!names.length) {
    const plain = /^[\p{L}\p{N}_()%\-、]{1,128}(?=\s*(?:[,。;.!]|$))/u.exec(text);
    if (
      !plain ||
      /第.{0,4}列|[a-z]列|且|并|发给|提交|删除|筛选|导出|生成|制作|上传|排序|预测|计算|图表|PPT|折线图|柱状图/iu.test(
        plain[0]
      )
    )
      return;
    names.push(...plain[0].split(/、|以及|和|与|及/u));
    rest = text.slice(plain[0].length);
  }
  if (names.some((name) => !name) || /^\s*(?:[「《“"、]|和|与|及|以及|或|等|除外)/u.test(rest)) return;
  return { names, rest };
}

/** Extract explicit source constraints only. Never expand an ambiguous selection to the full table. */
export function chartSelection(input: string) {
  let command = input;
  const selection: ChartSelection = {};
  const range =
    /(?<![A-Za-z0-9_:$])\$?[a-z]{1,3}\$?\d{1,7}\s*:\s*\$?[a-z]{1,3}\$?\d{1,7}(?![A-Za-z0-9_:$])/iu.exec(
      command
    );
  if (range) {
    selection.range = range[0].replace(/[$\s]/gu, '').toUpperCase();
    const prefix = command
      .slice(0, range.index)
      .replace(
        /(?:(?:仅|只)(?:使用|读取|取|用|看|选)\s*)?(?:(?:数据|制图|单元格)?(?:范围|区域)\s*(?:是|为|:)?\s*)?$/u,
        ''
      );
    if (/!\s*$/u.test(prefix)) return;
    command = prefix + '附件' + command.slice(range.index + range[0].length);
  }
  const axisMatch = axis.exec(command) ?? category.exec(command) ?? by.exec(command);
  if (axisMatch) {
    selection.category = field(axisMatch[1]);
    if (!selection.category) return;
    command = command.replace(axisMatch[0], ' ');
  }
  const marker = metrics.exec(command);
  if (marker) {
    const parsed = metricNames(command.slice(marker.index + marker[0].length));
    if (!parsed) return;
    selection.metrics = parsed.names;
    command = command.slice(0, marker.index) + ' ' + parsed.rest;
  }
  if (
    metrics.test(command) ||
    by.test(command) ||
    /(?:横轴|纵轴|[xy]轴|分类列|数值列|数据系列|(?:制图|数据|单元格)(?:范围|区域)|[a-z]\$?\d+\s*[:~至到]|[a-z]\s*:\s*[a-z]|\$?[a-z]\$?\d+\s*(?:至|到|[-~])\s*\$?[a-z]\$?\d+)/iu.test(
      command
    )
  )
    return;
  return {
    command,
    selection: selection.range || selection.metrics || selection.category ? selection : undefined
  };
}
