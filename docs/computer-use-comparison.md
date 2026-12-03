# Computer Use 能力对照

核对日期为 2026 年 12 月 3 日。Codex 以 ChatGPT 桌面中的 Codex 为主，官方日志列出的 CLI 版本为 0.173.0。Claude Code 区分桌面 Code、CLI 的 Computer Use 预览和 Chrome 扩展，官方发布页标记 v2.1.335 为 Latest。平台、账户与组织设置会影响可用范围。[Codex 更新日志](https://learn.chatgpt.com/docs/changelog) · [Claude Code Releases](https://github.com/anthropics/claude-code/releases/tag/v2.1.335)

## 按实际操作链路对照

| 维度 | Codex | Claude Code | PetPilot |
| --- | --- | --- | --- |
| 浏览器与登录态 | 内置浏览器和外部 Chromium 扩展。浏览器站点和本地文件权限可管理。 | Chrome 扩展复用登录态，浏览器任务使用会话标签组，遇到登录或验证码可接管。 | 内置 Chromium 隔离个人、工作和测试身份，也可连接已启用 CDP 的外部浏览器。检测到登录或身份验证时暂停，由用户处理后在原标签续跑。免调试端口连接及按站点授权仍待实现。[Codex 浏览器](https://learn.chatgpt.com/docs/browser) · [Claude Code Chrome](https://code.claude.com/docs/en/chrome) |
| 网页流转与批量执行 | 公开支持多标签、以页面或元素指定范围，并优化浏览器往返。 | Chrome 文档公开浏览器批处理，会按操作触发相应权限要求。 | 同页表单可批量填写，要求地址和控件匹配，结束时逐项读回。明确要求只填草稿时，执行前阻止提交按钮、回车提交与填完即提交。允许提交的任务单独核验回执。可继续扩展带断言的多页面步骤。[Codex 浏览器](https://learn.chatgpt.com/docs/browser) · [Claude Code 批处理权限](https://code.claude.com/docs/en/chrome#browser-tools-in-plan-mode) |
| 页面诊断与改代码后的验收 | 开发者模式经授权后可诊断 DOM、控制台、网络和性能。 | Chrome 可查看控制台和 DOM，桌面预览可在修改代码后自动重验。 | 内置本机开发页可读取主文档 HTTP 状态、加载失败和观测到的运行错误类别，并登记健康验收。完整网络追踪、自动重启预览和视觉差异对照仍有待覆盖。[Codex 开发者模式](https://learn.chatgpt.com/docs/browser#developer-mode) · [Claude Code 自动验收](https://code.claude.com/docs/en/desktop#auto-verify-changes) |
| 原生桌面与隔离 | macOS、Windows 可用，Windows 使用前台。按应用授权，macOS 可执行部分后台任务。 | 桌面支持 macOS、Windows，CLI 预览限 macOS。按应用和会话审批，屏幕执行独占，可随时停止。 | macOS AX 和 Windows UIA 走语义控制，辅以 OCR 与独立视觉定位模型。macOS 可后台读取、按下适用控件并在同一窗口验收。还支持悬停连点、路径拖拽、滚动寻标。按应用授权、锁屏原生控制及 Windows 实机覆盖仍待补齐。[Codex Computer Use](https://learn.chatgpt.com/docs/computer-use) · [Claude Code 桌面与 CLI](https://code.claude.com/docs/en/computer-use#differences-from-the-desktop-app) |
| 远程、锁屏与中断 | 手机可派单、审批、追加指令。macOS 有单独启用的锁屏执行机制。 | Remote Control 可继续本地会话，Chrome 遇到登录或验证码时等待人工。 | 飞书、Telegram、企微支持派单、敏感审批和文件回传。锁屏适用网页和文件任务，原生桌面有步骤时需接管。重启可打开只读检查点，结果未知的旧提交需要核对原站记录。[Codex 手机](https://learn.chatgpt.com/docs/mobile) · [Codex 锁屏](https://learn.chatgpt.com/docs/computer-use#locked-use) · [Claude Code Remote Control](https://code.claude.com/docs/en/remote-control) |
| 可回放与交付 | macOS 的 Record & Replay 把示范转成可调整、可复跑的技能。 | Chrome 可录制交互 GIF，桌面预览可用截图记录验收。 | 示范技能可用本地宏填入参数，并在同一窗口连续验证后修正漂移坐标。网页流程支持提交回执和独立文件验收。网页与原生步骤暂未纳入统一录制与回放。[Codex Record & Replay](https://learn.chatgpt.com/docs/extend/record-and-replay) · [Claude Code Chrome](https://code.claude.com/docs/en/chrome) |

## 评测口径

PetPilot 使用独立 Electron 用户目录、本地 HTTP 夹具和 Ollama 跑测试，单独检查实际字段、提交次数、文件内容和结果状态。对照表依据厂商公开能力，实测指标来自 PetPilot 的固定夹具。

- 默认 6 个网页用例，以相同模型及时限对比成功率、误判完成率、模型轮数和端到端耗时。
- `PETPILOT_BENCH_CASES=7,8` 扩展到可编辑 Word 交付和五字段草稿，核对文件真实内容、保留字段和提交次数。
- 桌面用例通过原生测试应用核对字段和实际按钮次数。下一轮真实任务评测优先补充登录接管、跨应用导出、Windows 前台中断和重复提交拦截。

2026 年 12 月 3 日的一轮 macOS arm64 基准使用本地 `qwen3:8b`、每项 120 秒时限，通过 8 项网页任务和 19 项结果检查，误判完成为 0。覆盖了字段保留、单次提交与回执、弹窗接续、CSV 计算、可编辑 Word 交付和五字段草稿。复测命令如下。

```bash
PETPILOT_BENCH_CASES=1,2,3,4,5,6,7,8 PETPILOT_BENCH_STRICT=1 npm run benchmark:computer-use
```

同日的回归测试在 macOS 通过 89/89 项，在 Windows x64 通过 88/88 项。Windows 原生 UI Automation 夹具验证了控件写入后的读回、相邻字段保留和按钮仅触发一次。macOS 原生录制回放夹具验证了窗口增宽 180px、按钮移动 90px 后，连续两次填入新参数并点击移动后的正确控件。

`f9a8dbf` 复测了本轮复现过误判的两条实际任务。使用 `qwen3:8b` 时，网页报表生成可编辑 Word、五字段草稿仅填不提交均独立完成，7/7 项结果检查通过，误判完成为 0。草稿保留了归属部门，Word 核对了可编辑段落、金额与实际交付文件。[对应版本的 Windows 验收记录](https://github.com/ainiamei/pet-pilot/actions/runs/47034164941)

后续回归在 macOS 含原生截屏通过 93/93 项，Windows x64 通过 92/92 项。macOS 桌面基准 4/4、Windows 桌面基准 3/3。两端组合手势均点中悬停菜单并滚动四个视口找到目标，后台浏览器完成填表读回时均保持原前台窗口。另一个应用覆盖目标时，指针操作会在派发前停止。[最新 Windows 验收记录](https://github.com/ainiamei/pet-pilot/actions/runs/47037199815)

## 下一轮对比优先级

1. 用同一套可复位页面、测试账户、任务描述和时限运行三款产品。分别记录独立完成率、误动作、误判完成、接管次数和端到端耗时，同时注明每款产品的模型和权限模式。
2. 补齐按站点和应用授权，覆盖授权过期、窗口切换和错误身份。在录制回放与远程派单场景也使用同一套身份检查。
3. 扩充跨应用任务基准，覆盖网页导出到 Excel、更新有公式的工作簿、在原版式上生成可编辑报告，以及用户接管后继续交付。以文件结构、原流程的唯一回执和实际输入事件作为判定依据。
