import { exactImageDigits } from '../models/imageDigits';
import { lookupFileDigits, type OrderedLookup } from './orderedLookup';

/** Only the two captured bodies can supply values. The prompt, paths and history are never searched. */
export function checkOrderedAnswer(
  lookup: OrderedLookup,
  fileText: string | undefined,
  imageText: string | undefined,
  localOcr: boolean,
  answer: string
) {
  const unconfirmed = (content: string) => ({ check: 'ambiguous' as const, content });
  if (!fileText) return unconfirmed('未能读取完整文档。请引用包含所需字段的较短文件。');
  const field = lookupFileDigits(fileText, lookup.field);
  if (!field)
    return unconfirmed('文档中无法确认唯一的「' + lookup.field + '」数字。请核对字段名称或指定一条记录。');
  const image = exactImageDigits(lookup.digits, imageText ?? '');
  if (!image) {
    return unconfirmed('截图中无法确认唯一一组 ' + lookup.digits + ' 位数字。请裁剪到目标编号后重试。');
  }
  const expected = (lookup.imageFirst ? [image, field] : [field, image]).join(lookup.separator);
  if (answer.trim() === expected) return { check: 'matched' as const, content: expected };

  // A model's own transcription is not independent support for rewriting its reply.
  if (!localOcr) return unconfirmed('回答与图文识读结果不一致。请核对截图中的数字后重试。');
  return { check: 'repaired' as const, content: expected };
}
