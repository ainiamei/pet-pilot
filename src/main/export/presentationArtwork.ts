import type { Palette } from './presentationDesign';

interface SubjectPage {
  title: string;
  points: string[][];
  chart?: unknown;
}

const covers = [
  'sheet',
  'page',
  'camera',
  'archive',
  'calendar',
  'lock',
  'dialogue',
  'coordination'
] as const;
const figures = ['thirds', 'spacing', 'selection', 'questions', 'objective', 'roles'] as const;
export type Artwork = (typeof covers)[number] | (typeof figures)[number];

export const dialogueTopic =
  /访谈|采访|沟通技巧|沟通方法|倾听技巧|一对一沟通|反馈对话|\b(?:interviews?|active listening|communication skills)\b/iu;
export const coordinationTopic =
  /项目(?:启动|管理|规划|分工|协作|推进|计划)|团队协作|跨部门协作|里程碑规划|\b(?:project (?:kick[ -]?off|management|planning)|team collaboration)\b/iu;

const topics: Record<(typeof covers)[number], RegExp> = {
  sheet: /工作表(?!现|态|扬)|单元格|电子表格|(?<![a-z\d])(?:excel|spreadsheets?|google sheets?)(?![a-z\d])/iu,
  page: /文档排版|文字排版|版式设计|段落格式|文字处理|(?<![a-z\d])(?:word(?!\s+(?:of|games?|count|meaning))|typography|typesetting|google docs)(?![a-z\d])/iu,
  camera: /摄影|拍照|拍摄|照相机|构图|\b(?:photography|cameras?|photographic)\b/iu,
  archive:
    /文件管理|资料归档|备份|文件夹|数据恢复|档案管理|\b(?:backup|backups|file management|archiving)\b/iu,
  calendar: /日程|日历|时间管理|行程规划|排期|\b(?:calendars?|scheduling|time management)\b/iu,
  lock: /信息安全|数据安全|网络安全|保护隐私|隐私保护|账户安全|账号安全|密码管理|\b(?:cybersecurity|data security|privacy|passwords?)\b/iu,
  dialogue: dialogueTopic,
  coordination: coordinationTopic
};

function subject(value: string) {
  const matches = covers.filter((name) => topics[name].test(value));
  // The focus of a photo backup lesson is preservation, not photography.
  if (matches.length === 2 && matches.includes('archive') && matches.includes('camera')) return 'archive';
  return matches.length === 1 ? matches[0] : undefined;
}

/** A diagram has four rows and columns. Only outline a rectangular selection
 * that the text actually enumerates. A formula operand, another sheet or an
 * address outside the diagram cannot be represented by a plausible guess. */
export function sheetArea(text: string) {
  if (
    !/单元格|worksheet|\bcell\b/iu.test(text) ||
    !/录入|选中|输入|填写|选取|选择|data entry|\bselect\b/iu.test(text)
  )
    return;
  if (
    /[$=!]|\d\s*[:：]\s*[a-z]+\d|公式|计算.{0,6}(?:单元格|[a-z]\d)|合并|区域|formula|range|不要|不应|禁止|不能|仅供参考|多选|多行|多列|第\s*[\d一二三四五六七八九十]+\s*[行列]/iu.test(
      text
    )
  )
    return;
  const cells = Array.from(
    new Set(Array.from(text.toUpperCase().matchAll(/(?<![A-Z0-9_])[A-Z]+[0-9]+(?![A-Z0-9_])/gu), (m) => m[0]))
  );
  if (!cells.length) return { column: 2, row: 1, width: 1, height: 1 };
  if (
    cells.length > 1 &&
    /(?:或(?:者)?|而非|而不是|代替|替换为?|\bor\b)\s*(?:单元格)?\s*[A-D][1-4]/iu.test(text)
  )
    return;
  if (!cells.every((cell) => /^[A-D][1-4]$/u.test(cell))) return;
  const columns = cells.map((cell) => cell.charCodeAt(0) - 65);
  const rows = cells.map((cell) => Number(cell[1]) - 1);
  const column = Math.min(...columns),
    row = Math.min(...rows);
  const width = Math.max(...columns) - column + 1,
    height = Math.max(...rows) - row + 1;
  if (width * height === cells.length) return { column, row, width, height };
}

/** A conversational or planning headline needs supporting body text. A
 * caution about a particular technique doesn't negate the whole topic. */
function concept(heading: string, body: string) {
  if (/不要|无需|不用|禁止|不是|避免|放弃|\b(?:avoid|without|no)\b/iu.test(heading)) return;
  if (
    /开放(?:式|性)问题|开放式提问|提问技巧|设计问题|问题设计|追问(?:技巧|细节|经历|具体)|\b(?:open[- ]ended questions|asking questions|follow[- ]up questions)\b/iu.test(
      heading
    ) &&
    /受访|倾听|讲述|回答|访谈|对方|原话|经历|谈谈|描述一下|\b(?:respondents?|interviewees?|answers?|describe|tell me)\b/iu.test(
      body
    )
  )
    return 'questions';
  if (
    /(?:明确|对齐|确认|设定|制定|界定).{0,4}目标|目标(?:确认|对齐|设定|拆解)|验收标准|关键成果|\b(?:goals?|objectives?|success criteria)\b/iu.test(
      heading
    ) &&
    /交付|成果|验收|达成|衡量|指标|期限|预期|里程碑|\b(?:deliverables?|results?|measure|metrics?|deadline|milestones?)\b/iu.test(
      body
    )
  )
    return 'objective';
  if (
    /分工|角色(?:与|和)?职责|职责划分|分配任务|任务分配|责任划分|\b(?:delegation|roles and responsibilities|task assignment)\b/iu.test(
      heading
    ) &&
    /负责人|责任人|职责|成员|协作|负责.{1,8}(?:工作|沟通|交付)|\b(?:owners?|responsible|team members?)\b/iu.test(
      body
    )
  )
    return 'roles';
}

/** Only illustrate an explanation on this page. Don't infer a diagram from
 * a footnote, a product mention on a different slide, or a number alone. */
function figure(page: SubjectPage, cover: Artwork | undefined) {
  if (
    page.chart ||
    page.title.includes(' · ') ||
    page.points.length < 2 ||
    page.points.length > 4 ||
    page.points.some((item) => item.length !== 1)
  )
    return;
  const body = page.points.flat().join('\n');
  const illustration = concept(page.title, body);
  if (illustration) return illustration;
  const text = page.title + '\n' + body;
  if (/不要|不建议|避免使用|无需|不用|禁止|不应|不是|不适用|\b(?:avoid|never|without)\b/iu.test(text)) return;
  if (
    /三分(?:法|构图)|rule of thirds/iu.test(text) &&
    /画面|构图|主体|交叉点|交点|取景|摄影|frame|subject|composition/iu.test(text)
  )
    return 'thirds';
  if (
    /段前|段后|段落间距|paragraph spacing/iu.test(text) &&
    /留白|空白|间隔|距离|行距|line spacing|white space/iu.test(text)
  )
    return 'spacing';
  if ((cover === 'sheet' || subject(text) === 'sheet') && sheetArea(text)) return 'selection';
}

export function chooseArtwork(title: string, subtitle: string | undefined, pages: SubjectPage[]) {
  const cover = subject([title, subtitle].join(' '));
  const diagrams = pages.map((page) => figure(page, cover));
  // Repeated examples may require different spreadsheet selections. Only
  // suppress decorative motifs when the next page explains the same idea.
  return [
    cover,
    ...diagrams.map((key, i) =>
      (key === 'questions' || key === 'objective' || key === 'roles') && key === diagrams[i - 1]
        ? undefined
        : key
    )
  ];
}

const prefix = 'Intovo Art v1 ';

/** A marker selects the candidate for exact shape-tree verification, never
 * authorizes a restyle. Unmarked files are compared to the previous layout. */
export function savedArtwork(names: string[]) {
  return [...covers, ...figures].find((key) => names.includes(prefix + key + ' 1'));
}

export function isFigure(art: Artwork) {
  return figures.some((key) => key === art);
}

type Paint = (
  kind: 'rect' | 'ellipse',
  color: string,
  x: number,
  y: number,
  w: number,
  h: number,
  name: string
) => void;

/** Unit-square compositions use the same editable geometry as the in-chat
 * preview. Illustrations contain no additional text, data or linked assets. */
export function drawArtwork(art: Artwork, palette: Palette, paint: Paint, text = '') {
  const { paper, ink, tint, accent, secondary, highlight, strong, rule } = palette;
  const dark = palette.design === 'night';
  const edge = dark ? highlight : ink;
  const bright = palette.design === 'guide' ? 'FFCB65' : highlight;
  let index = 0;
  function name() {
    index++;
    return prefix + art + ' ' + index;
  }
  const box = (color: string, x: number, y: number, w: number, h: number) =>
    paint('rect', color, x, y, w, h, name());
  const dot = (color: string, x: number, y: number, d: number) =>
    paint('ellipse', color, x - d / 2, y - d / 2, d, d, name());
  const frame = (color: string, x: number, y: number, w: number, h: number, stroke: number) => {
    box(color, x, y, w, stroke);
    box(color, x, y + h - stroke, w, stroke);
    box(color, x, y, stroke, h);
    box(color, x + w - stroke, y, stroke, h);
  };
  switch (art) {
    case 'dialogue': {
      // Two voices. The height pattern is ornamental and has no scale.
      const bubble = (color: string, x: number, y: number) => {
        dot(color, x, y, 0.39);
        box(color, x, y - 0.195, 0.36, 0.39);
        dot(color, x + 0.36, y, 0.39);
      };
      bubble(dark ? bright : ink, 0.21, 0.317);
      for (const i of [-1, 0, 1]) dot(i ? paper : secondary, 0.39 + i * 0.133, 0.317, 0.075);
      dot(dark ? bright : ink, 0.103, 0.572, 0.09);
      dot(dark ? bright : ink, 0.048, 0.666, 0.039);
      bubble(dark ? secondary : highlight, 0.435, 0.629);
      for (const [i, h] of [0.064, 0.135, 0.224, 0.095, 0.16, 0.112, 0.045].entries())
        box(ink, 0.394 + i * 0.068, 0.629 - h / 2, 0.035, h);
      dot(dark ? secondary : highlight, 0.883, 0.878, 0.09);
      dot(dark ? secondary : highlight, 0.943, 0.955, 0.039);
      return;
    }
    case 'coordination': {
      // Project board with movable notes. No artificial progress or dates.
      box(edge, 0.072, 0.172, 0.881, 0.704);
      box(paper, 0.047, 0.148, 0.881, 0.704);
      box(ink, 0.047, 0.148, 0.881, 0.116);
      for (const i of [0, 1, 2]) {
        const x = 0.085 + i * 0.278;
        box(paper, x + 0.008, 0.195, 0.11, 0.021);
        box(tint, x, 0.302, 0.247, 0.509);
      }
      for (const [x, y, color] of [
        [0.101, 0.335, accent],
        [0.101, 0.548, ink],
        [0.379, 0.417, secondary],
        [0.657, 0.335, highlight]
      ] as const) {
        const mark = color === accent || color === ink ? paper : ink;
        box(color, x, y, 0.215, 0.176);
        box(mark, x + 0.024, y + 0.029, 0.128, 0.018);
        box(mark, x + 0.024, y + 0.067, 0.085, 0.012);
        dot(mark, x + 0.166, y + 0.129, 0.051);
      }
      return;
    }
    case 'questions':
      dot(tint, 0.5, 0.5, 0.92);
      dot(ink, 0.5, 0.385, 0.437);
      dot(tint, 0.5, 0.385, 0.217);
      box(tint, 0.27, 0.385, 0.23, 0.229);
      box(ink, 0.446, 0.493, 0.108, 0.153);
      dot(accent, 0.5, 0.78, 0.135);
      dot(highlight, 0.866, 0.775, 0.147);
      dot(ink, 0.938, 0.902, 0.058);
      return;
    case 'objective':
      for (const [i, color] of [tint, accent, paper, ink, secondary].entries())
        dot(color, 0.5, 0.5, 0.874 - i * 0.182);
      for (const p of [0.014, 0.779]) {
        box(ink, 0.491, p, 0.018, 0.207);
        box(ink, p, 0.491, 0.207, 0.018);
      }
      return;
    case 'roles':
      dot(tint, 0.5, 0.5, 0.92);
      for (const [x, y, color] of [
        [0.225, 0.392, accent],
        [0.775, 0.392, accent],
        [0.5, 0.314, ink]
      ] as const) {
        dot(color, x, y, 0.201);
        dot(color, x, y + 0.4, 0.403);
      }
      box(paper, 0.02, 0.8, 0.96, 0.2);
      box(secondary, 0.352, 0.8, 0.296, 0.032);
      return;
    case 'sheet':
    case 'selection': {
      const example = art === 'selection';
      const trim = example ? ink : edge;
      box(trim, 0.056, 0.135, 0.865, 0.739);
      box(paper, 0.035, 0.112, 0.865, 0.739);
      box(strong, 0.035, 0.112, 0.865, 0.128);
      for (const i of [0, 1, 2]) dot(i === 0 ? secondary : paper, 0.102 + i * 0.062, 0.173, 0.031);
      box(tint, 0.035, 0.24, 0.865, 0.098);
      box(tint, 0.035, 0.337, 0.108, 0.514);
      const cw = 0.189,
        rh = 0.128;
      for (let i = 0; i < 5; i++) {
        box(rule, 0.14 + i * cw, 0.24, 0.006, 0.612);
        box(rule, 0.035, 0.335 + i * rh, 0.862, 0.006);
      }
      const selected = example ? sheetArea(text) : { column: 1, row: 1, width: 1, height: 1 };
      if (selected) {
        const left = 0.143 + selected.column * cw;
        const top = 0.338 + selected.row * rh;
        const w = cw * selected.width,
          h = rh * selected.height;
        box(bright, left, 0.24, w, 0.098);
        box(bright, 0.035, top, 0.108, h);
        frame(accent, left - 0.008, top - 0.008, w + 0.016, h + 0.016, 0.016);
        box(accent, left + w - 0.017, top + h - 0.017, 0.039, 0.039);
      }
      if (!example) {
        box(ink, 0.605, 0.491, 0.355, 0.45);
        box(bright, 0.581, 0.467, 0.355, 0.45);
        box(ink, 0.622, 0.51, 0.275, 0.085);
        for (let i = 0; i < 9; i++)
          box(
            i === 8 ? accent : paper,
            0.622 + (i % 3) * 0.1,
            0.634 + Math.floor(i / 3) * 0.091,
            0.074,
            0.061
          );
      }
      return;
    }
    case 'page':
    case 'spacing': {
      const example = art === 'spacing';
      const trim = example ? ink : edge;
      box(trim, 0.175, 0.105, 0.724, 0.864);
      box(tint, 0.145, 0.074, 0.724, 0.864);
      box(paper, 0.115, 0.044, 0.724, 0.864);
      frame(trim, 0.115, 0.044, 0.724, 0.864, 0.013);
      box(accent, 0.209, 0.161, 0.379, 0.056);
      box(bright, 0.615, 0.161, 0.125, 0.056);
      for (const y of [0.325, 0.63]) {
        for (const [i, width] of [0.531, 0.467, 0.519, 0.302].entries())
          box(i === 0 ? ink : strong, 0.21, y + i * 0.051, width, 0.017);
      }
      if (example) {
        for (const y of [0.235, 0.515]) {
          box(tint, 0.209, y, 0.531, 0.065);
          box(accent, 0.164, y, 0.012, 0.065);
          for (const offset of [0, 0.057]) box(accent, 0.147, y + offset, 0.046, 0.008);
        }
      } else {
        // Text insertion caret and a typesetter's ruler.
        box(secondary, 0.665, 0.297, 0.015, 0.196);
        for (const y of [0.297, 0.478]) box(secondary, 0.633, y, 0.079, 0.015);
        box(ink, 0.371, 0.676, 0.602, 0.161);
        box(bright, 0.352, 0.657, 0.602, 0.161);
        for (let i = 0; i < 15; i++) box(ink, 0.386 + 0.036 * i, 0.657, 0.009, i % 5 === 0 ? 0.08 : 0.041);
      }
      return;
    }
    case 'camera': {
      dot(bright, 0.5, 0.5, 0.938);
      box(ink, 0.141, 0.217, 0.144, 0.101);
      box(accent, 0.169, 0.183, 0.089, 0.04);
      box(ink, 0.392, 0.152, 0.324, 0.139);
      box(paper, 0.436, 0.19, 0.235, 0.047);
      box(ink, 0.042, 0.267, 0.916, 0.519);
      box(paper, 0.053, 0.278, 0.894, 0.094);
      box(accent, 0.042, 0.386, 0.916, 0.311);
      box(ink, 0.108, 0.301, 0.147, 0.043);
      for (let i = 0; i < 5; i++) box(ink, 0.068 + i * 0.028, 0.428, 0.009, 0.23);
      dot(secondary, 0.894, 0.444, 0.054);
      for (const [i, tone] of [ink, paper, ink, strong, ink].entries())
        dot(tone, 0.551, 0.553, [0.61, 0.563, 0.525, 0.42, 0.301][i]);
      dot(highlight, 0.496, 0.49, 0.108);
      dot(paper, 0.625, 0.59, 0.044);
      return;
    }
    case 'thirds': {
      // A skyline at the lower third and the sun on the top-right
      // intersection. All gridlines share the exact viewport bounds.
      const x = 0.01,
        y = 0.13,
        w = 0.98,
        h = 0.735;
      const horizon = y + (2 * h) / 3;
      box(strong, x, y, w, h);
      dot(secondary, x + (2 * w) / 3, y + h / 3, 0.204);
      box(ink, x, horizon, w, h / 3);
      for (const [i, height] of [
        0.12, 0.197, 0.11, 0.26, 0.313, 0.189, 0.119, 0.077, 0.052, 0.036, 0.073, 0.11, 0.06, 0.126
      ].entries())
        box(ink, x + i * 0.07, horizon - height, 0.07, height + 0.004);
      box(ink, 0.319, horizon - 0.392, 0.007, 0.09);
      for (const [i, length] of [0.24, 0.18, 0.14, 0.072].entries())
        box(secondary, x + (2 * w) / 3 - length / 2, horizon + 0.032 + i * 0.038, length, 0.009);
      for (const i of [1, 2]) {
        box(paper, x + (w * i) / 3 - 0.003, y, 0.006, h);
        box(paper, x, y + (h * i) / 3 - 0.003, w, 0.006);
      }
      return;
    }
    case 'archive':
      box(edge, 0.118, 0.184, 0.298, 0.096);
      box(edge, 0.118, 0.254, 0.802, 0.591);
      box(accent, 0.079, 0.145, 0.298, 0.096);
      box(accent, 0.079, 0.215, 0.802, 0.591);
      box(tint, 0.214, 0.106, 0.542, 0.5);
      box(paper, 0.158, 0.174, 0.556, 0.448);
      box(ink, 0.206, 0.246, 0.247, 0.029);
      for (const y of [0.313, 0.37]) box(rule, 0.206, y, 0.449, 0.018);
      box(bright, 0.079, 0.436, 0.802, 0.37);
      box(ink, 0.141, 0.516, 0.237, 0.068);
      box(ink, 0.555, 0.511, 0.399, 0.399);
      box(paper, 0.571, 0.527, 0.367, 0.367);
      dot(ink, 0.754, 0.709, 0.3);
      dot(secondary, 0.754, 0.709, 0.146);
      dot(ink, 0.754, 0.709, 0.048);
      return;
    case 'calendar':
      box(edge, 0.106, 0.187, 0.83, 0.715);
      box(paper, 0.066, 0.147, 0.83, 0.715);
      frame(edge, 0.066, 0.147, 0.83, 0.715, 0.011);
      box(accent, 0.066, 0.147, 0.83, 0.169);
      for (const x of [0.224, 0.738]) {
        dot(strong, x, 0.218, 0.088);
        box(bright, x - 0.023, 0.075, 0.046, 0.165);
      }
      for (let i = 0; i < 28; i++) {
        const x = 0.169 + 0.104 * (i % 7),
          y = 0.438 + 0.107 * Math.floor(i / 7);
        if (i === 10) dot(accent, x, y, 0.094);
        else box(i % 7 > 4 ? secondary : ink, x - 0.022, y - 0.02, 0.044, 0.04);
      }
      return;
    case 'lock':
      dot(bright, 0.5, 0.5, 0.91);
      dot(ink, 0.5, 0.354, 0.44);
      box(ink, 0.28, 0.35, 0.44, 0.19);
      dot(bright, 0.5, 0.354, 0.253);
      box(bright, 0.374, 0.35, 0.252, 0.23);
      box(ink, 0.224, 0.45, 0.606, 0.396);
      box(accent, 0.197, 0.421, 0.606, 0.396);
      dot(paper, 0.5, 0.574, 0.145);
      box(paper, 0.471, 0.584, 0.058, 0.146);
  }
}
