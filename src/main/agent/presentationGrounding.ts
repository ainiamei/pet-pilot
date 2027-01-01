/**
 * Check high-impact operational claims independently of dates and figures.
 * A mention of a document is not permission to keep a copy. Keep the action,
 * object and strength of the instruction together, within one clause.
 */
interface Practice {
  action: string;
  object: string;
  optional: boolean;
}

const negative =
  /不得|禁止|严禁|切勿|请勿|无需|无须|不必|不用|不要|不应|不允许|不可以|不可|不能|避免|不再|不需要|不支持|(?:并|也)?不(?=收|核|验|登|需|做|留|采|记|自动|强制|要求|提供)|免收|免交|取消|尚未|无法/u;
const tentative =
  /自愿|可选|可按需|可以|可(?=自行|登记|填写|提供|收取|核对|核验|自动)|建议|考虑|拟定|计划(?:于|将|在|对|收|提|登|核|采|启)|预计|可能|是否|能否/u;
const personalField =
  /身份证明|身份证|身份信息|身份(?!证)|护照|证件|手机号(?:码)?|电话号码|联系电话|联系方式|家庭住址|居住地址|银行卡号|人脸(?:图像|信息|数据|照片)|指纹|姓名/gu;
const operation =
  /核对|核验|查验|验证|检查|出示|采集|收集|收取|填写|写入|填入|登记(?!员|本|表|系统)|记录|提供|提交|上传|扫描|复印|拍照|留存|存档|保存|保留/gu;

function actionName(action: string) {
  if (/核对|核验|查验|验证|检查/u.test(action)) return '核验';
  if (/收集|采集|登记|填写|记录|写入|填入/u.test(action)) return '登记';
  if (/存档|保存|保留|留存/u.test(action)) return '留存';
  return action;
}

function* practices(text: string): Generator<Practice> {
  for (const sentence of text
    .normalize('NFKC')
    .replace(/[ \t]/gu, '')
    .split(/[。;!?\n]/u)) {
    const conditional = /(?:如果|若|假如|在.{0,10}条件下|视.{0,10}而定)/u.test(sentence);
    // “若系统支持” is hypothetical. “若逾期，系统会自动扣款” asserts a real policy.
    const hypothetical =
      /(?:如果|若|假如)(?:该|当前|所用)?(?:系统|软件|平台|应用|工具|设备)(?:支持|允许|具有|提供|具备|可配置)/u.test(
        sentence
      );
    for (const part of sentence.split(/,|但(?:是)?|而是|改为/u)) {
      const optional = conditional || tentative.test(part);
      for (const target of part.matchAll(personalField)) {
        // Bound per-target work and avoid borrowing a verb from distant prose.
        const before = part.slice(Math.max(0, target.index - 32), target.index);
        if (negative.test(before)) continue;
        const after = part.slice(target.index + target[0].length);
        const verb = Array.from(before.matchAll(operation)).at(-1);
        const following =
          /^(?:号码?|复印件|信息|资料)?(?:应当|必须|需|须|要|并|及|供|用于)?(核验|登记|记录|留存|存档|扫描|上传|复印|保存|拍照)/u.exec(
            after
          );
        const object = target[0].replace('手机号码', '手机号') + (/^复印件/u.test(after) ? '复印件' : '');
        if (verb) yield { action: actionName(verb[0]), object, optional };
        if (following) yield { action: actionName(following[1]), object, optional };
        // In a 把/将 construction one verb can follow an entire list of fields.
        if (!following && /[把将]/u.test(before)) {
          const trailing =
            /^(?:[、及和与等][\p{L}\p{N}、]{1,24}?)?(记录|登记|填入|写入|保存|存档|留存|上传|复印|扫描)/u.exec(
              after
            );
          if (trailing && !negative.test(trailing[0]))
            yield { action: actionName(trailing[1]), object, optional };
        }
      }
      const scan = /扫码|扫描.{0,8}(?:条码|条形码|二维码)/u.exec(part);
      if (
        scan &&
        !negative.test(part.slice(0, scan.index)) &&
        !/(?:如果|若|如有).{0,12}(?:扫码|条码|扫描|二维码)/u.test(sentence)
      ) {
        yield { action: '设备', object: '扫码', optional };
      }
      const benefit = /免费(更换|换新|补发|维修|退换|补办)|全额(赔偿|退款|补偿)/u.exec(part);
      if (benefit && !negative.test(part.slice(0, benefit.index))) {
        yield { action: '承诺', object: benefit[0], optional };
      }
      const signature = /(签字|(?<!数字|电子|代码)签名)|实名(?:登记|认证|制)/u.exec(part);
      if (signature && !negative.test(part.slice(0, signature.index + signature[0].length))) {
        yield { action: '身份要求', object: signature[1] ? '签字' : '实名', optional };
      }
      const restriction =
        /(?:暂停|停止|取消|冻结|限制|撤销).{0,8}(?:权限|资格|服务|账户|账号)|(?:后|之后|通过|完成|确认|无逾期)(?:才|方|再)(?:允许|可|能).{1,10}/u.exec(
          part
        );
      if (restriction && !negative.test(part.slice(0, restriction.index))) {
        yield { action: '准入', object: restriction[0], optional };
      }
      for (const fee of part.matchAll(/押金|保证金|滞纳金|罚款|违约金|赔偿|维修费/gu)) {
        const before = part.slice(Math.max(0, fee.index - 24), fee.index);
        if (negative.test(before)) continue;
        if (
          /(?:缴纳|缴付|交纳|收取|支付|预付|扣除|扣收|扣取|交付|需交|须交|先交|承担|负责|应当|需要|需|须|照价|按原价).{0,8}$/u.test(
            before
          )
        ) {
          yield { action: '缴费', object: fee[0], optional };
        }
      }
      for (const event of part.matchAll(
        /自动(同步|扣款|扣费|续费|发送|提醒|通知|上传|存档|归档|保存|登记|记录|审批|提交|推送|更新)/gu
      )) {
        const before = part.slice(Math.max(0, event.index - 24), event.index);
        // A proposed feature or a conditional example does not assert availability.
        if (
          negative.test(before) ||
          hypothetical ||
          /建议|考虑|是否|能否|按需设置|可设置|可配置/u.test(before)
        )
          continue;
        if (
          /系统|平台|应用|软件|后台|程序|工具|设备|到期|默认|将|会|已|支持|开启|完成后|提交后/u.test(
            before
          ) ||
          /扣款|扣费|续费/u.test(event[1])
        ) {
          yield { action: '自动', object: event[1], optional };
        }
      }
    }
  }
}

/** Only affirmative evidence can support a rule. Never join unrelated sources. */
export function practiceReview(evidence: readonly string[]) {
  const allowed = new Set<string>();
  const optional = new Set<string>();
  const key = (entry: Practice) => entry.action + '/' + entry.object;
  for (const source of evidence) {
    for (const entry of practices(source)) {
      (entry.optional ? optional : allowed).add(key(entry));
    }
  }
  return (line: string) => {
    for (const claim of practices(line)) {
      if (!allowed.has(key(claim)) && !(claim.optional && optional.has(key(claim)))) {
        if (claim.action === '准入') return '未提供这项准入或停用规定，请说明应核对哪些状态。';
        if (claim.action === '设备')
          return '不能假定可扫码或扫描条码。请只写人工核对步骤，说明看什么、怎样发现差异和记录结果。';
        if (claim.action === '承诺') return '未经证实的服务承诺，请说明如何记录异常并确认处理方式。';
        if (claim.action === '自动') return '没有依据说明系统会自动处理，请改写为具体的人工核对方法。';
        if (claim.action === '缴费') return '未提供这项收费要求，请说明交接步骤。';
        if (claim.action === '身份要求') return '没有依据要求签字或实名，请说明如何核对流程状态。';
        return '新增了未明确要求的个人信息处理步骤，请改写为核对物品或流程状态的方法。';
      }
    }
  };
}
