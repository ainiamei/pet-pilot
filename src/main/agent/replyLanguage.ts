export const DEFAULT_REPLY_LANGUAGE = '面向用户的自然语言答复默认用简体中文，即使用户用英文或其他语言提问。只有用户或自定义设置明确指定答复语言时，才使用该语言。保留原文、代码、命令、字段值和用户指定的输出格式。';

const userChoosesLanguage = /(?:用|使用|以)[ \t]*[\p{L}]{1,18}[ \t]*(?:回答|回复|作答|输出|解释|说明|描述)|(?:回答|回复|作答|输出)语言|\b(?:reply|respond|answer|write|explain|output|describe)\s+in\s+(?!brief|detail|short|one\b|a\b)[\p{L}][\p{L}\p{M}-]*|\b(?:in|using)\s+(?:english|chinese|mandarin|spanish|french|german|italian|portuguese|japanese|korean|arabic|russian|hindi)\b/iu;
const preserveWording = /原样|原文|逐字|翻译|仅(?:回复|返回|输出)|只(?:回复|返回|输出)|\b(?:verbatim|translate|quote)\b|\bonly\s+(?:reply|return|output|the\s+\w+)\b/iu;

export function replyLanguageCue(request: string, customInstructions = ''): string {
  return userChoosesLanguage.test(request + '\n' + customInstructions) || preserveWording.test(request)
    ? '' : '请直接用简体中文回答，保留代码、数字和原文引用。';
}

export function needsChineseReply(reply: string, cue: string): boolean {
  if (!cue) return false;
  const prose = reply.replace(/```[\s\S]*?```|`[^`]*`|https?:\/\/\S+|[^\s]+[-_][^\s]+/g, ' ');
  return !/\p{Script=Han}/u.test(prose) &&
    ((prose.match(/[\p{L}\p{M}]{2,}/gu)?.length ?? 0) >= 2 || /^\s*(?:hello|hi|hey)[!.,?\s]*$/i.test(prose));
}
