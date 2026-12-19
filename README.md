# 🐾 PetPilot（灵爪助手）— 宠助一体跨平台全能超级个人 AI 助手

面向 **macOS (Apple Silicon `arm64`)** 与 **Windows (`x64`)** 的下一代桌面超级个人 AI 助手（基于 Electron + React 19 + TypeScript + 原生 Swift / PowerShell 常驻守护驱动构建）。将 **具身桌面宠物（Embodied Desktop Pet）** 与 **类 Codex 全能工作台 + 四层语义优先 Computer Use 引擎** 深度融合。

---

## ✨ 核心架构与能力全景

### 1. 🐾 具身桌面宠物伴侣（The Pet IS the Agent）
- **物理交互与个性工坊**：60fps 自适应降频物理模拟、7 款内置角色、可视化 DIY 捏脸、外部 PNG 像素精灵图集导入、Bongo 伴敲手速同步、萌音 TTS 播报与防遮挡幽灵穿透模式（`Option + G`）。
- **投喂文件与粘贴截图即执行**：支持直接把本地文件拖进宠物嘴里，或在桌宠/工作台输入框按 `Cmd/Ctrl + V` 直接粘贴系统截图进行多模态看图问答。
- **主动式情境感知“灵光灯泡”**：零 Token 本地感知剪贴板中的代码报错栈、JSON 数据、cURL/SQL 或外文段落，桌宠头顶安静亮起一键排错/解析胶囊。

### 2. 🧭 四层语义优先 Computer Use 操控引擎
1. **第 1 层 · 有状态终端 / 原生脚本 / 高频软件快捷键宏**：支持保留 `cwd` 的有状态 Shell（可选 `sandbox-exec` 内核写隔离沙箱）、`os_script`（AppleScript / JXA / PowerShell）以及微信、飞书、钉钉等高频软件快捷键连招宏（`execute_gui_macro`）。
2. **第 2 层 · 全穿透语义 DOM 受控浏览器**：自动穿透多层嵌套跨域 `iframe` 与 `Shadow DOM` 提取 `@b1..@bN` 交互树，支持基于 CDP 的 `<input type="file">` 免弹窗静默附件上传。
3. **第 3 层 · 免鼠标原生桌面语义直控 (`AXPress` / `UIA`)**：基于长连接常驻 `stdio` 守护驱动，直接读取外部应用 `@u1..@uN` 无障碍控件树并免鼠标触发点击与赋值。
4. **第 4 层 · 多屏 SoM 精密标尺与悬停探针**：支持多显示器跨屏切换、`hover_xy` 悬停诱发无字图标 Tooltip 提示，以及 `[0..1000]` 十进制外框刻度尺视觉兜底。

### 3. 🧠 全天候私人幕僚中心
- **📚 本地个人知识库 (Local RAG)**：支持挂载文件夹或 PDF / Word (`.docx`/`.doc`/`.rtf`) / Markdown / CSV / 代码，采用中文双字分词 BM25 + 稠密向量混合重排，内置 `fs.watch` 单文件增量热同步。
- **🔌 双模开放插件系统**：原生兼容 Claude / Cursor 的 **MCP 协议**（`stdio` / `sse` / `http` + JSON 批量导入 + 精选市场）与 **零编译本地脚本插件**（内置 Node 运行时免装环境 + Python / Shell / PowerShell）。
- **🎬「看一遍就会」人类操作示范录制器 (`Option + R`)**：非侵入式记录人类窗口与 `@u` 控件操作轨迹，由大模型自动提炼为永久技能卡，并支持 **▶️ 零 Token 确定性宏极速重放**。
- **🐝 多智能体并行协同 + Git Worktree**：支持并发派生最多 5 个后台子智能体（可选独立 Git Worktree 隔离），桌宠与工作台同步展示实时并行进度条。
- **🎨 Artifacts 实时交互预览舱 & 办公文档直出**：右侧检视器内置 HTML / SVG / Mermaid 实时渲染沙盒、LCS 红绿 `+ / -` 行级代码 Diff 与 **⏪ 时光机文件快照一键回滚**；支持将任意回答一键导出为正式 **Word (`.docx`) / PDF (`.pdf`) / Excel (`.csv`)**。
- **🎙️ 端侧离线语音 (`Option + V`) & ✨ 全局划词悬浮球 (`Option + Q`)**：内置 Apple Silicon `SFSpeechRecognizer` / Windows Speech 端侧离线语音转写（兼容本地 Whisper CLI），以及基于 `AXSelectedText` 零剪贴板污染的全局划词翻译/润色/解释/存记忆胶囊窗。
- **🔐 系统级钥匙串加密 (`safeStorage`)**：API Key 与 MCP 环境变量落盘自动经由 macOS Keychain / Windows DPAPI 硬件级加密保护。

### 4. 工作台与执行可靠性

- 工作台支持浅色和深色主题。受控浏览器可停靠在工作台右侧，也可独立打开。
- 执行任务时可登记输出文件、网页文字、表单值或桌面状态作为验收条件。结果未通过验收时，界面会显示待核验或部分完成。
- 网页操作拒绝过期、禁用或被遮挡的控件。表单可只填写，通过显式选项提交一次，并可按可见文字等待页面更新。
- 同页多个字段可按唯一标签批量填写并读回。本机开发网页可按当前标签页检查主文档 HTTP 状态、加载失败和观测到的运行错误。
- macOS 原生截屏可直接返回内存 JPEG。视觉定位可配置独立端点，遇到无语义标签的控件会以局部高清图完成第二次定位。原生工具支持悬停连点、拖拽路径、滚动寻标和模态框提示。
- 受控浏览器发现登录或身份验证后会暂停。用户在同一标签页完成验证后，任务可自动继续。后台方式优先在隐藏浏览器或支持后台触发的 macOS 原生控件上操作。
- 遇到登录、验证码或权限弹窗时可将界面交给用户，回到会话后从检查点继续。续接会比对已写文件的内容和网页回执。网页字段验收绑定原标签页和浏览器身份。应用重启后可从任务消息打开检查点网页，继续原只读任务。结果未知的旧提交需要核对原站记录。
- 内置受控浏览器支持切换标签页、保留弹窗来源和原页面。完成的下载出现在控制栏，保存在「下载/PetPilot」下，可供后续本地处理。
- 微信、飞书、钉钉会话技能会检查搜索焦点、精确匹配和打开后的界面，遇到同名或无可靠界面信息时由用户选择。
- macOS 微信支持明确委托的单条短消息，例如「用微信给测试联系人发消息：你几点下班？」。核对收件人、输入框和新出现的消息后才标记完成。可在「设置 → 权限与安全」启用逐条确认。
- macOS 的「设置 → 权限与安全」提供辅助功能、屏幕录制、输入监控和完全磁盘访问的系统入口，可在其中检查当前工作目录能否读取。完全磁盘访问需要在 macOS 的「隐私与安全性」页面中为 PetPilot 开启。[Apple 的授权说明](https://developer.apple.com/documentation/Security/accessing-files-from-the-macos-app-sandbox)
- 支持由对话生成可编辑的 PowerPoint（`.pptx`），包括封面、要点和演讲者备注。已有回复也可一键导出为 PPT。
- 已启用本机调试端口的 Chromium 浏览器支持外部标签页接管。普通任务可继续使用内置受控浏览器。

#### Agent 编排与经验验收

- ReAct 执行循环在目标变化时停止该批次后续写操作，重新读取原目标，再根据新证据规划。经过验证的恢复经验按工作区、动作、站点和浏览器身份复用，可通过撤销反馈与忘记经验移除。
- 深度研究由 Google ADK 的工作流依次调度查询规划、资料收集、引文核验和报告交付。模型调用经过 PetPilot 的模型路由，搜索和报告导出使用现有工具。
- `npm run test:harness` 测试桌面端的候选策略和留出用例。安装 Python 3.12 与 `uv` 后，可在 macOS 或 Linux 上运行 `npm run test:harness2`，以固定版本的 Google Research Harness² 验证并行与顺序递归、跨任务经验复用及独立回放。该命令使用合成任务和确定性的策略候选，无需模型凭据。桌面客户端使用 TypeScript 回放，无需 Python 环境。
- 流程检查点保留已验收的下载、Office 产物和提交回执。流程暂停后可在原会话选择「从检查点继续」。导出点击可登记 `expectedDownloadUrl`，应用会核对原标签页中新增的唯一下载。提交结果仍未知时，流程暂停等待核对。
- 可以在设置中启用「在本机从失败的工具调用学习」。它保存经过回放检查的工具纠错规则和工作区哈希，关闭选项即停用，聊天的「撤销本轮长期核验经验」也能移除对应来源。

#### 接管已登录的 Chrome／Edge 标签页

1. 从 PetPilot 托盘的「浏览器标签页接管」打开扩展文件夹。在 Chrome 或 Edge 的扩展管理页启用开发者模式，加载该文件夹。
2. 从同一托盘菜单复制配对码。在要操作的标签页打开扩展，粘贴配对码并选择「交给 PetPilot」，然后回到工作台新打开的会话说明任务。
3. 查看、填写和点击均绑定到授权站点和标签页。切换标签页、重新登录或控件变化后，重新读取当前状态。可在扩展中停止接管，也可从 PetPilot 托盘撤销全部标签页授权。

#### 聊天、草稿与操作变更

- 首次使用时在工作台输入离线激活码。读取激活记录失败时点「重新检查」，无需清空草稿。工作台、快捷输入框和桌宠在提交回执丢失时，会先查找原任务。工作台的「只查结果」不会重新发送。「核对并重试」会先核对，确认未入队后才用原编号重试。已确认的消息再次发送会启动独立任务。
- 每次提交的编号和请求摘要随任务队列持久保存。重启后可从会话和任务记录核对已有任务。窗口关闭后重新输入相同文字属于新请求，涉及发送、上传或写入时请先核对之前的结果。
- 从回复模式选择「只读规划」，或输入 `/plan` 加任务描述。助手可以读取资料并提出方案。点击「批准计划并执行」只授权这一轮按常规工具权限执行，后续草稿仍保留原模式。
- 在工作台切换聊天后，点输入区上方的「恢复草稿」或「恢复未发送的草稿」可找回新聊天的内容和附件。草稿只保存在当前窗口的内存中。回复还在输出时也可以选中一段复制，或用「复制当前回复」复制已有内容。
- 指定运行单个脚本时，可以在等待审批期间更换脚本或参数。旧审批会撤回。原脚本已有执行记录时，助手会暂停后续执行并提示核对退出记录。取消无法撤销已经发生的操作。

#### 双端发版验收

推送 `v*` 版本标签会用同一提交构建 Mac DMG 和 Windows ZIP。两端运行相同的一组发版任务，覆盖断网、本地检索、表单提交、文件验收、接管和 Office 交付，并生成自主完成率、误判完成、接管、重复提交和 P95 耗时报告。发版以 GitHub Actions 中的 **Same-commit release acceptance** 通过为准。手动运行 **Packaged desktop acceptance** 时，默认在应用目录中执行全部回归用例，包含宠物和视觉交互。

---

## 通用任务能力

- 聊天中可拖选提问、回复和补充要求，按 `Cmd+C` 或 `Ctrl+C` 复制。复制图标可直接复制整条文字或代码块。
- 回复生成时，可点「复制当前回复」复制已收到的内容。选中正文或代码后，该段回复会暂停刷新，后台仍继续生成。取消选区即可显示最新内容。展开执行记录也可分别复制调用参数和执行返回。
- 任务进行时，聊天会显示当前操作和计划进度。运行终端命令或项目检查时，可展开查看最近的输出，也可以复制命令和输出。运行时最多预览最近 12 KiB。结束后在「执行记录」中查看退出码和输出摘要，每个会话保留最近 30 条命令记录。
- 单独要求运行指定脚本并汇报结果时，例如「请运行 `node scripts/check.cjs`，再汇报执行结果」，会核对目录、命令和参数。断线后继续会先读取原记录，即使脚本执行失败也不会自动重跑。如需再次执行，请发送新任务。
- 实时输出可能包含程序自行打印的成功提示。命令状态以实际退出结果为准，任务交付另行验收。常见密钥格式会被遮盖，分享输出前请检查是否还有隐私信息。
- 输入框显示「补充当前任务」时，按 Enter 把文字交给当前任务，点「排队」则留到下一轮。附件和斜杠命令仍按各自的发送方式处理。未能确认送达时，输入框会保留文字。
- 输入框上方的「排队消息」可展开查看原文和附件名，也能复制、暂停或撤回。普通消息可调序和编辑。编辑会先暂停这条消息，退出编辑后可手动继续。
- 前一项任务未完成时，队列里的后续操作会暂停。用「从检查点继续」补齐原任务后，核验通过才会自动接着做。手动暂停的消息仍需你点「继续」。如果决定改做新任务，请先核对提示，确认是否替换原检查点。
- 如果你在等待审批时补充要求，原审批会失效。已开始的操作可能仍会生效，继续前请查看执行记录和回执。「已送入处理」表示任务已收到要求，最终结果以验收为准。

- 在对话中提供现有 `.xlsx`、`.docx` 或 `.pptx` 路径，助手可先读实际工作表、页或段落，再修改并另存副本。表格写值保留公式，依赖值由办公软件打开后重算。可按内容验收指定单元格、公式或段落。
- 需要重复执行时，可以让助手把当前任务保存为流程。流程支持命名输入、从前置操作提取结果、按条件跳过步骤。带副作用的步骤使用可核验的结果，并在同一组参数再次运行时先检查已有成果。
- 发送、提交和上传确认会显示当前页面或窗口、目标控件和可观察的接收对象。附件确认包括实际路径和文件版本信息。批准后会重新核对。
- 可以询问助手近一段时间的执行情况。需要统计误操作时，在任务记录中点「标记误操作」。本机记录区分自主完成、经用户介入完成、待接管和未完成。

`npm run test:computer-use` 运行本地回归。`npm run test:assistant-real` 另外使用已安装的 LibreOffice 验证文件打开、导出和公式重算。可用 `PETPILOT_OFFICE_CLI` 指定可执行文件，用 `PETPILOT_TEST_REPORT` 指定逐项测试报告的本地路径。

`npm run verify:all` 依次运行 TypeScript、生产构建、Computer Use、并行工作树与个人助手套件。Mac 可用 `PETPILOT_TEST_NATIVE_CAPTURE=1 npm run test:computer-use -- 15` 核验本机内存截图，用 `PETPILOT_DESKTOP_GESTURES=1 npm run benchmark:desktop` 加入原生悬停与滚动测试。

macOS 可用 `PETPILOT_DESKTOP_MACRO_ONLY=1 npm run benchmark:desktop` 在独立测试窗口验证原生录制、参数回放和布局偏移修复。运行时需要辅助功能和输入监控权限。

`npm run benchmark:computer-use` 用本机 Ollama 和独立的 Electron 用户目录运行浏览器任务。它会检查表格答案、目标字段、提交次数、弹窗和交付文件。可用 `PETPILOT_BENCH_MODEL` 换本机模型，`PETPILOT_BENCH_CASES` 选择逗号分隔的用例号，`PETPILOT_BENCH_TIMEOUT_MS` 设置每项时限，`PETPILOT_BENCH_REPORT` 保存 JSON。报告分别统计完整任务、子项通过数和误判完成，适合在同一模型和硬件上复测。

`PETPILOT_BENCH_CASES=7,8` 额外验证从网页下载到可编辑 Word 文件的交付链路和五字段草稿。比较端到端耗时时，报告中的 `modelDurationMs` 和 `toolDurationMs` 分别记录模型请求和工具执行耗时。能力对照与评测口径见 [Computer Use 对照](docs/computer-use-comparison.md)。

将上一轮 JSON 的路径传给 `PETPILOT_BENCH_REPLAY`，即可在同一模型和时限下复跑失败或未被产品确认的用例。`PETPILOT_BENCH_STRICT=1` 会在仍有此类用例时返回失败退出码。报告会保留用例编号和只读复核记录。

`npm run benchmark:desktop` 使用原生测试窗口和本机 Ollama，核对真实字段写入及按钮触发次数。macOS 先执行 `npm run build:mac-driver`，两端均需可交互桌面及辅助功能权限。`PETPILOT_DESKTOP_REPORT` 保存独立评分。测试只操作测试窗口。

在「记忆与定时任务」查看持久任务队列及个人事件规则。文件来源只监测所选目录中的直接文件。日历来源使用 macOS 今日日历。邮件来源需要选定声明只读的 MCP 列表工具，返回有稳定 ID 的 JSON 消息列表。勾选传入详情后，任务可使用事件摘要及变更文件的副本。远程私聊可用 `/status` 或 `/continue` 查看并续接任务，应用重启时保留队列及检查点。

在聊天输入框选择「后台文件任务」处理附件副本或生成报告。深度研究和后台文件任务共用一个后台执行位，各自创建会话和任务目录。桌面任务在前台等待审批时，后台仍可运行。进度与停止操作可在任务队列查看。

- 深度研究可先编辑公开检索提纲，也可选择联合本地知识库和同一浏览器身份下指定的已打开标签。交付包含 Markdown、PDF、可编辑的 PPTX 及离线 HTML 看板。
- 个人中心可以查看自动学习的长期偏好、来源会话和历史版本。晨间简报会高亮日程冲突并提供会前纪要和未读邮件操作。邮件连接支持 Apple Mail 和 IMAP，包含未读摘要、会话读取与保存草稿。
- Telegram 和飞书语音可以转写后派单。指定的远程操作者可用 `/list` 查看队列、`/stop` 停止、`/screen` 读取当前远程任务的脱敏浏览器画面、`/parallel` 创建独立 Git Worktree 任务。
- 录制技能支持文本参数。带无障碍锚点的点击可在同一个窗口更改布局后重新定位。划词、伴读、知识库和对话中的资料可以钉入「灵感画布」，从选中卡片生成带来源连线的方案。

Office 文件可从会话交付区直接核验。安装 LibreOffice 后可以真实重开并核对页数、生成 PDF 预览，或将 Excel 公式重算到新副本。`PETPILOT_OFFICE_CLI` 可指定可执行文件。

任务标记误操作后，可单独确认加入匿名回归。导出的用例只含固定类别和测试编号。浏览器和原生桌面评测均可通过 `PETPILOT_BENCH_FEEDBACK` 选择对应测试。浏览器评测设置 `PETPILOT_BENCH_BASELINE` 可与同一模型、时限和验收条件的上一份报告做比较，比较报告包括双方均完成的用例中位耗时，严格模式同时检查已有场景是否退步。

## ⌨️ 全局快捷键

| 快捷键 (macOS / Windows) | 功能说明 |
| :--- | :--- |
| `Option + Space` / `Alt + Space` | 在桌面宠物头顶唤起快捷任务胶囊 |
| `Option + V` / `Alt + V` | 桌面宠物端侧离线语音唤醒听写 |
| `Option + Q` / `Alt + Q` | 在鼠标旁唤起全局划词灵爪悬浮伴侣 |
| `Option + R` / `Alt + R` | 开始 / 结束人类操作示范录制并提炼技能卡 |
| `Option + G` / `Alt + G` | 开启 / 关闭桌面宠物幽灵鼠标穿透模式 |
| `Cmd + .` / `Ctrl + .` | 紧急中断当前正在执行的 Agent 任务 |

---

## 🚀 快速开发与双端打包

```bash
# 1. 安装依赖
npm install

# 2. 开发热更新模式（macOS 会自动编译原生常驻驱动）
npm run dev

# 3. 一键生产构建并启动桌面端（macOS）
./start.sh

# 4. 准备打包所需的离线模型和引擎
npm run prepare:offline

# 5. 构建 macOS Apple Silicon (arm64) 安装包
npm run pack:mac

# 6. 使用 Developer ID 签名并进行 Apple 公证
npm run pack:mac:notarized

# 7. 打包 Windows (x64) 离线 ZIP
npm run pack:win

# 8. 运行 Computer Use 回归测试
npm run test:computer-use
```

### 内置模型与联网搜索

离线版随客户端交付 Qwen3.5-4B Q4_K_M 推理模型、Qwen3-VL-2B 视觉模型及 Stable Diffusion 1.5 绘图模型。首次启动可在本机问答、识图和绘图，模型权重合计约 8.8 GB。Apple Silicon 离线版的预编译绘图引擎要求 macOS 26；Windows x64 离线版使用 CPU 引擎。构建加速方式和模型许可见上游说明。[Qwen3.5-4B GGUF](https://huggingface.co/ggml-org/Qwen3.5-4B-GGUF) · [Stable Diffusion 1.5](https://huggingface.co/stable-diffusion-v1-5/stable-diffusion-v1-5) · [stable-diffusion.cpp](https://github.com/leejet/stable-diffusion.cpp)

- **设置 → 模型服务** 选择自动、仅用内置推理模型或仅用已配置服务。自动模式优先使用现有 API。缺少 Key、连接失败或服务明确返回额度不足时，切换到本地模型。相同 API 配置的会话短期共享故障状态。推理中断时丢弃不完整的模型输出并保留已经执行的步骤。
- **`/image 画面描述`** 使用本机绘图引擎生成 512 × 512 PNG。预览显示在会话，文件保存在会话工作目录。本地模式可用内置模型理解截图，macOS 的截图文字提取优先用端侧 OCR。知识库在离线版使用随包的 BGE 小型中文向量和关键词混合检索，可从命中结果打开原文。定位控件时先读取系统可用的无障碍树或 OCR，目标存在歧义时暂停等待确认。
- **`/search 搜索词`** 联网查找公开网页链接。更深入的网页核验可用 `/research 研究问题`。联网检索与推理服务的选择独立。
- **更换本机权重** 可在模型服务中选择其他 llama.cpp 支持的 GGUF 或兼容 Stable Diffusion 的完整 SafeTensors 权重，保存设置后生效。可恢复内置版本。文件移动或删除后使用内置权重。
- **独立升级模型** 在「本地模型版本」导入 JSON 清单。清单使用 `schemaVersion: 1`，指定 `kind`（`text` 或 `image`）、`version`、`bytes`、`sha256` 和 `source`。来源可用清单同目录下的 `file` 或允许的 Hugging Face、GitHub 模型发行地址 `url`。客户端校验并试跑后才启用新权重，保留上一版本和安装包里的出厂权重。视觉模型和对应的投影文件随客户端一起更新。
- **核验经验** 启用后，PetPilot 会从同工作目录的核验结果和误操作反馈中学习。浏览器经验也按受控身份隔离。自动规则先用本机合成样例回放，只有独立样例通过且没有误操作或重复执行回归，才用于之后的相似任务。展开步骤可标记误操作，撤销标记会撤销该条反馈。可在模型服务中关闭经验学习。运行 `npm run test:harness` 可查看基线与候选对照，应用也会在本机数据目录保存 `harness-replay.json`。

在对应系统准备锁定版本及 SHA-256 校验过的引擎、权重和许可证。这一步需要联网，运行已构建的离线包无需下载模型。

```bash
npm run prepare:offline
npm run test:offline -- --web
npm run pack:mac
npm run pack:mac -- --dir
npm run pack:win
```

macOS 生成 DMG，`--dir` 只生成可直接运行的已签名 App 目录。Windows 生成包含客户端与模型的 ZIP，完整解压后运行 PetPilot.exe。准备模型及原生引擎需要约 9 GB，生成归档需要额外空间。面向其他用户分发时随包保留第三方许可证和适用的使用条件。macOS 正式分发可运行 `npm run pack:mac -- --notarized`。

验收使用独立的临时用户目录。请将适用于验收机器的专用测试激活码通过环境变量 `PETPILOT_ACCEPT_LICENSE` 提供给验收进程。GitHub Actions 读取同名仓库密钥。不要使用个人激活码，不要上传签发私钥。缺少测试码时打包工作流会在下载模型前停止。测试通过真实激活界面和聊天输入框验证首次使用，升级时核对旧会话和适用的激活记录，并检查复制、暂停后追问和文件实际写入次数。另有两项专门验收。一项向规划模式注入写入请求，核对原文、磁盘和批准入口。另一项故意丢弃发送回执，重复提交并重启应用，核对任务编号、磁盘文件、写入记录和请求次数。

双平台工作流 `Packaged desktop acceptance` 从同一提交构建应用，安装到独立目录并验证旧版本资料在覆盖升级后仍可读取。可传入已打包的 `.app`、`.dmg`、`.exe` 或 Windows ZIP 运行 `npm run test:packaged -- --app <路径> --previous <旧版路径> --require-vision --report packaged-acceptance.json`。交互式真机用 `--native-required` 将原生窗口场景纳入通过条件。报告记录独立验收结果、误报完成、重复操作、接管和 P95 耗时。API 测试默认使用本机协议夹具。

### 安装及验证 macOS 版本

1. 打开 `release/macos-arm64-offline/<version>/` 中的 DMG，将 PetPilot 拖到「应用程序」。
2. 双击打开一次。如果 macOS 提示无法验证开发者，在「系统设置 → 隐私与安全性」底部选择「仍要打开」，再确认。
3. 可用 `npm run verify:mac -- /path/to/PetPilot.dmg` 验证 DMG 以及挂载、复制后的 App 签名。把输出的 SHA-256 与安装包旁的 `SHA256SUMS.txt` 比对。

`npm run pack:mac` 使用 Ad-hoc 签名。`npm run pack:mac:notarized` 需要钥匙串中的 Developer ID Application 证书及私钥（或 `CSC_LINK` 和 `CSC_KEY_PASSWORD`），以及 `APPLE_KEYCHAIN_PROFILE` 对应的公证凭据。也支持 Apple ID 或 App Store Connect API Key 公证凭据。公证包输出到 `release/macos-arm64-notarized-offline/<version>/`，验证时加 `--notarized`。

### 远程派单与晨间简报

在工作台打开 **设置 → 远程与日程**。只绑定自己的私聊身份。机器人凭据通过操作系统密钥库加密保存。PetPilot 需要保持运行并联网；锁屏时可执行网页、研究和文档任务，需要桌面接管的步骤可回到工作台处理。

- **Telegram** 填写 Bot Token 和自己的私聊用户 ID。使用长轮询时，同一 Bot 不能同时接收 webhook 或被另一个服务轮询。可先在私聊发送 `/start`。 [Telegram Bot API](https://core.telegram.org/bots/api#getupdates)
- **飞书** 使用自建应用的 App ID、App Secret、单聊 Chat ID（`oc_…`）和自己的 Open ID（`ou_…`）。启用机器人，选长连接订阅 `im.message.receive_v1` 和 `card.action.trigger`，并给应用开通消息发送与文件上传权限。 [飞书长连接与事件](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/server-side-sdk/nodejs-sdk/handling-events)
- **企业微信** 使用支持长连接的智能机器人 ID、Secret 和自己的成员 User ID。 [企业微信智能机器人 SDK](https://github.com/WecomTeam/aibot-node-sdk)

任务审批卡会发给发起任务的私聊，有效期十分钟。报告和办公文件从该任务自己的输出目录回传。想从手机发起研究，可以发送 `/research 研究问题`。

macOS 的 **晨间简报** 可选择日历、提醒事项和备忘录。先点「读取并预览」授予系统权限，再保存本地发送时间。每天的简报保存在工作台；仅对勾选接收的已连接私聊转发。 [Apple EventKit 权限](https://developer.apple.com/documentation/eventkit/accessing-the-event-store)

### 聊天、研究与浏览器身份

在输入框键入 `/` 可用方向键和回车选择命令。`/goal 目标` 保存会话目标，`/skill` 选择下一条任务使用的技能，`/research 研究问题` 生成 Markdown 和 PDF 研报。报告列出有效来源数。只有可从原文核对的数据才会进入图表。遇到 VPN 虚拟地址时，只对待获取的公网域名使用 [DNS over HTTPS](https://developers.google.com/speed/public-dns/docs/doh/json) 复核。

受控浏览器的「个人」「工作」「测试」各有独立的 Cookie 与站点存储。个人身份沿用原有登录状态。浏览器任务绑定发起时所选的身份。

代码任务可用编译器驱动的 `code_symbols` 查询 JavaScript 和 TypeScript 的定义、类型、引用、调用层次及重命名位置。并行看板支持独立 Worktree、自愈测试和按 Hunk 提交。配置了测试的任务须先验证要推送的文件版本。桌面安装 GitHub CLI 并登录后，可从看板建立 PR。
