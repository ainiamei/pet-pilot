import type { PresentationDesign } from '../../shared/presentation';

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
        : /文学|策展|故事|设计作品|作品集|艺术|读书|面试|演讲稿|\b(?:portfolio|gallery|interview|literature)\b/iu.test(
              brief
            )
          ? 'minimal'
          : 'night';
  if (!avoided.has(inferred)) return inferred;
  return (['minimal', 'night', 'report', 'guide'] as const).find((key) => !avoided.has(key)) ?? 'night';
}
