import type { PresentationDesign } from '../../shared/presentation';
import { coordinationTopic, dialogueTopic } from './presentationArtwork';

export interface Palette {
  design: PresentationDesign;
  ink: string;
  paper: string;
  body: string;
  muted: string;
  accent: string;
  strong: string;
  tint: string;
  rule: string;
  highlight: string;
  secondary: string;
  alternate: string;
  inverse: string;
}

const palettes: Record<PresentationDesign, Palette> = {
  night: {
    design: 'night',
    ink: '10263C',
    paper: 'FCFDFB',
    body: '203E51',
    muted: '476374',
    accent: '006D65',
    strong: '0A514F',
    tint: 'DDF3EB',
    rule: 'C8DAD9',
    highlight: '61DDC0',
    secondary: 'FFBE72',
    alternate: 'EAF0F6',
    inverse: 'BCD9E2'
  },
  report: {
    design: 'report',
    ink: '0B2051',
    paper: 'F8FAFF',
    body: '1F3356',
    muted: '475F80',
    accent: '1847C9',
    strong: '123DB7',
    tint: 'E2EBFF',
    rule: 'C9D6EC',
    highlight: '90CCFF',
    secondary: 'CCF56B',
    alternate: 'E3F4F4',
    inverse: 'D5E5FF'
  },
  guide: {
    design: 'guide',
    ink: '382219',
    paper: 'FFF9EC',
    body: '422F21',
    muted: '705445',
    accent: 'AC3B1C',
    strong: '8F331C',
    tint: 'FFE5C9',
    rule: 'E7CEB1',
    highlight: 'FFD272',
    secondary: 'FFAA72',
    alternate: 'F5EFD4',
    inverse: 'FFE9C2'
  },
  minimal: {
    design: 'minimal',
    ink: '191A1C',
    paper: 'FFFFFF',
    body: '2C3036',
    muted: '565C64',
    accent: 'AB2F1B',
    strong: '28292C',
    tint: 'FFEEE7',
    rule: 'D7DADD',
    highlight: 'FFA68B',
    secondary: 'FFCC90',
    alternate: 'F1F2F3',
    inverse: 'E1E1E2'
  }
};

export function paletteFor(key: PresentationDesign): Palette {
  // Older conversations may not carry a design key.
  return Object.hasOwn(palettes, key) ? palettes[key] : palettes.night;
}

export const designNames: Record<PresentationDesign, string> = {
  minimal: '白底极简',
  night: '深色科技',
  guide: '暖色',
  report: '商务蓝'
};

function preservesContent(clause: string) {
  const text = clause.replace(/^(?:并|请|同时)/u, '');
  if (/^(?:保留原稿|保留原文件|保存副本|另存(?:为)?副本|原稿不变|只改(?:样式|风格|配色|版式))$/u.test(text))
    return true;
  if (!/^(?:保留|保持|不要改|不改)/u.test(text) && !/(?:不变|不改|不动)$/u.test(text)) return false;
  const items = text
    .replace(/^(?:保留|保持|不要改动?|不改动?)?(?:所有|全部|原有|原来的)?/u, '')
    .replace(/(?:都|全部)?(?:保持)?(?:不变|不改|不动)$/u, '');
  return items
    .split(/[、和及与]/u)
    .every((item) =>
      /^(?:内容|文字|文案|正文|标题|图表|数据|备注|演讲者备注|页数|其他|其它|其余)$/u.test(item)
    );
}

const changes: [PresentationDesign, RegExp][] = [
  ['report', /^(?:商务蓝白?|蓝白(?:商务)?|蓝色商务|business blue|corporate blue|blue business)$/iu],
  ['minimal', /^(?:白底极简|极简白底|极简|白底|简约|minimal(?:ist)?)$/iu],
  ['guide', /^(?:暖色[系调]?|暖橙|warm)$/iu],
  ['night', /^(?:深色科技|暗色科技|深色|科技|暗色|dark|tech)$/iu]
];

/** Match only a complete restyling instruction. A topic, a quoted title,
 * an individual page or a second operation must not trigger a deck rewrite. */
export function designChange(prompt: string): PresentationDesign | undefined {
  if (prompt.length > 320) return;
  const text = prompt
    .normalize('NFKC')
    .trim()
    .replace(/[。!.,]+$/u, '')
    .trim();
  const english =
    /^(?:please )?(?:switch|change|restyle|convert) (?:the |this |my )?(?:whole |entire )?(?:deck|pptx?|presentation|slides) (?:to|in|with) (?:a |the )?([a-z ]+?)(?: theme| look| style| palette)?(?:,? (?:keep|keeping) (?:the |all )?(?:content|text|slides)(?: and notes)? (?:intact|unchanged))?$/iu.exec(
      text
    );
  if (english) return changes.find(([, cue]) => cue.test(english[1]))?.[0];

  const clauses = text
    .replace(/\s+/gu, '')
    .split(/[,;。]/u)
    .filter((clause) => !preservesContent(clause));
  if (clauses.length !== 1) return;
  const command = clauses[0]
    .replace(/^(?:请你?|麻烦)?(?:帮我|给我)?(?:再|直接)?(?:把|将)?/u, '')
    .replace(
      /^(?:刚才|刚刚|刚生成|上一个|上一份|最新)?的?(?:这份|这个|整个|整套|整份|全部|所有)?(?:pptx?|幻灯片|演示文稿|稿子)的?/iu,
      ''
    )
    .replace(
      /^(?:整份|全部|整体|统一|全篇|全稿|所有页面|每一页)?(?:的)?(?:风格|主题|配色|样式|设计)?(?:统一|整体)?/u,
      ''
    );
  const match =
    /^(?:改成|改为|换成|换为|换个|换一个|切换到|切换成|调整为|替换为|换用|采用|改用|设为|变成|套用)(?:一个)?(.+?)(?:吧)?$/u.exec(
      command
    );
  if (!match) return;
  const style = match[1].replace(/的?(?:风格?|主题|配色|样式|色调)$/u, '');
  return changes.find(([, cue]) => cue.test(match[1]) || cue.test(style))?.[0];
}

const styles: [PresentationDesign, RegExp][] = [
  [
    'minimal',
    /极简(?:主义)?(?:风格?)?|简约(?:风格?|白底|配色)?|白底|纯白背景|\bminimal(?:ist)?\s+(?:theme|style|design)|white background/iu
  ],
  [
    'report',
    /商务蓝|蓝白(?:风|配色|色调)|蓝色商务|商务(?:风格?|配色)|\b(?:corporate blue|blue business|business style)\b/iu
  ],
  ['guide', /暖色(?:调|系|风格?)?|暖橙|温暖(?:的)?(?:配色|风格)|\bwarm (?:palette|theme|tones)\b/iu],
  [
    'night',
    /深色(?:风格?|背景|底|系)?|暗色(?:调|风格?|系)?|科技风|深蓝底|\b(?:dark theme|dark background|tech style)\b/iu
  ]
];

/** Resolve the brief before the writer runs. Table values, attached text and
 * model responses are not style instructions. */
export function designForBrief(command: string, data = false): PresentationDesign {
  const brief = command
    .slice(0, 1800)
    .normalize('NFKC')
    .split(/\r?\n\s*\||\r?\n[^\n]*\t/u)[0];
  const directions = brief.replace(/[「“《"]([^」”》"\n]{0,160})[」”》"]/gu, ' ');
  const avoided = new Set<PresentationDesign>();
  let chosen: PresentationDesign | undefined;
  for (const clause of directions.split(/[,。;!！\n]/u)) {
    for (const [style, cue] of styles) {
      const match = cue.exec(clause);
      if (!match) continue;
      if (
        /不要|别用|不用|避免|拒绝|去掉|不使用|\b(?:no|avoid|without)\b/iu.test(clause.slice(0, match.index))
      ) {
        avoided.add(style);
      } else {
        chosen = style;
        avoided.delete(style);
      }
    }
  }
  if (chosen && !avoided.has(chosen)) return chosen;
  const inferred =
    data ||
    /财务|经营|董事会|管理层|投融资|营收|业绩|复盘|月报|年报|季报|财报|预算|\b(?:revenue|budget|quarterly report|earnings)\b/iu.test(
      brief
    )
      ? 'report'
      : /培训|教学|课程|课堂|志愿|科普|社区|亲子|小学生|手册|入门|实训|训练营|工作坊|\b(?:training|workshop|classroom|onboarding|volunteers?)\b/iu.test(
            brief
          )
        ? 'guide'
        : dialogueTopic.test(brief) ||
            /文学|策展|故事|设计作品|作品集|艺术|读书|面试|演讲稿|\b(?:portfolio|gallery|interview|literature)\b/iu.test(
              brief
            )
          ? 'minimal'
          : coordinationTopic.test(brief)
            ? 'report'
            : 'night';
  if (!avoided.has(inferred)) return inferred;
  return (['minimal', 'night', 'report', 'guide'] as const).find((key) => !avoided.has(key)) ?? 'night';
}
