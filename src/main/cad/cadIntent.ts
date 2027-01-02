import type { ChatMessage } from '../../shared/types';
import { limits, partGeometry, type Part, type Point, type Drawing, type Entity } from '../../shared/cad';

type Source = { path: string; revision?: string };
type Operation =
  | { action: 'create'; part: Part; title: string }
  | { action: 'inspect'; source: Source }
  | {
      action: 'patch';
      source: Source;
      selector: string;
      diameter: number;
      previous?: number;
      direction?: 'grow' | 'shrink';
    };
export type CadIntent = (Operation & { filename?: string }) | { clarify: string };

const mechanical =
  /dwg|cad|机械图|零件图|安装板|底板|法兰(?!克福|西)|连接板|固定板|孔距|孔径|分度圆|螺栓孔|孔心|孔中心|闭合轮廓|多段线/iu;
const create = /^(?:用(?:cad|dwg))?(?:绘制|画出?|新建|生成|制作|出一张|设计|做)/iu;
const read = /^(?:读(?:取)?|看(?:看)?|查看|检查|解析|预览|打开|分析|识别|这张|这份|图中|列出)/u;
const actor = /^(?:请|麻烦)?(?:你)?(?:直接)?(?:帮我|给我|为我|替我)?/u;
const drafting =
  /(?:矩形|长方形|圆|直线|线段|多边形|折线|板).*\d|\d.*(?:矩形|长方形|圆|直线|线段|多边形|折线|板)/u;
const edit = /(?:修改|改成|改为|改到|调至|调整为|变成|增大|扩大|缩小|改大|改小|换成|改至|改一下|改下|改孔)/u;
const numeric = '(\\d+(?:\\.\\d+)?)';
const pair = /\((-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)\)/u;

function normalized(prompt: string) {
  return prompt
    .normalize('NFKC')
    .replace(/(\d)\s+(?=\d)/gu, '$1;')
    .replace(/\s+/gu, '')
    .replace(actor, '')
    .replace(/[。!]+$/u, '')
    .replace(/[ΦφØø⌀]/gu, '直径');
}
function reference(previous?: ChatMessage) {
  return previous?.role === 'assistant' &&
    !previous.inherited &&
    !previous.failed &&
    (previous.runStatus === 'completed' || previous.runStatus === 'needs_verification')
    ? previous.cadSnapshot
    : undefined;
}

/** Reserve technical drawings before the illustration model or the short-answer queue. */
export function cadRequest(
  prompt: string,
  attachments?: string[],
  previous?: ChatMessage
): CadIntent | undefined {
  const text = normalized(prompt);
  const files = attachments?.filter((file) => /\.dwg$/iu.test(file)) ?? [];
  const prior = reference(previous);
  const linked = files.length > 0 || Boolean(prior && /图|孔|直径|圆|图元|#|法兰|板/u.test(text));
  const drawing =
    create.test(text) &&
    (mechanical.test(text) ||
      (drafting.test(text) && /(?:毫米|mm|长\d|宽\d|直径\d|半径\d|\d[×x*]\d|\(\d+,)/iu.test(text)));
  const changing = edit.test(text) && (linked || mechanical.test(text) || /图元#|左下角的孔/u.test(text));
  const reading = read.test(text) && (linked || /dwg/iu.test(text));
  if (!drawing && !changing && !reading && !files.length) return;
  if (
    /^(?:怎么|如何|能否|可以|是否|能不能|为什么|教我|如果|假设|举例|不要|别|禁止)/u.test(text) &&
    !files.length
  )
    return;
  try {
    if (
      text.length > 600 ||
      /不要|无需|暂不|先不|别改|别画|不改|不画|取消|能否|是否|如何|怎么|如果|比如|例如|可以吗|吗[?。]?$|发送|上传|删除|覆盖|替换原|脚本|教程|代码|文件夹|另存到|保存到|导出到|[\\/]|https?:/iu.test(
        text
      )
    )
      throw Error('请单独说明需要新建、预览还是修改 DWG。只会在当前工作目录另存新图。');
    if (attachments?.length && (files.length !== 1 || attachments.length !== 1))
      throw Error('请一次只附上一张需要读取或修改的 DWG。');
    const raw = prompt.normalize('NFKC').trim();
    const named =
      /(?:另存为|保存为|文件名为?|命名为|输出为?)\s*[「“"]?([^“”「」"<>:|?*,。;]{1,80}\.dwg)[」”"]?[。!]*$/iu.exec(
        raw
      );
    const body = (named ? normalized(raw.slice(0, named.index)) : text).replace(/[,;。]$/u, '');
    const filename = named?.[1].trim();
    if (
      named &&
      (!filename ||
        /^\./u.test(filename) ||
        /[\x00-\x1f]/u.test(filename) ||
        /^(?:con|prn|aux|nul|com\d|lpt\d)\./iu.test(named[1]))
    )
      throw Error('请指定有效的新 DWG 文件名。');
    if (
      /(?:\.dwg|\.dxf|\.pdf|\.png|厘米|公分|英寸|米制以外|[0-9](?:cm|inch|m(?!m)|米)|[0-9]分米|[0-9]英尺|3d|三维|立体|剖视|公差|螺纹|沉头|倒角|开槽|键槽|盲孔|厚度|拉伸|渲染)/iu.test(
        body.replace(/#[a-f0-9]+/giu, '')
      )
    )
      throw Error('目前支持毫米制二维 DWG。请用毫米描述平面轮廓和孔位，已有图纸请通过附件选择。');
    const clean = body.replace(/毫米|mm/giu, '').replace(/[×*]/gu, 'x');
    if (drawing) {
      if (files.length || changing || /[?]/u.test(clean))
        throw Error('请分开提出新建和修改要求，避免把现有图纸当成新图。');
      const part = parsePart(clean.replace(create, ''));
      partGeometry(part);
      return {
        action: 'create',
        part,
        title: part.kind === 'plate' ? '安装板' : part.kind === 'flange' ? '法兰' : '二维草图',
        filename
      };
    }
    const source = files.length
      ? { path: files[0] }
      : prior
        ? { path: prior.path, revision: prior.revision }
        : undefined;
    if (!source) throw Error('请附上要处理的 DWG，或在刚读完图的同一会话中指定图元。');
    if (changing) {
      const match = new RegExp(
        '^(.*?)(?:从(?:直径)?' +
          numeric +
          ')?(?:修改为|改成|改为|改到|调至|调整为|变成|换成|改至|(?:增大|扩大|缩小|改大|改小)(?:到|为|至))(?:直径|孔径)?' +
          numeric +
          '$',
        'u'
      ).exec(clean);
      if (!match || Number(match[3]) <= 0)
        throw Error('请给出一个目标孔和最终直径，例如「把左下角的孔径改为 10 毫米」。');
      return {
        action: 'patch',
        source,
        selector: match[1],
        direction: /扩大|增大|改大/u.test(clean) ? 'grow' : /缩小|改小/u.test(clean) ? 'shrink' : undefined,
        previous: match[2] ? Number(match[2]) : undefined,
        diameter: Number(match[3]),
        filename
      };
    }
    if (named || !reading || /改|移动|增加|新建|导出|保存|去掉|移除|加孔|旋转|缩放|放大|缩小/u.test(clean))
      throw Error('支持预览 DWG 和修改圆的直径。请说「读取图纸」或「把图元 #34 的直径改为 10 mm」。');
    return { action: 'inspect', source };
  } catch (error) {
    return { clarify: error instanceof Error ? error.message : '请核对绘图参数。' };
  }
}

function parsePart(input: string): Part {
  // Consume only known dimensions. Unaccounted numbers and operations must not silently disappear.
  let rest = input
    .replace(
      /(?:并)?(?:输出|保存|导出|格式|生成)?(?:为|成)?(?:二维)?(?:cad|dwg)(?:图纸|图|格式|文件)?/giu,
      ''
    )
    .replace(/(?:单位为?|单位是)[,;]?/gu, '')
    .replace(/(?:尺寸为?|尺寸是)(?=\d)/gu, '');
  const take = (pattern: RegExp) => {
    const match = pattern.exec(rest);
    if (match) rest = rest.slice(0, match.index) + ';' + rest.slice(match.index + match[0].length);
    return match;
  };
  const value = (labels: string) => {
    const match = take(new RegExp('(?:' + labels + ')(?:为|是|=|:)?' + numeric, 'iu'));
    return match ? Number(match[1]) : undefined;
  };
  let part: Part;
  if (/闭合轮廓|多段线|多边形|折线/u.test(rest)) {
    const closed = /闭合|多边形/u.test(rest);
    const points: Point[] = [];
    let match;
    while ((match = take(pair))) points.push([Number(match[1]), Number(match[2])]);
    const first = points[0],
      last = points.at(-1);
    if (closed && first && last && first[0] === last[0] && first[1] === last[1]) points.pop();
    if (points.length < (closed ? 3 : 2)) throw Error('请按顺序提供顶点坐标，闭合轮廓至少需要三个顶点。');
    rest = rest.replace(
      /按|坐标|顶点|依次|连接|经过|经过点|闭合|轮廓|多段线|多边形|折线|起点|从|到|至|→|->/gu,
      ''
    );
    part = { kind: 'sketch', entities: [{ kind: 'polyline', points, closed }] };
  } else if (/法兰/u.test(rest)) {
    const outerDiameter = value('外径(?:直径)?|外圆直径');
    const boreDiameter = value('中心孔(?:直径|径)?|内径|内孔(?:直径|径)?');
    const pitchDiameter = value('(?:分度圆|节圆|pcd)(?:直径|径)?');
    const angle = value('起始角(?:度)?|首孔角度') ?? 0;
    const holes = take(/(\d+|[两二三四五六七八九十])(?:个|处|孔|-)(?:均布)?/u);
    const count = holes
      ? Number(holes[1]) || '〇一二三四五六七八九十'.indexOf(holes[1].replace('两', '二'))
      : 0;
    const holeDiameter = value('(?:螺栓|安装|通)?孔(?:直径|径)?|直径');
    if (!outerDiameter || !boreDiameter || !pitchDiameter || !count || !holeDiameter)
      throw Error(
        '请补全法兰外径、中心孔径、分度圆直径、均布孔数和孔径，例如「画法兰，外径 160，中心孔 65，分度圆直径 125，均布六个直径 12 的螺栓孔」。'
      );
    rest = rest.replace(/法兰盘?|均匀分布|均布|分布|(?:螺栓|安装|通)?孔|°|在|上/gu, '');
    part = { kind: 'flange', outerDiameter, boreDiameter, pitchDiameter, count, holeDiameter, angle };
  } else if (/板|矩形|长方形/u.test(rest)) {
    const size = take(/(\d+(?:\.\d+)?)[xX](\d+(?:\.\d+)?)/u);
    const length = size ? undefined : value('长度|长');
    const width = size ? Number(size[1]) : (length ?? value('宽度|宽'));
    const height = size ? Number(size[2]) : value(length === undefined ? '高度|高' : '宽度|宽|高度|高');
    if (!width || !height) throw Error('请给出板的长和宽，例如「画一块 120×80 mm 的安装板」。');
    const cornerRadius = value('(?:四角|四个角)?圆角(?:半径|r)?|r') ?? 0;
    const centerHole = take(
      /(?:在)?(?:中心|中间|正中)(?:处)?(?:打|开|有)?(?:一个)?(?:孔(?:直径|径)?|直径)(?:为|是)?(\d+(?:\.\d+)?)(?:的?(?:通|圆)?孔)?/u
    );
    const centerDiameter = centerHole ? Number(centerHole[1]) : undefined;
    if (centerDiameter === 0) throw Error('中心孔直径需要大于零。');
    const hasHoles = /孔|直径|边距|距边/u.test(rest);
    let edgeX = 0,
      edgeY = 0,
      holeDiameter = 0;
    if (hasHoles) {
      if (!/四角|四个角|四孔|四个|4个|4孔|4-/u.test(rest))
        throw Error('请明确孔位，目前安装板支持四角各一个等径孔。');
      const horizontal = value('(?:水平|横向|左右|x)(?:孔心)?(?:边距|距边)');
      const vertical = value('(?:竖向|垂直|纵向|上下|y)(?:孔心)?(?:边距|距边)');
      const distance = value(
        '(?:孔中心|孔心|中心)?(?:距离|距|离)(?:各|两|相邻)?(?:边缘|板边|边)|(?:孔心)?边距'
      );
      edgeX = horizontal ?? distance ?? 0;
      edgeY = vertical ?? distance ?? 0;
      holeDiameter = value('(?:安装|螺栓|通)?孔(?:直径|径)?|直径') ?? 0;
      if (
        !edgeX ||
        !edgeY ||
        !holeDiameter ||
        (distance !== undefined && (horizontal !== undefined || vertical !== undefined))
      )
        throw Error(
          '请说明四角孔径和孔中心到相邻两边的距离，例如「画 120×80 安装板，四个孔直径 8，孔心距边 15」。'
        );
      rest = rest.replace(/四角|四个角|四个|4个|4-|各(?:有|开)?(?:一个)?|打|开|(?:安装|螺栓|通|圆)?孔/gu, '');
    }
    rest = rest.replace(/(?:矩形|长方形)?(?:安装板|连接板|底板|固定板|平板|板)|矩形|长方形/gu, '');
    part = { kind: 'plate', width, height, cornerRadius, edgeX, edgeY, holeDiameter, centerDiameter };
  } else if (/直线|线段/u.test(rest)) {
    const start = take(pair),
      end = take(pair);
    if (!start || !end) throw Error('请提供起止坐标，例如「画一条 CAD 线段，从 (0,0) 到 (50,20)」。');
    rest = rest.replace(/直线|线段|从|到|至|起点|终点/gu, '');
    part = {
      kind: 'sketch',
      entities: [
        { kind: 'line', start: [Number(start[1]), Number(start[2])], end: [Number(end[1]), Number(end[2])] }
      ]
    };
  } else if (/圆/u.test(rest)) {
    const center = take(pair);
    const diameter = value('直径') ?? 2 * (value('半径|r') ?? 0);
    if (!diameter) throw Error('请给出圆的直径或半径。未指定圆心时使用原点。');
    const origin: Point = center ? [Number(center[1]), Number(center[2])] : [0, 0];
    rest = rest.replace(/圆心在?|圆形?|原点/gu, '');
    part = {
      kind: 'sketch',
      entities: [
        { kind: 'circle', center: origin, diameter },
        { kind: 'diameter', center: origin, diameter, leader: diameter / 5, angle: 30 }
      ]
    };
  } else throw Error('请指定要绘制的二维零件。支持矩形板、四角孔安装板、法兰、圆和线段。');
  if (rest.replace(/[,;:、的为是]|一[块张个条件]|二维|机械图|零件图|图纸|带|含|有|并标注尺寸|标注尺寸/gu, ''))
    throw Error('有未识别或重复的制图要求。请只描述一个零件及其尺寸，暂未出图。');
  return part;
}

type Circle = Extract<Entity, { kind: 'circle' }>;
const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;
export function selectedCircle(drawing: Drawing, request: Extract<CadIntent, { action: 'patch' }>): Circle {
  let text = request.selector
    .replace(/^(?:修改|把|将)/u, '')
    .replace(
      /(?:刚才|刚刚|上面|上一张|这张|这份|附件|图纸|图中|图上|指定|安装板|法兰盘?|底板|的|那个|这个|该|零件|dwg|cad)/giu,
      ''
    );
  const circles = drawing.entities.filter((e): e is Circle => e.kind === 'circle');
  const id = /^(?:图元|编号)?#([a-f0-9]+)(?:直径|孔径)?$/iu.exec(text);
  const at = pair.exec(text);
  let options = circles;
  if (id) options = circles.filter((e) => e.id === id[1].toUpperCase());
  else if (at) {
    if (
      !/^(?:圆心|孔心|中心|坐标)?(?:在|为)?@(?:处)?(?:圆|孔)?(?:直径|孔径)?$/u.test(text.replace(pair, '@'))
    )
      throw Error('请只指定一个孔心坐标。');
    options = circles.filter((e) => near(e.center[0], Number(at[1])) && near(e.center[1], Number(at[2])));
  } else {
    const direction = /^(左下|右下|右上|左上|最右|最左|最上|最下|右|左|上|下)(?:方|角|侧|边)?/u.exec(text);
    text = text.replace(direction?.[0] ?? '', '');
    if (
      !/^(?:中心孔|内孔|内径|外径|外圆|(?:安装|螺栓|通)?孔|圆)?(?:孔径|径|直径)?$/u.test(text) ||
      (!text && !direction)
    )
      throw Error('请通过图元编号、孔心坐标或明确的方位指定一个圆。');
    const bore = /中心孔|内孔|内径/u.test(text),
      outer = /外径|外圆/u.test(text);
    if ((bore || outer) && direction) throw Error('请只指定一个孔位或一个图元编号。');
    if (bore || outer) {
      // Use the common center for a hub and the outline bounds for a plate.
      options = circles.filter((e) =>
        circles.some(
          (other) =>
            near(e.center[0], other.center[0]) &&
            near(e.center[1], other.center[1]) &&
            (bore ? other.diameter > e.diameter : other.diameter < e.diameter)
        )
      );
      if (!options.length && bore && text.startsWith('中心孔')) {
        const outline = drawing.entities.filter(
          (e) => e.kind === 'line' || e.kind === 'arc' || e.kind === 'polyline'
        );
        if (outline.length) {
          const box = limits(outline);
          options = circles.filter(
            (e) =>
              near(e.center[0], box.left + box.width / 2) && near(e.center[1], box.bottom + box.height / 2)
          );
        }
      }
    } else if (direction) {
      for (const axis of [0, 1]) {
        const high = axis === 0 ? '右' : '上',
          low = axis === 0 ? '左' : '下';
        const key = direction[1];
        if (!key.includes(high) && !key.includes(low)) continue;
        const extreme = (key.includes(high) ? Math.max : Math.min)(...circles.map((e) => e.center[axis]));
        options = options.filter((e) => near(e.center[axis], extreme));
      }
    }
  }
  if (options.length !== 1) throw Error('没有唯一匹配的圆。请在图纸预览中选择目标，或指定图元编号。');
  const target = options[0];
  if (
    (request.direction === 'grow' && target.diameter > request.diameter) ||
    (request.direction === 'shrink' && target.diameter < request.diameter)
  )
    throw Error('目标直径与要求的调整方向不符。');
  if (request.previous !== undefined && !near(target.diameter, request.previous))
    throw Error('当前直径与指定的原始直径不符，请重新核对图纸。');
  if (near(target.diameter, request.diameter)) throw Error('该圆已经是这个直径，未重复生成副本。');
  return target;
}
