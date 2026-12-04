export function toolArgumentProblem(parameters: Record<string, unknown>, args: Record<string, unknown>): string | undefined {
  const fields = parameters.properties as Record<string, { type?: string; enum?: unknown[] }> | undefined;
  if (!fields) return;
  const labels: Record<string, string> = { string: '字符串', array: '数组', object: '对象', number: '数字', integer: '整数', boolean: '布尔值' };
  const required = Array.isArray(parameters.required) ? parameters.required : [];
  const missing = required.filter((field) => typeof field === 'string' && (!Object.hasOwn(args, field) || args[field] == null));
  if (missing.length) return '缺少必填参数 ' + missing.join('、');
  for (const [name, value] of Object.entries(args)) {
    const rule = fields[name];
    if (!rule?.type) continue;
    const type = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
    const expected = rule.type === 'integer' && type === 'number' ? Number.isInteger(value) : type === rule.type;
    if (!expected) return `参数 ${name} 必须是${labels[rule.type] ?? rule.type}`;
    if (name !== 'action' && Array.isArray(rule.enum) && !rule.enum.includes(value)) {
      return `参数 ${name} 需使用定义中的值`;
    }
  }
}
