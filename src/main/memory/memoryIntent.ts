// Quoted labels, code and paths can themselves contain words like "always".
// Mask them for intent detection while keeping the offsets into the user's text.
const quoted =
  /\x60{3}[\s\S]*?(?:\x60{3}|$)|\x60[^\x60\n]*\x60|“[^”\n]*”|「[^」\n]*」|『[^』\n]*』|‘[^’\n]*’|"[^"\n]*"|\B'[^'\n]*'/gu;
const optOut =
  /(?:别|不必|不要|禁止|不用|无需|不许|不需要|请勿|不)(?:再|把.{0,20})?(?:记住|记下|记忆|记录|学习|(?:保存|存入|写入|加入|添加|更新)(?:到)?(?:长期)?记忆)|(?:don't|do not|never)\s+(?:remember|retain|memorize|store|save|record)\b/iu;
const oneTime =
  /本次|这次|此次|这一次|这一回|这回|这条|本轮|临时|暂时|仅限|一次性|只在本|仅在本|\b(?:this time|this once|temporarily|just for (?:this|today)|one[- ]off)\b/iu;
const explicit =
  /(?:记住|记下|请记得|以后|今后|往后|从现在起|将来都|每次都|我(?:的)?(?:偏好|习惯|喜欢|常用)|\b(?:from now on|remember|my preference|going forward|I (?:prefer|usually))\b)/iu;
const routine = /(?:默认(?!值)|一直|统一|长期|始终|平时|习惯|常用|每次|\b(?:always|by default)\b)/iu;
const editAction =
  /(?:替换|改[成为到]|修改|重命名|改写|补丁|代码|函数|文案|字段|按钮|配置项|变量|\.([cm]?[jt]sx?|json|md|txt|py|css|html)\b|\b(?:replace|rename|edit|rewrite|patch|change)\b)/iu;
const locationUpdate = /(?:目录|路径|文件夹)\s*(?:更?改[到成为]|换[成到为]|设为)\s*(?:□|~?\/|[a-z]:[\\/])/iu;
const briefPreference = /以后|今后|默认|偏好|习惯|喜欢|我叫|我姓|常用|[:：是]/u;

function mask(input: string) {
  return input.replace(quoted, (match) => '□'.repeat(match.length));
}

export function declinesMemory(input: string) {
  return optOut.test(mask(input));
}

/** Only the user's own durable statements belong in a separate memory request. */
export function durableStatements(input: string): string[] {
  const masked = mask(input).replace(
    /(^|[，,。！？；;!?\r\n])(\s*(?:请记住|记住|以后|今后|从现在起|from now on|going forward|remember)\s*)[，,]/giu,
    '$1$2 '
  );
  if (optOut.test(masked)) return [];
  const statements: string[] = [];
  for (const match of masked.matchAll(/[^，,。！？；;!?\r\n]+[?？]?/gu)) {
    const clause = match[0].trim();
    if (
      !clause ||
      oneTime.test(clause) ||
      /[?？]$|^(?:如何|请问|怎么|为什么|是否|能否查|你还记得|what |why |how |do you remember)/iu.test(clause)
    )
      continue;
    if (
      !explicit.test(clause) &&
      !locationUpdate.test(clause) &&
      (!routine.test(clause) || editAction.test(clause))
    )
      continue;
    const statement = input.slice(match.index, match.index + match[0].length).trim();
    // A short "remember <subject>" can precede the actual value in a later
    // message. Do not spend a background request on the subject alone.
    if (statement.length >= 8 || (statement.length >= 5 && briefPreference.test(clause))) {
      statements.push(statement);
    }
  }
  return statements;
}
