import path from 'node:path';
import type { ChatMessage, ExecutionMode } from '../../shared/types';

const imageName = /^(?:Intovo|PetPilot)-[a-f0-9-]{12}\.png$/i;
const actor = /^(?:(?:您好|你好)[，,。!！\s]+)?\s*(?:请|麻烦|能不能|可以)?\s*(?:你)?\s*(?:直接)?\s*(?:帮我|给我|为我|替我)?\s*/u;
const chained = /https?:\/\/|(?:并且?|然后|接着|再|并把)\s*(?:把.{0,12})?(?:发送|提交|删除|改写|修改|运行|执行|上传|发布|搜索|查询|下载|写入|保存到|导出到|插入|嵌入)|(?:保存|另存|输出|存放|写入)\s*(?:到|至)\s*[^，。]+|\b(?:and|then)\s+(?:send|email|post|submit|delete|edit|run|execute|upload|publish|download|search|save\s+to|insert)\b/iu;
const chineseDrawing = /^(?:画出|绘制|绘画|帮忙画|画(?!图(?:的|用|需要)|画(?:的|技巧)))(?:一个|一只|一幅|一张)?\s*/u;
const chineseGenerating = /^(?:生成|创作|制作|设计|做|出)(?=一(?:张|幅)|(?:个)?(?:图片|图像|插画|画面|海报|壁纸|封面|水彩|油画|素描)|.{1,22}(?:的(?:图片|图像|插画|海报)|风格插画))/u;
const englishDrawing = /^(?:please\s+|(?:can|could|would) you\s+)?(?:(?:draw|paint|illustrate|sketch)\b|(?:generate|create|make|design|render)\s+(?:(?:me\s+)?(?:an?|one|the)\s+)?(?:image|picture|illustration|poster|artwork|painting|wallpaper)\b)(?:\s+(?:for me|me))?\s*/iu;
const artworkTypeOnly = /^(?:(?:一(?:张|幅|个)|一副)\s*)?(?:图|图片|图像|画|插画|海报|封面|壁纸|image|picture|illustration|poster|artwork|painting|wallpaper)(?:[。！!？?\s]*)$/iu;
const artworkDescription = /^(?:(?:一张|一幅)\s*)?(?:图片|图像|插画|海报|封面|壁纸)(?:\s*[:：]\s*|\s+|内容(?:为|是)\s*)/u;
const structuredGraphic = /流程图|架构图|思维导图|时序图|ER图|统计图|折线图|柱状图|饼图|\b(?:flowchart|diagram|bar chart|line chart|mermaid|svg)\b/iu;
const multiple = /^(?:至少\s*)?(?:[2-9二两三四五六七八九十]+\s*(?:张|幅|个)|多张|几张|一组|一套|two\b|three\b|several\b|multiple\b)/iu;
const references = /^(?:把|将|这张|那张|刚才|上一张|同一|原图|附件|参考图|(?:the same|this|that|the previous)\b)/iu;

export interface DirectImageInput {
  prompt: string;
  mode?: ExecutionMode;
  attachments?: string[];
  skillId?: string;
  sourceContext?: string;
  remote?: boolean;
}

export function directImageDescription({ prompt, mode, attachments, skillId, sourceContext, remote }: DirectImageInput): string | undefined {
  const input = prompt.trim();
  const command = /^\/image(?:\s+([\s\S]+))?$/i.exec(input);
  if (command) return command[1]?.trim() ?? '';
  if (remote || skillId || sourceContext || attachments?.length || (mode && mode !== 'auto' && mode !== 'chat')) return;
  const text = input.replace(actor, '');
  if (chained.test(text) || structuredGraphic.test(text) || /不符合|画错了|没有画出|没画到/.test(text) || /^(?:为?什么|怎么|如何|能(?:否|不能)(?!画)|有没有|是否|不要|别|不必|只讲|只解释)/u.test(text)) return;
  const verb = chineseDrawing.exec(text) ?? chineseGenerating.exec(text) ?? englishDrawing.exec(text);
  if (!verb) return;
  const remaining = text.slice(verb[0].length).trim().replace(/^[:：]\s*/, '');
  if (multiple.test(remaining) || references.test(remaining) ||
      /^(?:的原理|的步骤|有什么限制|怎么收费|图的原理|an?\s+(?:guide|tutorial)\b|to\s+)/iu.test(remaining)) return;
  if (!remaining || artworkTypeOnly.test(remaining)) return '';
  return remaining.replace(artworkDescription, '').replace(/^(?:of|depicting|showing)\s+/i, '').trim();
}

export interface ImagePreviewIntent { open: boolean; fileName?: string; ordinal?: number }

export function imagePreviewIntent({ prompt, attachments, skillId, sourceContext, mode, remote }: DirectImageInput): ImagePreviewIntent | undefined {
  if (remote || attachments?.length || skillId || sourceContext || (mode && mode !== 'auto' && mode !== 'chat')) return;
  const text = prompt.trim().replace(actor, '').trim();
  if (!text || text.length > 180 || chained.test(text) || /(?:怎么|如何|不要|别打开|为什么|如何才能)|https?:\/\/|\b(?:how|why)\b/i.test(text)) return;
  const explicit = /^(?:(?:直接)?(?:打开|预览|显示|展示|再发|发|给我看|看看|看)|我(?:想|需要|要)(?:打开|预览|看)|(?:open|preview|show)(?:\s+me)?\b)/iu.test(text);
  const where = /^(?:(?:所以)?(?:刚才|上面|上一张|生成的|那张|这张|我的|第[一二三四五六七八九十\d]+\s*张)\s*)*(?:图片|图像|图|插画|画)\s*(?:呢|在哪(?:儿|里)?|在哪里|没看到)\s*[？?。！!\s]*$/u.test(text);
  if (!explicit && !where) return;
  if (!where && !/图片|图像|插画|(?:上|这|那)一?张|刚才(?:画的|生成的)|\b(?:image|picture|illustration)\b|(?:Intovo|PetPilot)-[a-f0-9-]{12}\.png/i.test(text)) return;
  if (/(?:打开|预览)[^，。!！?？]{0,24}(?:设置|网页|教程|软件|浏览器|文件夹|生成器|窗口)|\b(?:generator|editor|settings|website|tutorial|folder)\b/iu.test(text)) return;
  const fileName = /\b(?:Intovo|PetPilot)-[a-f0-9-]{12}\.png\b/i.exec(text)?.[0];
  const number = /第([1-9]\d*|[一二三四五六七八九十])张/u.exec(text)?.[1];
  const ordinal = number ? Number(number) || '〇一二三四五六七八九十'.indexOf(number) : undefined;
  return { open: /^(?:直接)?(?:打开|我(?:想|需要|要)打开)|^open\b/i.test(text), fileName, ordinal };
}

export function isGeneratedImageFile(file: unknown): file is string {
  return typeof file === 'string' && path.isAbsolute(file) && imageName.test(path.basename(file));
}

export function selectGeneratedImage(messages: ChatMessage[], intent: ImagePreviewIntent): string | undefined {
  const files = [...new Set(messages.flatMap((message) =>
    message.role === 'assistant' && message.runStatus !== 'running'
      ? (message.artifacts ?? []).filter(isGeneratedImageFile) : []))];
  if (intent.fileName) return files.find((file) => path.basename(file).toLowerCase() === intent.fileName?.toLowerCase());
  if (intent.ordinal) return files[intent.ordinal - 1];
  return files.at(-1);
}

export function imageRevisionIntent({ prompt, mode, attachments, skillId, sourceContext, remote }: DirectImageInput): boolean {
  if (remote || attachments?.length || skillId || sourceContext || (mode && mode !== 'auto' && mode !== 'chat')) return false;
  const text = prompt.trim().replace(actor, '');
  if (text.length > 400 || /^(?:为什么|怎么|如何|不要|别)|https?:\/\//i.test(text) || chained.test(text)) return false;
  return /^(?:重画|重新画|重新绘制|重新生成(?:一张|这张|刚才的)?(?:图|图片|图像|插画))/u.test(text) ||
    /(?:图(?:片|像)?|插画|画面|画的)[^。！？]{0,24}(?:不符合|画错|没画到|没有画出|缺少[^，。]+)|\b(?:redraw|regenerate the image)\b/i.test(text);
}

export function generatedImagePrompt(messages: ChatMessage[], file: string): string | undefined {
  const index = messages.findIndex((entry) => entry.role === 'assistant' && entry.artifacts?.includes(file));
  if (index < 1) return;
  if (messages[index].imagePrompt) return messages[index].imagePrompt;
  const request = messages.slice(0, index).reverse().find((entry) => entry.role === 'user');
  return request && (directImageDescription({ prompt: request.content }) || request.content);
}
