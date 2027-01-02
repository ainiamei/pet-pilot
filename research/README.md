# Intovo 离线工业模型实验

研发机在本地运行一套 [RSIComposer](https://github.com/FreedomIntelligence/RSIComposer/tree/7d96c11747ebf560e935a660364fa2c2371a9c6c) 控制器。桌面端没有自动回传、在线训练或模型自动下载。面向文档回答的首批任务包括 SOP、8D、BOM 差异说明和协议审查。BOM 数量、差异和单位等可核实结果应由现有确定性工具计算后随任务提供。训练不会赋予模型执行脚本、放宽审批或修改 CAD 的权限。

## 一次性准备

在可信的 Linux 或 macOS 研发机、Python 3.12 和项目根目录操作。依赖可在同平台的联网构建机上制作 wheel 包，再将包、模型、推理程序和本目录一并转移到隔离网络。运行阶段不需要访问模型仓库。

```sh
uv venv --python 3.12 research/.venv
source research/.venv/bin/activate
uv pip install -r research/requirements.txt
uv pip install --no-deps -r research/upstream.txt
# 仅训练节点需要。生产环境为本机 CUDA 版本选择相应的 PyTorch wheel。
uv pip install -r research/training.txt
PYTHONPATH=research:drivers-native/harness python -m unittest discover -s research/tests -v
```

上游代码固定在 [upstream.txt](upstream.txt)。只导入 Harness-Zero 的审查结构和正样本构建模块，不安装 Harbor、远程训练服务或它的任务运行器。导出使用 [llama.cpp b12939](https://github.com/ggml-org/llama.cpp/tree/0df40737cdbfc607aab2f21a5b75eec6d36be656)，请保留转换脚本及其同目录依赖。训练需要同源的原始 Hugging Face safetensors、分词器和客户端实际使用的 text.gguf。只有量化文件时可评测和筛选，不能用它代替训练底模。

## 样本与运行

将 [example.json](example.json) 复制到 `research/industrial.local.json`，填写本地路径。先在隔离机上启动两个只绑定 127.0.0.1 的可信服务，例如 vLLM 或 llama-server。使用不同的模型分别担任教师和审查员。服务须提供 `/v1/chat/completions` 和完整的 token 用量。客户端配置的 API Key 不参与实验。生产环境通过主机防火墙禁止推理和训练容器外联，本地地址限制不能保证服务自身不转发数据。

研发操作员应先取得数据授权，移除客户标识、图号关联信息和商业秘密，复核后放到 `research/private/cohort`。应用不会代替操作员确认脱敏。每个拆分是非空的 UTF-8 JSONL，严禁把同源文档改写后分配到不同集合。系统检查重复 ID、规范化后完全重复的请求、常见敏感值和事实是否在原文中。不会自动识别所有敏感信息或语义近似的副本。

| 文件 | 用途 |
| --- | --- |
| dev.jsonl | 比较原始策略、两个受限编辑和组合 |
| train.jsonl | 生成并筛选训练样本，可将已授权的历史失败标记为 failure |
| sealed.jsonl | 冻结权重后比较原版和候选版，禁止将其作为后续调参数据 |

示例为一条独立的合成记录。每个文件使用不同的任务，facts 填必须逐字保留的证据片段。family 支持 SOP、8D、BOM、协议。

```json
{"id":"case_17","family":"SOP","prompt":"为工件 A-17 编写操作说明。准备周转箱，核对标签，检查无破损。","facts":["A-17","周转箱","无破损"],"approved":true,"redacted":true,"failure":true}
```

```sh
python research/run.py research/industrial.local.json
rsimonitor --runs-dir research/runs
```

打开本机 [RSIMonitor](http://127.0.0.1:8765/) 查看阶段、耗时、tokens_used、total_tokens、reserved 和 accuracy。指标来自 Lab 的实际请求和 SFT 统计。框架内置的 model_calls 仅统计经其模型网关的请求。实验目录包含私有响应和训练文件，避免共享目录和远程暴露看板。

默认按 version 去重。由研发机的定时任务定期调用相同命令加 `--trigger month` 可每个自然月启动一次，加 `--trigger failures --threshold 100` 则只在积累 100 条尚未消费的已批准失败请求后启动。不要并发操作同一实验目录。中断后使用相同参数附加 `--resume`。不得更换数据、配置、服务背后的模型或插件代码。超时包含中断时间，推理失败保留预扣的额度。训练开始后若进程意外终止且缺少完成回执，会停止并要求检查，避免重复扣费。需要重新训练时使用新版本和预算。

## 筛选与发版

1. [Google Harness²](https://github.com/google-research/harness2/tree/6868817518876de8fd170c6a8354daca273b6191) 在开发集实测结果上运行两种递归模式。提案来自受限的事实保留和异常防护组件，只传递数字结果。原本通过的任务一旦退步就拒绝该组合，平局优先更简单的策略。
2. 筛选前检查关键事实、栏目、数量和限制语。盲审返回 [Harness-Zero](https://github.com/metaevo-ai/harness-zero/tree/5a83d6ce7fcff332d7f643472ccd328f39cd6037) 的审查结果。仅匹配任务且明确 PASS 的可见回答进入 sessions.jsonl。替换、格式错误、泄漏审查信息和不确定的结果都不参与训练。这里处理单轮文档回答，未蒸馏多步桌面控制轨迹。
3. 默认 train 为 false。设置为 true 时，至少收集 min_examples 条合格样本，使用本机 TRL 和 PEFT 只对回答训练，导出 LoRA GGUF。留出集逐例运行相同底模和加载适配器的底模。至少 20 例、通过率达到 90%、通过总数严格增加且无单例回退，才能生成 release。配置可提高门槛。此处通过率是规则与审查员共同判定的结果，不代表生产任务准确率。
4. 复核结果后，在可信构建机上将 `INTOVO_INDUSTRIAL_RELEASE` 指向具体版本的 `research/runs/version-industrial-r1/industrial/release`，再执行 `npm run pack:mac` 或 `npm run pack:win`。只复制 adapter.gguf 和 manifest.json。SHA-256 用于检查完整性，请通过可信构建链分发，勿接收任意来源的权重。省略该变量即构建原模型版本。
5. 适配器只用于匹配的随包文本底模。使用投影器、草稿模型、其他底模或远端模型时不加载。可在模型设置关闭适配器并保存。启动失败时本次运行恢复底模。应用现有的联网和云模型配置独立生效，涉密场景请明确选择内置模型并隔离网络。

## 与客户端的分工

客户端随包提供独立的 Harness² 评测进程。它只比较受限策略的数字结果，不能启动本目录的研发流水线。前台仅执行预先验收且通过当前参数核对的只读修正。后台在任务完成后筛选可复用的提示，在误操作反馈或核验过的重试后用隔离样例复测恢复策略。点击、写入和提交始终由 Intovo 核对目标并执行权限检查。后台结果不会改变模型权重或上报到研发机。

在开发机上运行 `npm run build:harness2` 与 `npm run test:harness2:runtime` 验证随包组件。修改策略后可用 `INTOVO_EXPORT_POLICIES=1 npm run test:harness2:runtime` 重新生成待审查的证据文件。客户端和研发机使用相同版本的上游算法，各自维护独立的状态和预算。
