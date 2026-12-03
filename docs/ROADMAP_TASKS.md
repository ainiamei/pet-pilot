# PetPilot（灵爪超级个人助手）下一阶段研发任务规划与实施规格书

> [!IMPORTANT]
> **适用对象**：本文档专为交由 **GPT / Codex / 协作开发智能体** 直接落地编码而编写。每个任务均明确了**基线上下文、边界约束、精确改动文件、核心接口设计与可自动化验证的验收标准（DoD）**，可直接按单任务或按无冲突批次复制派单。

---

## 0. 全局工程基线与协作红线（所有任务必须遵守）

1. **代码基线与多端防冲突铁律**
   - 仓库远端：`https://github.com/ainiamei/pet-pilot.git`（分支：`main`，基线提交：`a411e8e` 及之后）。
   - **每次开始编码前**必须执行：`git pull --rebase origin main`。
   - **每次提交推送前**必须再次执行：`git pull --rebase origin main`，解决潜在冲突并跑通测试后再 `git push origin main`。
   - 严禁提交 `node_modules/`、`out/`、`release/`、`.local-app/`、临时测试产物或任何真实 API Key / Token。
2. **跨平台与原生编译约束**
   - 目标架构：**macOS Apple Silicon (`arm64`)** 与 **Windows (`x64`)** 双端兼容。
   - 修改 `drivers-native/mac/mac-driver.swift` 后，必须在 macOS 上执行 `npm run build:mac-driver` 验证编译通过，同时在 `src/main/drivers/osDriver.ts` 中保证非 `darwin` 平台有优雅降级或对应的 `resources/bin/win-driver.ps1` 实现。
   - Electron C++ 窗口坐标 API（如 `setPosition`、`setBounds`、`getDisplayNearestPoint`）严禁传入 `NaN`、浮点数或 `-0`（请复用 `toSafeInt()`）。
3. **安全护栏与密钥存储约束**
   - 所有新增的第三方凭证（如 Grounder API Key、IMAP 邮箱授权码、Webhook Secret）必须通过 `src/main/store/appStore.ts` 的 Electron `safeStorage`（Keychain / DPAPI，`__KEYCHAIN_ENC__:` 前缀）加密落盘，严禁明文写入 JSON。
   - 涉及外发邮件、删除文件、系统级敏感变更的新工具，必须接入 `src/main/agent/safetyGuard.ts` 与 `actionApproval.ts` 审批流。
4. **回归测试零退化门禁**
   - 任何任务合入前，必须确保以下既有测试套件 **100% 全绿通过**：
     - `npx tsc --noEmit && npm run build`
     - `npm run test:computer-use`
     - `npm run test:p2`
     - `npm run test:personal`

---

## 1. 任务优先级总览与多 GPT 并行派单拓扑

| 任务编号 | 优先级 | 模块域 | 任务名称 | 建议工期 | 可并行批次 |
| :--- | :---: | :--- | :--- | :---: | :--- |
| **Task 01** | **P0** | Computer Use 底座 | 零落盘极速截屏管线 + 独立 GUI Grounder 模型路由 + 二级微距放大定位 | 中 | 批次 A（核心视觉线） |
| **Task 02** | **P0** | Computer Use 动作 | 复合连续手势（悬停连点 / 轨迹拖拽 / 端侧滚屏寻标）+ 抗微动噪点与弹窗脱困 | 中~高 | 紧随 Task 01 后执行 |
| **Task 03** | **P0** | Computer Use 协同 | 登录/验证码/扫码「人机丝滑接管续跑（Takeover）」+ 后台非抢占操控优先模式 | 中 | 批次 B（编排器线） |
| **Task 04** | **P0** | 个人第二大脑 | 对话后静默自动记忆提炼 + 本地语义混合召回 + 冲突事实自动归并（Auto-Memory 2.0） | 中 | 批次 A（可与 01 并行） |
| **Task 05** | **P1** | 系统连接器 | 邮件连接器（Apple Mail / IMAP 摘要与安全草稿）+ 智能晨间简报动作卡 + Win 日程适配 | 中~高 | 批次 A（可与 01/04 并行） |
| **Task 06** | **P1** | 深度交付 | Deep Research 2.0：公网 + 本地私有知识库 + 已登录浏览器联合深研 & PPTX/HTML 看板直出 | 中 | 批次 B（独立研究模块） |
| **Task 07** | **P1** | 远程网关 | 移动端网关增强：语音消息直派任务 + 阶段实时截图回传 + `/cancel` `/list` 队列管控 | 小~中 | 批次 B（独立远程模块） |
| **Task 08** | **P2** | 技能自动化 | 参数化技能录制工坊（`{{变量}}` 槽位）+ 坐标漂移自动语义/视觉自愈回写 | 中 | 批次 C（录制回放线） |
| **Task 09** | **P2** | 空间共创 | Muse 风格无限灵感画布（Infinite Canvas）—— 划词、截图、知识切片与方案卡连线共创 | 中~高 | 批次 C（独立新 Tab） |
| **Task 10** | **P2** | 工程架构 | `WorkbenchApp.tsx` 模块化拆解瘦身 + 长会话虚拟滚动 + `verify:all` 一键门禁 | 中 | 建议在 UI 大改收尾时执行 |

```mermaid
flowchart LR
  subgraph BatchA["第 1 批（文件边界正交 · 可同时交给 3 个 GPT 并行开发）"]
    T1["Task 01 (P0): 极速截屏 + Grounder 解耦"]
    T4["Task 04 (P0): Auto-Memory 2.0 记忆引擎"]
    T5["Task 05 (P1): 邮件连接器 + 智能晨间简报"]
  end

  subgraph BatchB["第 2 批（核心动作深化与交付升级 · 可 3 路并行）"]
    T2["Task 02 (P0): 复合手势 + 滚屏寻标 + 抗噪脱困"]
    T6["Task 06 (P1): Deep Research 2.0 三源深研"]
    T7["Task 07 (P1): 移动端语音派单与截图回传"]
  end

  subgraph BatchC["第 3 批（人机协同、自愈技能与画布治理）"]
    T3["Task 03 (P0): 登录扫码人机接管续跑"]
    T8["Task 08 (P2): 参数化技能与自愈回放"]
    T9["Task 09 (P2): 无限灵感画布 Canvas"]
    T10["Task 10 (P2): Workbench 瘦身与全量门禁"]
  end

  T1 --> T2
  T2 --> T3
  T4 --> T6
  T3 --> T10
  T8 --> T10
  T9 --> T10
```

---

## 2. 分任务详细需求规格与验收标准（Task Specifications）

---

### Task 01 [P0]：零落盘极速截屏管线 + 独立 GUI Grounder 模型路由 + 二级微距放大定位

#### 1) 背景与痛点
- 当前 [osDriver.ts](../src/main/drivers/osDriver.ts) 的 `captureScreenClean` 每次截屏都向 `os.tmpdir()` 写入临时 `.jpg` 再由 Node 读取删除，单步视觉点击前后共触发 4~6 次磁盘 I/O。
- 当前 [modelRouter.ts](../src/main/agent/modelRouter.ts) 的 `locateTargetOnScreen` 强制复用主模型的 `baseUrl` 与 `apiKey`；当用户主模型为纯文本推理模型（如 DeepSeek）且希望挂载独立视觉定位端点（如本地 Ollama / vLLM 部署的 `UI-TARS-1.5-7B` 或云端 `Qwen2.5-VL`）时无法解耦。
- 面对无 AX 属性且无文字的小尺寸纯图标（如侧边栏汉堡图标、画布工具栏），全屏单次标尺定位存在像素级偏差。

#### 2) 具体实现目标
1. **原生内存流直出截屏（Zero-Disk Capture）**：
   - 在 [mac-driver.swift](../drivers-native/mac/mac-driver.swift) 的守护进程模式中新增 `capture-memory <displayId> <maxWidth> <withOcr>` 指令，直接通过 stdout JSON 返回 `jpegBase64`、`width`、`height` 与 `ocr` 数组（避免任何磁盘文件落盘），保留原有文件模式作为兼容兜底。
   - 在 `OSDriver` 中引入 `120ms` 极短生命周期的帧复用微缓存（同一毫秒级校验周期内避免重复截屏）。
2. **Planner / Grounder 双模型独立端点配置**：
   - 在 [types.ts](../src/shared/types.ts) 的 `AIModelConfig` 中新增可选字段：`grounderProvider?: 'inherit' | 'openai' | 'ollama'`、`grounderBaseUrl?: string`、`grounderApiKey?: string`、`grounderModel?: string`。
   - 在 [appStore.ts](../src/main/store/appStore.ts) 中对 `grounderApiKey` 实施与 `apiKey` 一致的 `safeStorage` 加密与解密。
   - 在 `ModelRouter.locateTargetOnScreen` 与 `verifyPostActionScreen` 中：若 `grounderProvider && grounderProvider !== 'inherit'`，优先路由至独立 Grounder 端点；并兼容 `UI-TARS` / `Qwen-VL` 原生 `[0, 1000]` 坐标输出格式与标准 JSON 输出格式。
   - 在工作台「设置」页面补充独立「视觉定位专职模型（GUI Grounder）」折叠配置区与连通性测试按钮。
3. **自动二级微距裁剪精修（Two-Stage Coarse-to-Fine Auto-Zoom）**：
   - 在 [visualControl.ts](../src/main/agent/tools/visualControl.ts) 的 `smart_click` 中：当未命中唯一 SoM 标签而走纯视觉坐标定位时，先根据粗定位 `(u, v)` 自动围绕该点裁剪原始高分图的 `380×280` 局部高清图做一次精细重定位（或当模型返回 `confidence < 0.82` / `needsZoom: true` 时自动触发二次放大），再映射回全局屏幕逻辑坐标点击。

#### 3) 验收标准（Acceptance Criteria）
- [x] macOS 下连续调用 10 次 `captureScreenClean(..., withOcr=false)`，`/tmp` 目录下不产生任何 `pilot_cap_*.jpg` 临时文件，平均单帧耗时较旧版降低 **≥ 40%**。在 Apple Silicon 实测连续读取平均从 73.0ms 降至 10.0ms，包含 120ms 的帧缓存命中。
- [x] 纯文本主模型配独立 Grounder 时，`smart_click` 的本地 HTTP 夹具收到全屏和 380×280 局部截图，返回无文字图标坐标后点击命中。macOS 与 Windows 的 `settings.json` 密钥密文和 `safeStorage` 解密读回均通过。
- [x] 新增自动化测试覆盖：① Grounder 独立端点路由与回退；② 二级微距坐标映射在负起点副屏（如 `x = -1440`）和 Retina 缩放屏下的像素换算零误差；③ `npm run test:computer-use` 全量通过。macOS 启用原生截屏为 89/89，Windows x64 为 88/88。

---

### Task 02 [P0]：复合连续手势原语 + 端侧自动滚屏寻标 + 抗微动噪点与突发弹窗脱困

#### 1) 背景与痛点
- [visualControl.ts](../src/main/agent/tools/visualControl.ts) 目前将 `batch_actions` 限制为最多包含一次点击；遇到“悬停主菜单展开动态二级菜单再点击子项”时，分两次工具调用会导致菜单在推理间隙失焦收起。
- `verifyPoints` 中硬编码 `regionDiff > 4` 即抛错阻断：当目标输入框内有闪烁光标、按钮有呼吸动效或页面局部有 GIF 时频繁误报中断。
- 在桌面长列表（如微信会话列表、Finder 长目录、飞书长文档）寻找屏幕外的条目时，缺少端侧自动边滚边找的高阶动作。

#### 2) 具体实现目标
1. **三大高阶连续动作原语**（扩展 `visual_screen_fallback` 与底层 `OSDriver`）：
   - `hover_and_click`：传入悬停起点 `(hoverMarkId | hoverX, hoverY)` 与悬停等待毫秒数（默认 `280ms`），悬停展开浮层后立即在端侧重抓局部截图与 AX/OCR，匹配 `subTarget` 文本或相对偏移并在同一原子调用内完成点击，全程鼠标不离开菜单热区。
   - `drag_path`：支持传入 2~8 个路径点 `points: Array<{x, y}>`、`durationMs` 与修饰键（`shift`/`cmd`/`alt`），在底层驱动按 `16ms` 步长做平滑贝塞尔/线性插值拖动（适配滑块验证、画布连线、多文件框选）。
   - `scroll_until_visible`：传入 `targetText`、`direction` (`down`/`up`)、`maxScrolls`（默认 `8`），在主进程内循环执行：`scroll -> 等待 180ms 稳定 -> 端侧快速 AX + Vision OCR 匹配`，一旦发现 `targetText` 立即停止滚动并返回最新 `observationId` 及目标的精确坐标/Mark 编号；若滚到底部画面完全不变（帧间 `diffPercent < 0.1%`）则提前终止汇报未找到。
2. **结构感知的抗微动噪点校验（Noise-Resilient Target Verification）**：
   - 优化 `verifyPoints`：当目标具备 AX 元素锚点（`inspectElementAtPoint` 命中同一 `role` + `label` 且中心偏移 `<= 6px`）时，即使局部 `regionDiff` 因光标闪烁/微动效达到 `4%~18%` 也放行点击；仅在控件角色/文本改变或大面积结构突变（`> 22%`）时拦截。
3. **非预期模态框检测提示（Modal Trap Hint）**：
   - 当动作后前台窗口突变为同应用的 `AXSheet` / `AXDialog` 或顶层遮罩且非预期目标时，在返回文本中明确附上 `[UI_MODAL_DETECTED]` 结构化提示及关闭按钮候选锚点，引导模型先关闭弹窗再重试主线步骤。

#### 3) 验收标准（Acceptance Criteria）
- [x] macOS 和 Windows 原生夹具各用一次 `hover_and_click` 点击新展开项一次。一次 `scroll_until_visible` 找到四屏外的列表项。Windows 实测视口高 236px、位移 944px，工具内部共分派 5 次滚动。
- [x] 1 Hz 闪烁夹具实际计算了大于 4% 的局部差异。控件和焦点保持时点击、粘贴成功，结构变化、控件替换或其他应用遮挡时动作停止。
- [x] macOS 含原生截屏的 Computer Use 回归通过 93/93，桌面基准通过 4/4。Windows Computer Use 回归通过 92/92，桌面基准通过 3/3。[Windows 验收记录](https://github.com/ainiamei/pet-pilot/actions/runs/47037199815)

---

### Task 03 [P0]：登录/验证码/扫码「人机丝滑接管续跑（Takeover）」+ 后台非抢占操控优先模式

#### 1) 背景与痛点
- 真实办公自动化中经常在半途遇到网站登录过期、图形验证码、短信 2FA 或桌面客户端扫码页；目前虽然有静态 `checkpoint`，但缺少**自动识别登录/验证阻塞 -> 多端弹出接管提示 -> 自动监测用户登录完成后无缝续跑**的闭环。
- 当执行纯受控浏览器（Tier-2）或免焦点 AX 动作（Tier-3 `press_ax`）时，不应强制置顶窗口打断用户当前正在前台编写的文档。

#### 2) 具体实现目标
1. **阻塞态智能识别器（Auth / CAPTCHA / QR Gate Detector）**：
   - 新建 `src/main/agent/takeoverDetector.ts`：结合受控浏览器 URL/DOM 特征（如密码框可见、包含 `captcha` / `turnstile` / `qrcode` / `2fa` / 登录重定向）与桌面窗口 OCR/AX 特征，提供高准确率阻塞识别（注意：**绝对禁止尝试用代码破解或绕过任何验证码**，唯一合法行为是暂停并交由人类用户亲自完成！）。
2. **交互式接管卡片与自动监听续跑（Co-Navigation Auto-Resume）**：
   - 当检测到需要人类接手（或模型调用新增工具 `request_human_takeover({ reason, resumeCondition })`）时：
     - 将会话状态置为 `awaiting_user`，在桌面宠物头顶气泡、工作台顶部横幅及已连接的移动端网关同步推送「🙋 请协助完成登录/验证」卡片（附一键「唤起目标窗口」与「我已完成，立即继续」按钮）。
     - 启动轻量非侵入式观察器（每 `1.5s` 检查目标浏览器 Tab URL 跳出登录页或指定元素消失，最长观察 5 分钟）：一旦检测到登录/验证已完成，自动唤醒 `orchestrator.resumeTask` 接力完成后续步骤！
3. **后台免打扰优先调度（Background-First Execution）**：
   - 在 `AppSettings.ai` 增加 `backgroundExecutionPreferred?: boolean`（默认 `true`）：受控浏览器未打开侧栏时默认在隐藏/后台窗口完成 DOM 提取与操作；`desktop_app_control` 的 `inspect` 与支持后台 `AXPress` 的控件不调用 `focusApp` 抢夺用户焦点，仅在必须键鼠注入时才请求前台窗口。

#### 3) 验收标准（Acceptance Criteria）
- [x] 构造本地测试网页：`Page A (需登录页) -> 人工点击模拟登录成功跳至 Page B (含目标报表数据)`；Agent 遇到 Page A 自动挂起为 `awaiting_user`，模拟用户完成跳转后无需手动重发消息，Agent 在 2 秒内自动续跑并提取出 Page B 数据完成交付。阶段 16 同时验证登录跳转和同一标签页内已观察阻碍文字消失后的续跑。
- [x] 验证码测试页出现后，任务挂起等待用户接管。在 macOS 与 Windows 回归用例中，同批次排队的验证点击发出 0 次。
- [x] macOS 与 Windows 原生桌面夹具验证了 `backgroundExecutionPreferred`。隐藏浏览器填表并逐项读回，再提取页面正文。原前台窗口一直有效，Electron 窗口焦点事件为 0。

---

### Task 04 [P0]：对话后静默自动记忆提炼 + 本地语义混合召回 + 冲突事实自动归并（Auto-Memory 2.0）

#### 1) 背景与痛点
- 当前 [appStore.ts](../src/main/store/appStore.ts) 将所有 `MemoryItem` 原样全量注入每次对话的 System Prompt，缺乏自动从日常对话中学习用户习惯的能力，且当事实发生变化（如“我们默认汇报格式从 Word 改成 PPTX”）时会新旧并存造成指令冲突。

#### 2) 具体实现目标
1. **新建记忆引擎 `src/main/memory/memoryEngine.ts`**：
   - 扩展 `MemoryItem` 数据结构（向后兼容旧 `settings.json`）：增加 `subjectKey?: string`（实体/主题归一键，如 `user.report_format`、`contact.zhangsan.email`）、`confidence?: number`、`sourceSessionId?: string`、`hitCount?: number`、`supersededBy?: string`、`embedding?: number[]`。
2. **轮后异步静默提炼与冲突消解（Post-Turn Extractor & Reconciler）**：
   - 在 [orchestrator.ts](../src/main/agent/orchestrator.ts) 任务正常完成后（后台异步、绝不拖慢主回复完成态），对包含用户个人偏好、常用路径、固定联系人、工作规范的对话执行轻量 JSON 提炼。
   - 与现有记忆库比对：返回 `ADD`（新增）、`UPDATE`（同一 `subjectKey` 或高相似度的事实更新，将旧条目标记 `supersededBy` 归档而非物理删除，支持用户在界面一键撤销恢复）、`NOOP`（已存在或纯一次性临时指令）。
   - 在 `AppSettings.ai` 增加开关 `autoMemoryEnabled?: boolean`（默认 `true`），且绝不将密码、API Key、银行卡号等敏感隐私提炼入库（内置正则脱敏拦截）。
3. **按需混合检索注入（Top-K Hybrid Recall）**：
   - 当活跃记忆 `<= 12` 条时可直接注入核心偏好；当 `> 12` 条时，基于当前用户 Prompt 执行 **高优核心偏好常驻 + BM25/向量混合检索 Top-8 相关记忆** 动态组装，控制记忆注入体积不超过 `1200 tokens`。
4. **个人中心 UI 升级**（[PersonalHubTab.tsx](../src/renderer/workbench/tabs/PersonalHubTab.tsx)）：
   - 展示「✨ 自动学习」标签、来源会话跳转、记忆搜索框，以及「变更历史 / 一键回退旧记忆」入口。

#### 3) 验收标准（Acceptance Criteria）
- [x] 通过两轮实际会话编排验证。先输入“以后我的周报统一输出到 `~/Documents/Weekly` 目录”，再输入“周报目录改到 `~/Desktop/Reports`”。重新打开存储后，活跃路径只有 `~/Desktop/Reports`，旧条目进入可回退历史。
- [x] 隐私测试覆盖模拟 API Key（含全角变体）、邮箱密码和身份证号。夹具中的敏感内容全部被拦截。
- [x] 写入 100 条模拟记忆后，实际编排的 System Prompt 至多注入 8 条活跃记忆，保留高优先级偏好。`npm run test:personal` 的对应测试通过。

---

### Task 05 [P1]：邮件连接器（Apple Mail / IMAP）+ 智能晨间简报动作卡 + Windows 日程对等适配

#### 1) 背景与痛点
- [personalAgenda.ts](../src/main/connectors/personalAgenda.ts) 已打通 macOS 日历、提醒与备忘录，但缺少邮件读取与草稿生成能力，晨间简报无法识别日程冲突，且 Windows 平台完全无可用日程连接器。

#### 2) 具体实现目标
1. **双通道安全邮件连接器 `src/main/connectors/mailConnector.ts`**：
   - **macOS 原生免配模式**：通过 JXA 访问系统 `Mail.app` 只读获取最近 N 封未读邮件（发件人、主题、时间、正文前 1500 字纯文本摘要），并支持在 `Mail.app` 创建本地未发送回复草稿窗口/草稿项。
   - **跨平台标准 IMAP 草稿模式（Mac & Win 通用）**：支持配置 IMAP Host/Port/User/AppPassword（密码强制走 Keychain `safeStorage`），拉取 `INBOX` 未读头信息与正文摘要，或向 `Drafts` 文件夹追加草稿。
   - **铁律**：连接器层面**只提供 `list_unread`、`read_thread`、`create_draft`，不提供静默直接发信接口**，杜绝 AI 误发外部邮件风险。
2. **晨间简报 2.0（冲突检测与一键动作卡）**：
   - 升级 `formatMorningBrief` 与前端展示：自动计算今日日历事件的**时间重叠冲突**（如 `10:00-11:00` 同时有两个会议）与“未来 2 小时内即将开始但尚无会议纪要备忘录”的会议，生成结构化可点击动作建议（如「📝 一键创建会前纪要备忘录」、「📧 总结昨晚重要未读邮件」）。
3. **Windows 日程与待办对等适配 `src/main/connectors/winAgenda.ts`**：
   - 在 Windows 平台下支持通过 PowerShell 读取本地 Outlook Calendar/Tasks（若已安装）或自动回退读写工作区/个人目录标准 `.ics` 日历与 PetPilot 本地 `todos`，消除 Windows 端直接报错不可用的割裂感。

#### 3) 验收标准（Acceptance Criteria）
- [x] IMAP 模拟授权码加密写入，读回与原值一致。邮件清洗夹具过滤脚本、隐藏样式和内嵌操作指令。
- [x] 两场测试会议的重叠区间 `10:30–11:00` 已标出，并生成创建会前纪要与总结隔夜邮件的动作项。
- [x] macOS arm64 与 Windows x64 的 `npm run test:personal` 通过邮件摘要、草稿创建与冲突检测夹具。

---

### Task 06 [P1]：Deep Research 2.0 —— 公网 + 本地知识库 + 已登录受控浏览器联合深研与多格式交付

#### 1) 背景与痛点
- [deepResearch.ts](../src/main/research/deepResearch.ts) 当前仅检索公网公开页面，无法结合用户在 [localKnowledgeBase.ts](../src/main/rag/localKnowledgeBase.ts) 挂载的本地私密文档（如公司内部制度、产品 PRD、本地财报）或受控浏览器中已登录的内网标签页，且交付物单一。

#### 2) 具体实现目标
1. **三源联合取证与统一证据核验**：
   - 升级 `runDeepResearch`：在拆解子问题后，并发检索 **① 公开互联网（`publicWeb.ts`）+ ② 本地 RAG 知识库（`knowledgeBase.search`）+ ③（可选）当前受控浏览器已打开的标签页正文**。
   - 统一证据编号体系（区分 `[Web #1]` 与 `[Local #2: 文件名]`），保留并扩展 `verifyEvidence` 原文子串与数字主张硬核验机制，确保公私混合报告依然 **零编造数字、零虚假引文**。
2. **两阶段可选研究提纲确认（Interactive Research Plan）**：
   - 支持快速直跑模式，也支持在工作台中先用 3~5 秒生成「研究维度与拟检索子问题清单」卡片供用户增删确认后再并发深挖。
3. **一键三件套交付（PDF 研报 + PPTX 汇报幻灯片 + 独立交互式 HTML 看板）**：
   - 复用并联动 [presentationExporter.ts](../src/main/export/presentationExporter.ts) 与 Artifact 生成器：深研完成后支持一键将核心结论、对比表格与量化图表同步导出为正式 `.pptx` 演示文稿及可离线打开的单文件交互式 `.html` 数据仪表盘。

#### 3) 验收标准（Acceptance Criteria）
- [x] 当本地知识库挂载了包含特定内部指标数据的 Markdown/Docx 文档、同时结合公网检索时，最终报告能同时准确引用本地文档与公网来源，且引文逐字核验 100% 通过。`npm run test:personal` 的三源用例实际挂载 Markdown 并读取带登录 Cookie 的指定标签。
- [x] 导出的 `.pptx` 文件页数、标题层级、数据图表通过 `inspectOfficeFile` 自动化结构校验无空白损坏页。`npm run test:personal` 核对三页标题和可编辑图表数据。

---

### Task 07 [P1]：移动端远程网关增强 —— 语音条直派任务 + 阶段截图回传 + 队列精细管控

#### 1) 背景与痛点
- [remoteGateway.ts](../src/main/remote/remoteGateway.ts) 与 `transports.ts` 已跑通飞书/企微/Telegram 文本任务与审批，但移动场景下用户最习惯发语音消息，且长任务运行期间手机端看不到实时桌面/浏览器进展画面。

#### 2) 具体实现目标
1. **远程语音消息自动转写派单**：
   - 在 `transports.ts` 与 `remoteGateway.ts` 中扩展音频附件接收（Telegram `voice`/`audio`、飞书 `audio` 消息），转码或封装后复用 [voiceEngine.ts](../src/main/voice/voiceEngine.ts) 转写为文本，先回显一条“🎙️ 已识别指令：xxx，开始执行…”再入队执行。
2. **远程管控斜杠指令集扩展**：
   - 扩展 `command` 处理器支持：
     - `/list`：查看当前运行中任务、排队队列与并行看板状态。
     - `/cancel` 或 `/stop`：安全中止当前远程触发的运行任务。
     - `/screen`：抓取当前受控浏览器或工作目标窗口的低体积脱敏压缩快照（JPEG `<= 250KB`）通过 `sendFile` / 图片消息回传手机。
     - `/parallel <目标>`：远程一键派发至 `ParallelTaskBoardManager` 在独立 Git Worktree 中执行代码修改并回传 Diff 统计摘要。
3. **出站敏感信息自动脱敏器（Outbound Secret Scrubber）**：
   - 所有通过 `RemoteTransport.sendText` 外发的日志与结果摘要自动遮蔽形如 `sk-...`、`Bearer ...`、`__KEYCHAIN_ENC__:` 的密钥串。

#### 3) 验收标准（Acceptance Criteria）
- [x] 远程通道夹具注入音频与 `/list`、`/stop`、`/screen`、`/parallel`。鉴权通过后，重复派单、命令和截图均按用例只执行一次。
- [x] 出站夹具文本中的模拟 API Key、Bearer Token 与钥匙串密文都被替换为 `***REDACTED***`。

---

### Task 08 [P2]：参数化技能工坊（`{{变量}}` 槽位）+ 坐标漂移自动语义/视觉自愈回写

#### 1) 背景与痛点
- [demoRecorder.ts](../src/main/drivers/demoRecorder.ts) 录制的 `AppSkillDefinition` 目前把操作时的具体输入值和屏幕像素写死在 `macroSteps` 中，换一个查询词或目标软件窗口稍微缩放后回放容易中断。

#### 2) 具体实现目标
1. **技能参数化提取与动态表单执行**：
   - 在 `AppSkillDefinition` 中新增 `parameters?: Array<{ key: string; label: string; defaultValue?: string; required?: boolean }>`；在 `DeterministicMacroStep` 中新增可选语义锚点字段 `semanticAnchor?: { role?: string; label?: string; textTemplate?: string }`。
   - `stopAndSynthesize` 提炼技能时，自动将录制过程中输入的特定文本抽象为 `{{paramName}}` 占位符；在 [SkillsRecorderTab.tsx](../src/renderer/workbench/tabs/SkillsRecorderTab.tsx) 点击回放带参技能时弹出轻量参数输入框（Agent 调用时也可直接传参复用）。
2. **坐标失灵自动自愈回放（Self-Healing Macro Replay）**：
   - 回放点击步骤时：若原相对坐标处 `inspectElementAtPoint` 的 `role`/`label` 与录制时的 `semanticAnchor` 不一致，自动在当前窗口调用 `inspectAppSemanticTree` 搜索匹配的 `role + label` 新坐标完成点击；若连续成功自愈，支持将新相对位置回写更新到技能卡中并提示用户“🩹 技能已自动适应新版界面布局”。

#### 3) 验收标准（Acceptance Criteria）
- [x] 录制一次“在搜索框输入 `苹果` 并点击搜索按钮”的示范技能，回放时传入参数 `香蕉` 且将目标窗口宽度改变 `180px`、按钮位置偏移 `90px`，回放器能通过 `semanticAnchor` 自动修正点击位置并填入 `香蕉` 成功执行。macOS 原生复跑使用 `PETPILOT_DESKTOP_MACRO_ONLY=1 npm run benchmark:desktop`。

---

### Task 09 [P2]：Muse 风格无限灵感画布（Infinite Canvas Tab）—— 多模态卡片自由连线共创

#### 1) 背景与痛点
- 在做方案构思、竞品对比、读书笔记整理时，单列垂直滚动的对话框难以把多份网页摘录、屏幕截图、知识库片段摆在一起建立空间关联。

#### 2) 具体实现目标
1. **新建持久化画布存储与懒加载视图**：
   - 新建 `src/main/store/canvasStore.ts`（存储在 `petpilot-data/canvases.json`）与 `src/renderer/workbench/tabs/CanvasStudioTab.tsx`（通过 `React.lazy` 挂载至侧栏导航「灵感画布」）。
   - 零重型第三方图引擎依赖，基于原生 SVG 连线层 + CSS `transform: translate3d(...) scale(...)` 实现丝滑的无限画布平移、滚轮缩放（`0.3x ~ 2.0x`）、卡片拖拽、颜色标签与有向连线。
2. **全端一键钉入画布（Pin-to-Canvas）**：
   - 在全局划词伴侣（`SelectionCompanionManager`）、全双工实时伴读（`VoiceCompanionTab` 屏幕快照与回答）、本地知识库检索结果卡片、以及主工作台 AI 回复底部增加 **「📌 钉入灵感画布」** 快捷按钮。
3. **框选多卡 AI 共创合成**：
   - 支持按住 `Shift` 或框选画布上的多张资料卡，点击顶部 **「✨ 融合选中卡片生成方案」**（在画布旁直接生成新结论卡并自动连线溯源）或 **「🐝 转为并行 Worktree 任务」**。

#### 3) 验收标准（Acceptance Criteria）
- [x] macOS 工作台通过实际 IPC 创建 50 张图文卡片和 40 条连线。平移采样 120 帧，中位帧间隔 16.7ms，P95 17.5ms。应用重启后逐项比对卡片坐标、尺寸、连线及视口，全部一致。
- [x] 实际工作台用 Shift 框选划词、知识库及截图三种来源。隔离模型端点收到全部三段正文和一张图像，方案卡生成后自动建立三条入边。

---

### Task 10 [P2]：`WorkbenchApp.tsx` 模块化拆解瘦身 + 长会话虚拟滚动 + 全量一键门禁脚本

#### 1) 背景与痛点
- [WorkbenchApp.tsx](../src/renderer/workbench/WorkbenchApp.tsx) 目前约 3600+ 行，内联了主对话流、右侧检视器、插件市场、技能工坊、宠物工坊与设置页的大量 JSX，多端协作时极易在同一文件发生合并冲突，且超长对话历史全量挂载 DOM 存在渲染压力。

#### 2) 具体实现目标
1. **零行为变更的视图模块化拆分**：
   - 将内联在 `WorkbenchApp.tsx` 中的各业务页面与重组件完整抽离至 `src/renderer/workbench/tabs/` 与 `components/`（確保复用已有 `tabs/` 下组件，消除重复定义代码！），使 `WorkbenchApp.tsx` 精简至 **`<= 650` 行**（仅负责侧栏外壳、IPC 订阅协调与 `React.lazy` 路由分发）。
2. **长消息流可视区窗口化优化**：
   - 对超过 40 轮消息的长会话启用轻量可视区按需渲染（折叠久远轮次的重型截图 DataURL 与大型 ToolCall JSON DOM，滚动接近时无缝展开），保持输入框打字零卡顿。
3. **统一本地质量门禁 `npm run verify:all`**：
   - 在 [package.json](../package.json) 中新增脚本 `"verify:all"`，依次执行 `tsc --noEmit`、`npm run build`、`npm run test:computer-use`、`npm run test:p2`、`npm run test:personal`，供每次多端推送前一键全检。

#### 3) 验收标准（Acceptance Criteria）
- [x] `WorkbenchApp.tsx` 从 3,791 行减至 191 行。以拆分前的 `a411e8e` 为基线，两版实际渲染均通过既有 9 个页面、浅深主题切换、设置快捷键、新建会话以及浏览器并排、浮窗和关闭测试。当前版本新增画布页也通过，渲染错误为 0。
- [x] 主渲染包 `workbench-*.js` 从 983.32 kB 缩减至 829.22 kB，减少 15.7%。非首屏 Tab 拆分为独立 chunk。
- [x] macOS arm64 与 Windows x64 上的 `npm run verify:all` 均通过。macOS 的原生截屏附加用例单独复测通过。[Windows 验收记录](https://github.com/ainiamei/pet-pilot/actions/runs/47034164941)

---

## 3. 附：直接发给 GPT / Codex 的派单提示词模板（Copy & Paste）

你可以每次复制下面这段话（替换其中的 `Task XX` 章节内容）直接交给 GPT 执行：

```markdown
你现在负责开发跨平台超级个人助手项目 PetPilot（仓库位于当前目录，远端 https://github.com/ainiamei/pet-pilot.git 的 main 分支，当前多人多端在同一分支协作开发）。

请严格按以下工程流程完成【Task XX】：
1. 开始修改任何文件前，先执行 `git pull --rebase origin main` 获取最新代码，并阅读相关现有源码与类型定义（`src/shared/types.ts`），严禁破坏现有接口兼容性和安全护栏。
2. 按照下方【Task XX 规格与验收标准】完成完整后端、前端、IPC 及跨平台（macOS arm64 + Windows x64）优雅降级实现；涉及敏感凭证一律使用 `appStore.ts` 的 `safeStorage` 加密；严禁硬编码绕过验证码或审批。
3. 为本次新增能力编写确定性的自动化测试（参考 `tests/computer-use.cjs`、`tests/parallel-worktree.cjs`、`tests/personal-assistant.cjs` 的测试模式）。
4. 完成后依次运行 `npx tsc --noEmit`、`npm run build`、`npm run test:computer-use`、`npm run test:p2`、`npm run test:personal` 以及你新增的测试，确保 100% 通过且工作区无多余临时文件。
5. 提交代码后，再次执行 `git pull --rebase origin main` 确认无冲突（如有冲突妥善合并并重跑测试），然后推送到 `origin/main` 并汇报改动文件与测试结果。

【在此粘贴本文档中对应的 Task XX 完整小节】
```
