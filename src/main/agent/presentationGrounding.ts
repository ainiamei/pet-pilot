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

// Multi-step gestures and explicit shortcuts prescribe a control even when
// their effect is only implicit ("if blurry, long press again").
const specificGesture =
  /双击|右击|连按|长按|半按|短按|(?:双|三)指(?:轻触|滑动|缩放|捏合)|轻触|点按|向[上下左右]滑|(?:ctrl|cmd|command|alt|option|shift)[+-]\w/iu;
const interaction =
  /点击(?!率|量|数|次数|成本)|单击|轻点|按住|按下|滑动|[上下左右]滑(?=屏幕|页面|即可)|拖放|拖动|勾选|快捷键/u;
const assertedResult =
  /即可|就能|便能|便可|就可|就会|会(?!议|员)|将(?:会)?(?:自动|立即|直接)|(?:触发|弹出|调出|唤起|锁定|解锁|切换到|跳转到|进入)(?!按钮|图标|控件|选项|模式键)/u;
const control =
  /屏幕|画面|取景框|图标|按键|侧键|按钮|滑块|面板|菜单|选项|列表|窗口|标题栏|标签页|[\p{L}]{1,6}(?:框|控件|滑杆|调节环)/u;
const modeSwitch = /(?:切换|启用|开启|进入).{1,12}(?:模式|功能|选项)/u;
const automated = /自动(?!化|档|挡|模式)(?=.)|默认(?:会|开启|打开|启用|勾选|允许|保存|同步|上传|发送)/gu;
const actor =
  /系统|平台|应用|软件|后台|程序|工具|设备|手机|相机|浏览器|网页|客户端|服务器|到期|默认|将|会(?!议|员)|已|支持|开启|完成后|提交后|[后时]$/u;
const availability =
  /(?:如果|若|假如|如有|仅当)(?:该|当前|所用|本)?(?:系统|软件|平台|应用|工具|设备|手机|机型|相机|版本|浏览器|客户端|界面)?(?:支持|允许|具有|提供|具备|可配置)/u;
const feature = /自动(?!化)|对焦|防抖|功能|算法|(?:拍摄|相机|识别|省电)模式/u;
const guarantee = /保证(?!金)|确保|始终|永远|必然|一定会/u;

function qualified(before: string) {
  return (
    negative.test(before) ||
    /是否|能否|可能|(?:建议|考虑)(?:添加|新增|增加|开发)|按需设置|可设置|可配置|不会|并非|不一定|未必|视.{0,12}而定/u.test(
      before
    )
  );
}

/** Scope a qualification to one instruction. "If supported" can qualify the
 * next clause, but not an unrelated feature after a contrast or new sentence. */
function assertsBehavior(instruction: string) {
  let gesture = false;
  let conditional = false;
  let previousFeature = false;
  for (const part of instruction.split(',')) {
    if (!part) continue;
    const specific = specificGesture.exec(part);
    const input = specific ?? interaction.exec(part);
    if (input) gesture = true;
    const supported = availability.test(part);
    const applies = conditional || supported;
    conditional = supported;
    // Keep an adjacent feature and its promised result together. A check
    // ("确认是否始终清晰") does not promise a successful outcome.
    const promised = guarantee.exec(part);
    const before = part.slice(0, promised?.index);
    const hasFeature = previousFeature || feature.test(before);
    previousFeature = feature.test(part);
    if (applies) continue;
    if (hasFeature && promised && !qualified(before)) return true;
    if (
      input &&
      (specific || control.test(part.slice(input.index, input.index + 15))) &&
      !qualified(part.slice(0, input.index))
    )
      return true;
    const mode = modeSwitch.exec(part);
    if (mode && !qualified(part.slice(0, mode.index))) return true;
    if (gesture) {
      const start = input?.index ?? 0;
      const effect = assertedResult.exec(part.slice(start));
      if (effect && !qualified(part.slice(0, start + effect.index))) return true;
    }
    for (const event of part.matchAll(automated)) {
      const before = part.slice(0, event.index);
      if (qualified(before)) continue;
      const active =
        event[0].startsWith('默认') ||
        /^(?:扣款|扣费|续费|锁定|提交|发送|上传|同步|通知|归档|更新|求和|审批|推送|存档)/u.test(
          part.slice(event.index + 2)
        );
      if (gesture || active || actor.test(before)) return true;
    }
  }
  return false;
}

/** Keep trigger, actor and outcome in the same statement. A question or a
 * separate mention of the outcome cannot supply evidence of a binding. */
function* interactionClaims(text: string): Generator<Practice> {
  const compact = text
    .normalize('NFKC')
    .replace(/[ \t]/gu, '')
    .replace(/\[\d+\]/gu, '');
  for (const sentence of compact.split(/[。;!\n]|(?<=\?)|(?<!\d)\.(?!\d)/u)) {
    if (sentence.endsWith('?')) continue;
    if (sentence.split(/但(?:是)?|而是|改为/u).some(assertsBehavior)) {
      yield { action: '界面', object: sentence, optional: false };
    }
  }
}

function actionName(action: string) {
  if (/核对|核验|查验|验证|检查/u.test(action)) return '核验';
  if (/收集|采集|登记|填写|记录|写入|填入/u.test(action)) return '登记';
  if (/存档|保存|保留|留存/u.test(action)) return '留存';
  return action;
}

function* practices(text: string): Generator<Practice> {
  yield* interactionClaims(text);
  for (const sentence of text
    .normalize('NFKC')
    .replace(/[ \t]/gu, '')
    .split(/[。;!?\n]/u)) {
    const conditional = /(?:如果|若|假如|在.{0,10}条件下|视.{0,10}而定)/u.test(sentence);
    for (const part of sentence.split(/,|但(?:是)?|而是|改为/u)) {
      const optional = conditional || tentative.test(part);
      // A proposed remedy does not establish who can approve or issue it.
      // Preserve explicit approvals and distinguish listening from intervening
      // in a dispute or discussing an interruption in the negative.
      const payout =
        /(?:直接|自行|擅自|当场|立刻|马上|立即|无条件|无需审批|不经审批|保证|承诺)(?:给客户|给顾客|为客户|为顾客|执行|办理|安排|发放|提供|批准|承诺的|全额|部分|立即|的){0,4}(退款|赔偿|补偿|赔付|返款|打款|减免|免单)/u.exec(
          part
        );
      if (
        payout &&
        !negative.test(part.slice(0, payout.index)) &&
        !/不$|不应当|拒绝|不得擅自|不宜|不轻易|不能随意|不随意/u.test(part.slice(0, payout.index)) &&
        !/(?:按|在|依据|依照|符合).{0,8}(?:权限|授权|规定|政策|审批流程)|(?:获准|审批通过|获得批准|经批准|获得授权|经授权)后/u.test(
          sentence
        )
      ) {
        yield { action: '处置权限', object: payout[1], optional };
      }
      const interrupt =
        /打断(?:客户|顾客|对方|来访者|发言人|同事|他人|别人|谈话|对话|发言|讲话|陈述|叙述)/u.exec(part);
      if (
        interrupt &&
        !negative.test(part.slice(0, interrupt.index)) &&
        !/不能|不该|别|不宜|不随意|不急于|不轻易|不$|如何|是否|被/u.test(part.slice(0, interrupt.index)) &&
        !/危险|紧急|安全|冲突|争吵|争执|错误示范|反例/u.test(sentence)
      ) {
        yield { action: '打断', object: interrupt[0], optional };
      }
      const recording = /(录音|录像)/u.exec(part);
      if (
        recording &&
        !negative.test(part) &&
        /(?:进行|保存|保留|留存|回听|查看|复盘|调取|开启|全程|上传|收集).{0,10}(?:录音|录像)|(?:录音|录像)(?:存档|留存|备查)/u.test(
          part
        )
      ) {
        yield { action: '音视频', object: recording[1], optional };
      }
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
        if (claim.action === '处置权限')
          return '没有直接处置的权限依据。请区分提出方案、确认授权和实际执行。';
        if (claim.action === '打断') return '请写明怎样听取对方的完整陈述、复述要点并确认理解。';
        if (
          claim.action === '界面' &&
          /自动|默认/u.test(claim.object) &&
          !specificGesture.test(claim.object) &&
          !interaction.test(claim.object) &&
          !/相机|对焦|快门|拍摄|防抖/u.test(claim.object)
        )
          return '缺少实际界面或文档依据。保留本页标题，改用操作者的视角，分三行写明准备哪些示例材料、具体提出什么要求、如何对照原件人工复核。不要宣称软件会自行执行任何步骤。';
        if (claim.action === '界面')
          return '无法确认具体设备或版本。围绕本页主题写一组对照练习。依次写实际界面或实物中应观察的细节、成功和失败的区别、如何用样本复核。只讲肉眼可辨的结果，省略操作方式和特定功能。';
        if (claim.action === '缴费') return '未提供这项收费要求，请说明交接步骤。';
        if (claim.action === '音视频') return '未提供录音或录像依据，请直接核对沟通内容和处理结果。';
        if (claim.action === '身份要求') return '没有依据要求签字或实名，请说明如何核对流程状态。';
        return '新增了未明确要求的个人信息处理步骤，请改写为核对物品或流程状态的方法。';
      }
    }
  };
}
