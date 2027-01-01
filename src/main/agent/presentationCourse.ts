import type { Slide } from './presentationDraft';

export const presentation =
  /(?:pptx?|power\s*point|演示文稿|幻灯片|演示稿|slide\s*deck|presentation|slides\b)/iu;

const courseNoun = /(?<![a-z0-9])(?:word|excel|keynote|google\s*slides)(?![a-z0-9])|文件夹|邮件/iu;
const courseNames = new RegExp(
  '(?:' + courseNoun.source + ')(?:\\s*(?:和|与|及|、|and)\\s*(?:' + courseNoun.source + '))*(?:\\s*教程)?',
  'giu'
);

/** Classify an instructional subject separately from input files, output
 * formats and actions. Only the routing check sees this substitution. */
export function courseCommand(text: string) {
  if (!courseNoun.test(text)) return text;
  return text.replace(courseNames, (names: string, index: number) => {
    const before = text.slice(0, index).trimEnd();
    const after = text.slice(index + names.length).trimStart();
    const lead = before.split(/[，,。;；\n]/u).at(-1) ?? '';
    const tail = after.split(/[，,。;；\n]/u)[0];
    const precedingDeck = presentation.test(before);
    const description = tail.split(presentation)[0];
    // In "Excel 表格入门 PPT" the first noun describes the course. Keep
    // trailing deliverables such as "Excel 培训表格" visible to the guard.
    const otherOutputs = description.replace(/^(?:表格|文档)\s*(?=入门|基础|技巧|排版|培训)/u, '');
    // Never reinterpret a reference, conversion or a second deliverable.
    if (
      (!precedingDeck && !presentation.test(tail)) ||
      /文档|报告|表格|资料|讲义|清单|手册|[和与及、]\s*(?:一|另|再)|另外|继续|再做|并做|同时/u.test(
        otherOutputs
      ) ||
      /根据|基于|参考|按照|提取|读取|提炼|整理成|导出|另存|把|将|从|使用|用\s*$|另外|再做|并做|\b(?:from|using|convert|export|also)\b/iu.test(
        lead
      ) ||
      /^(?:中|里|内|文件|格式)|做成|转成|内容做|(?:和|与|及|、|\band\b)\s*(?:一份)?\s*(?:PPT|幻灯片|演示文稿|presentation)/iu.test(
        tail
      )
    )
      return names;
    const introduced =
      /(?:介绍|讲解|讲清|说明|关于|主题(?:为|是|叫|[:：])|标题(?:为|是|叫|[:：])|\b(?:about|on))\s*[「《“"]?(?:电脑|电子)?$/iu.test(
        lead
      );
    const course =
      /教程$/u.test(names) ||
      /^[\p{L} ]{0,12}(?:入门|基础|技巧|培训|实操|教学|指南|课程|排版|数据分析|\bbasics\b|\btraining\b)/iu.test(
        description
      );
    if (!introduced && (!course || precedingDeck)) return names;
    return '课程主题';
  });
}

interface Reading {
  topic: RegExp;
  detail: RegExp;
  guidance: string;
  example?: string;
  article: string;
}

const products = ['Word', 'Excel'] as const;
const spacing = '段前和段后控制段落外的留白。行距控制同一段内相邻两行之间的距离。这两项可以分别设置。';
const preview = '在打印预览中逐页查看分页和版面。发现正文排版问题，返回文档修改后再预览。';

// Short offline reference notes. URLs stay outside the model request. Link
// only the relevant article as further reading, not as proof of an entire page.
const resources = {
  Word: [
    {
      topic: /标题|章节|大纲|层级/u,
      detail: /样式/u,
      guidance: '章节层级用标题样式表达。选中章名应用“标题 1”，节名用“标题 2”。',
      article: 'add-a-heading-in-a-word-document'
    },
    {
      topic: /段落|间距|行距|缩进/u,
      detail: /段前|段后|段落设置|行距|缩进/u,
      guidance: spacing,
      article: 'adjust-indents-and-spacing-in-word'
    },
    {
      topic: /打印|预览/u,
      detail: /预览/u,
      guidance: preview,
      article: 'print-a-document-in-word'
    }
  ],
  Excel: [
    {
      topic: /输入|录入|填写|数据类型/u,
      detail: /单元格|文本|数字|日期/u,
      guidance: '工作表单元格可录入文本、数值、日期或时间，核对输入值与显示格式。',
      article: 'enter-data-manually-in-worksheet-cells'
    },
    {
      topic: /公式|计算|求和/u,
      detail: /等号|=[A-Z0-9]|公式|单元格引用/iu,
      guidance: '公式以等号开头。可以用单元格地址引用数值。',
      example: '例如在 C2 中输入 =A2+B2 计算两项之和。',
      article: 'create-a-simple-formula-in-excel'
    },
    {
      topic: /结果检查|引用|核对|复核/u,
      detail: /引用|单元格|区域/u,
      guidance: '检查计算时，逐一核对公式引用的单元格和区域是否与原表对应。',
      article: 'create-or-change-a-cell-reference'
    }
  ]
} satisfies Record<(typeof products)[number], Reading[]>;

function productIn(text: string) {
  const names = products.filter((name) =>
    new RegExp('(?<![a-z0-9])' + name + '(?![a-z0-9])', 'iu').test(text)
  );
  return names.length === 1 ? names[0] : undefined;
}

/** Bind one literal example to a named agenda item. This is slide text,
 * never an expression to evaluate or a change to a workbook. */
export function courseFormula(prompt: string, sections: readonly string[]) {
  if (
    !sections.length ||
    productIn(prompt) !== 'Excel' ||
    prompt.match(/原样|逐字/gu)?.length !== 1 ||
    prompt.match(/=/gu)?.length !== 1
  )
    return;
  const request =
    /(?:^|[。，,；;\n])\s*(?:请)?在\s*([\p{L}\p{N} ]{2,22}?)\s*页(?:上|中)?\s*(?:原样|逐字)(?:写出|展示|保留|列出|写入)(?:公式)?\s*[:：]?\s*(=[A-Z0-9$+*():.-]{2,70})\s*(?=[。；;，,\n]|$)/iu.exec(
      prompt
    );
  if (!request) return;
  const index = sections.indexOf(request[1].trim());
  const text = request[2];
  if (index < 0 || !/(?<![A-Z])[A-Z]{1,3}\$?[1-9]\d*/iu.test(text)) return;
  return { index, text };
}

/** Never transplant an explanation or a result from a different expression.
 * Reinstate only the supplied text when its original sentence was rejected. */
export function retainFormula(page: Slide, text: string) {
  const matches = (line: string) => {
    if (line.includes('＝')) return false;
    const start = line.indexOf('=');
    return (
      start < 0 ||
      (line.startsWith(text, start) &&
        line.lastIndexOf('=') === start &&
        !/^\s*[A-Za-z0-9_$+*/:().^&%-]/u.test(line.slice(start + text.length)))
    );
  };
  page.bullets = page.bullets.filter(matches);
  if (page.notes && !matches(page.notes)) delete page.notes;
  if (!page.bullets.some((line) => line.includes(text))) page.bullets.unshift('练习公式为 ' + text + '。');
  if (page.bullets.length === 1) page.bullets.push('逐一对照原表，核对公式引用的单元格地址。');
}

export function courseConflict(subject: string, heading: string, line: string) {
  if (productIn(subject) !== 'Word' || /markdown|标记语言|井号|#/iu.test(subject)) return;
  if (
    /(?:标题|层级|段落|章节|大纲)/u.test(heading + ' ' + line) &&
    /(?:^|[^a-z0-9])#|井号|markdown/iu.test(line) &&
    !/(?:不要|不能|避免|不可|无需|不是|不使用)/u.test(line)
  )
    return '请用 Word 的标题样式说明章和节的层次，给出文档里的具体例子。';
  // A heading establishes the topic, not a causal relationship. Require a
  // claim in the text itself and keep warnings and separate settings intact.
  for (const part of line.split(/[，,。；;？！\n]/u)) {
    if (/不会|不能|不要|无法|不可|不等于|并非|无需|避免|不影响|是否|能否/u.test(part)) continue;
    if (
      /(?:段[前后]|段落间距).{0,12}(?:调节|调整|设置|改变|影响|控制|等于|就是)(?:段内|正文|文字|整体)?行距/u.test(
        part
      ) ||
      (/段落间距|段前|段后/u.test(heading) &&
        /(?:调整|改变|增大|减小)间距后.{0,10}行距.{0,12}(?:改变|变化|增大|减小)/u.test(part))
    )
      return spacing;
    if (
      /(?:在|通过|进入|打开)(?:打印)?预览(?:界面|窗口|页面|模式)?(?:中|里|内|下)?(?:就能|可以|可|能)?(?:直接)?(?:调整|修改|编辑|改写|移动|删除)(?:文档中的?)?(?:段落|标题|正文|文字|文本|行距)/u.test(
        part
      )
    )
      return preview;
  }
}

export function courseGuide(prompt: string) {
  if (courseCommand(prompt) === prompt || /markdown|标记语言|井号|#/iu.test(prompt)) return;
  const product = productIn(prompt);
  if (!product) return;
  const readings = resources[product];
  const selected = readings.filter((item) => item.topic.test(prompt));
  const support = selected.length
    ? '\n以下是 ' +
      product +
      ' 的功能说明，可用于相关页面。只写与主题相关的内容。\n' +
      selected
        .map(
          (item: Reading) =>
            item.guidance +
            (item.example
              ? prompt.includes('=')
                ? '请沿用题目中的公式，核对引用的单元格和计算结果。'
                : item.example
              : '')
        )
        .join('\n')
    : '';
  return {
    product,
    context:
      '\n培训对象是 ' +
      product +
      '。封面保留产品名称，使用贯穿各页的虚构练习样本，按产品自身的用法讲解。' +
      support,
    issue(page: Slide) {
      for (const line of [...page.bullets, page.notes ?? '']) {
        const issue = courseConflict(prompt, page.title, line);
        if (issue) return issue;
      }
    },
    reading(page: Slide) {
      const article = selected.find(
        (item) => item.topic.test(page.title) && page.bullets.some((line) => item.detail.test(line))
      );
      if (article)
        return (
          '延伸阅读 · Microsoft ' +
          product +
          '\nhttps://support.microsoft.com/zh-cn/' +
          product.toLowerCase() +
          '/' +
          article.article
        );
    }
  };
}
