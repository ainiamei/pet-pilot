import { tokenizeOutputLiterals } from './outputContentIntent';

// Keep literal boundaries. A quote can supply a value (\x01), but only file-shaped
// quotes (\x02) can occupy the destination position. A stand-alone quote is never
// an instruction, even if it follows another valid request.
function instructions(prompt: string) {
  const { masked, quotes } = tokenizeOutputLiterals(prompt);
  return masked.replace(/\0(\d+)\0/g, (_, index: string) => {
    const raw = quotes[Number(index)];
    if (raw.startsWith('\x60\x60\x60')) {
      return raw.length > 6 && raw.endsWith('\x60\x60\x60') ? '\x01' : '\x03';
    }
    if (raw.length <= 2) return '\x03';
    return /(?:\.[a-z][\w+-]{0,15}|(?:^|[/\\])(?:README|Dockerfile|Makefile|LICENSE))$/iu.test(
      raw.slice(1, -1)
    )
      ? '\x02'
      : '\x01';
  });
}

const file =
  /^(?:\x02|(?:[a-z]:)?[\p{L}\p{N}_.~@+/\\-]*?\.[a-z][\w+-]{0,15}(?![\w/\\-]|\.\w)|(?:README|Dockerfile|Makefile|LICENSE)\b)/iu;
// Without word boundaries, “在我确认后向b.txt写入…” can look like a write
// to a file named “我确认后向b.txt”. Require quoting for ambiguous names.
const ambiguousName =
  /(?:同意|批准|确认|授权|许可|通过|审批|允许|回复|签字)(?:以|之)?[前后时才再]|(?:不允许|不要|不得|不能|禁止|别|勿|暂停|暂缓|取消|跳过)(?:再|实际|真的|继续|自动)?(?:向|往|在|把|创建|生成|操作|写入|新建|修改|更新)/u;

function afterFiles(text: string): string | undefined {
  let rest = text.trimStart();
  for (;;) {
    const name = file.exec(rest);
    if (!name || ambiguousName.test(name[0])) return;
    rest = rest.slice(name[0].length).trimStart();
    const join = /^(?:、|以及|与|及|和|and\b)\s*/iu.exec(rest);
    if (!join || !file.test(rest.slice(join[0].length))) return rest;
    rest = rest.slice(join[0].length);
  }
}

const create =
  /^(?:(?:创建|新建|生成|新增|输出|写入|更新|修改)(?:并(?:核验|验证|检查))?(?:(?:[\d一二三四五六七八九十两]+[个份])?文件[:：]?)?|(?:create|make|generate|write|save|update)\s+(?:and (?:verify|check) )?(?:the )?(?:files? )?)/iu;
const writeTo =
  /^(?:(?:将|把)\s*[\x01\x02]\s*(?:写入|保存到|保存为)|(?:write|save)(?: exactly)?\s+[\x01\x02]\s+(?:to|into)\s+(?:the )?(?:file )?)/iu;
const writeIn = /^(?:文件)?(?:中|里|内)?\s*写入\s*[：:]?\s*[\x01\x02]$/u;
const change =
  /^(?:文件)?(?:中|里|内)?的?(?:正文|内容|文本)\s*(?:改|换|修改|更改|调整|改写|设置|更新|修正|更正|替换|重写)(?:为|成)\s*[:：=]?\s*[\x01\x02]$/u;

const content =
  /^(?:(?:正文|内容|文本)(?:分别)?(?:必须|应当|应|只能|要求|仅)?(?:是|为|等于|如下)?|(?:都|均|分别)?(?:正文|内容|文本)?(?:都|均|分别)?(?:必须|应当|应|仅|只|需要)?(?:包含|含有|写入|写上)|(?:containing|including|with|must (?:contain|include)|contents?(?: must be| is| are)?)(?: exactly)?)\s*[:：=]?\s*[\x01\x02](?:\s*(?:和|及|与|、|and\b)\s*[\x01\x02])*$/iu;
const exclusion =
  /^(?:不(?:要|得|能|应|允许)|禁止)(?:包含|含有|出现)\s*[\x01\x02](?:\s*(?:和|及|与|、)\s*[\x01\x02])*$/u;
const formatting =
  /^(?:(?:不要|不得|不能|禁止)(?:再)?(?:新增|添加|增添|加入|附加)(?:任何)?(?:其它|其他|额外(?:的)?|多余(?:的)?)(?:字符|内容|文字)|(?:文件(?:里|中|内))?只(?:有这一行|允许固定文字)|no (?:other|extra) (?:characters|text))$/iu;

/**
 * Allow a retry only when every clause requests a write or constrains its body.
 * A valid first instruction cannot authorize an ambiguous follow-up. Callers
 * must independently verify each path, content rule and write permission.
 */
export function permitsOutputRepair(prompt: string): boolean {
  if (/[\x00-\x03]/u.test(prompt)) return false;
  const clauses = instructions(prompt)
    .replace(/([:：])\s*\n\s*(?=[\x01\x02])/gu, '$1')
    .replace(
      /([\x01\x02])[ \t]*(?=(?:然后|并且?|再)(?:创建|生成|新建|在|把)|and\s+(?!\x01|\x02(?!\s+(?:containing|including|with)\b)))/giu,
      '$1,'
    )
    .split(/[。！;；!,，\n]+|\.(?=\s|$)|、(?=不|禁止|只)/u);
  let requested = false;
  let explicit = false;
  for (const part of clauses) {
    if (!part.trim()) continue;
    const clause = part
      .trim()
      .replace(/^(?:(?:请|帮我|麻烦|直接|再|另外|另|然后|并且?|还要)\s*|(?:please|also|and|then)\s+)*/iu, '');
    if (requested && (exclusion.test(clause) || formatting.test(clause))) continue;
    if (requested && (content.test(clause) || change.test(clause))) {
      explicit = true;
      continue;
    }

    const valueFirst = writeTo.exec(clause);
    if (valueFirst) {
      if (afterFiles(clause.slice(valueFirst[0].length)) !== '') return false;
    } else if (/^[在向往]/u.test(clause)) {
      if (!writeIn.test(afterFiles(clause.slice(1)) ?? '')) return false;
    } else if (requested && /^[把将]/u.test(clause)) {
      if (!change.test(afterFiles(clause.slice(1)) ?? '')) return false;
    } else {
      const action = create.exec(clause);
      const coordinated = requested && /^and\s+/iu.test(part.trim());
      if (!action && !coordinated) return false;
      const rest = afterFiles(clause.slice(action?.[0].length ?? 0));
      if (rest === undefined || (rest && !content.test(rest))) return false;
      if (rest) explicit = true;
      requested = true;
      continue;
    }
    requested = true;
    explicit = true;
  }
  return requested && explicit;
}
