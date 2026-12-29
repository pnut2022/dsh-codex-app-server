# dsh-codex-app-server

在 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 里选用本机已登录 ChatGPT 的 [Codex App Server](https://developers.openai.com/codex/app-server/)。模型、角色和工具各自独立。无需给 DSH 配置 OpenAI API Key。

A community model provider for DSH. ChatGPT authentication stays in Codex. DSH owns the conversation, tools and approvals. The plugin has no runtime dependencies or build step.

## 安装

已实测 Windows、DSH `0.4.0-rc.1` 的 Web 运行时和 Codex `0.180.0-alpha.5.1`。需要支持 `isolatedDynamicTools` 和 `thread/inject_items` 的 App Server。其他版本与平台尚未验证。使用本机可信的单用户 DSH 实例。

1. 在 Codex Desktop 或 CLI 用 ChatGPT 登录。CLI 用户可用 `codex login status` 检查。
2. 退出要更新的 DSH 实例。选用对应 profile 的一条命令。
3. 重新打开 DSH，在模型菜单选择 **Codex App Server · ChatGPT** 下的模型和推理等级。要使用空人设与子代理，在新对话中选 **Empty**。原生 **Minimal** 和 **Standard** 保留原有设置。

```sh
# DSH Desktop
dsh plugin --profile desktop add github:pnut2022/dsh-codex-app-server#v0.2.0

# DSH Web
dsh plugin --profile web add github:pnut2022/dsh-codex-app-server#v0.2.0
```

Windows 桌面版若未把 `dsh` 加入 PATH，可在安装目录打开 PowerShell，用 `& ".\resources\runtime\cli\bin\dsh.cmd"` 替换命令中的 `dsh`。网络受限时，下载并解压仓库，把 `github:…#v0.2.0` 换成该目录的绝对路径。以本地目录安装时需保留该目录。

插件注册 `codex-app-server` 模型提供方及独立的 `codex-empty` 预设。安装包不更改默认模型、默认预设、团队开关或访问权限。已开始的会话保留各自的预设。

## Empty 与子代理

Empty 复用 DSH 的持久 Shell、读图、上下文压缩及子代理服务。主会话可以用 `subagent` 创建独立会话，用 `list_agents` 查成员，用 `send_message` 追问或续接，用 `wait_agent` 等回报，用 `interrupt_agent` 中断工作。子级只保留 Shell、读图、查成员及发消息。最多委派一层，并发上限沿用 DSH 的子智能体设置。无需打开 Agent Teamwork。

[DSH spawn](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.4.0-rc.1/packages/subagent/subagent-spawn-in-process) 为成员创建新对话。父级要在派单中交代所需信息。默认继承模型选择和工作目录，成员共用文件，建议把不同文件交给不同成员。Full Access 下成员也可以更改本机文件。通过 Shell 另起的 `codex exec` 进程不加入 DSH 的成员树。

试用时可在新对话中发送以下消息。

> 请用 subagent 找两名成员，分别心算 317 × 43 和 317 × 40 + 317 × 3。等两位都完成再比较结果。不要操作文件。

打开主会话右上角的**会话面板 → 子智能体**。创建首位成员后才出现这个区域。悬停查看状态、耗时和用量。点成员行尾箭头打开侧栏，多位成员可以并排查看。可以给成员直接发消息，完成结果也会回到在线的主会话。

### 空人设的边界

Empty 的主、子会话都使用空人设。适配器向 Codex 显式传入空的 `baseInstructions` 和 `developerInstructions`。保留工具声明、必要运行环境、通讯身份、委派任务和交付说明。子代理不会自动继承父对话历史。服务端自身的指令不在插件控制范围内。

在测试版本上，使用隔离的本地模型端点对比了三种输入。省略 `baseInstructions` 时隔离线程拒绝启动。单个空格仍生成一条开发者消息。空字符串只留下工具定义和用户输入。

## 工作方式

- 通过本地 stdio 连接 Codex，用 `account/read` 确认登录类型，用 `model/list` 取得可见模型、图片能力和推理等级。插件不读取登录文件，也不导出账号令牌。
- 每个会话使用隔离的临时 Codex 线程。插件要求 Codex 确认预期模型、只读沙箱与工具隔离。模型只能通过 DSH 当前提供的工具请求操作。**DSH 的 Full Access 仍可让这些工具修改本机文件。** 执行权限取决于所用 DSH profile。
- 支持文本流、图片输入、工具返回图片、同一轮内多次调用，以及取消与超时处理。新对话标题取自首条用户消息。所有发给模型的对话、历史、图片及工具结果均会通过 Codex 传给模型服务。仅在信任服务器使用者的环境安装。
- 在模型、目录、人设、工具和历史匹配时继续使用已加载的线程。最多保留 4 个空闲进程，10 分钟后释放。编辑历史、切换配置或重启时，按 DSH 的历史重建。切换 Codex 账号前请先退出 DSH。
- DSH 先按 131,072 tokens 计算上下文预算。Codex 返回有效窗口后采用实测值。界面中的用量取自最近一次模型响应，包含缓存及可用的推理计数，不能用来推算整轮费用。

### 上下文压缩

使用 DSH 自带的 `/compact` 或自动压缩。当压缩范围与活跃线程的历史完全一致时，插件同时调用 [`thread/compact/start`](https://learn.chatgpt.com/docs/app-server) 和 DSH 的文字摘要流程。具体压缩后端由 Codex 决定。前者保留在线程内部，后者使 DSH 可以显示摘要并在进程退出后恢复。两条路径会增加用量，压缩时可能需要额外等待。

插件只有在收到原生压缩完成事件并匹配 DSH 写入的摘要后，才复用压缩后的线程。没有匹配的线程、历史被裁剪或原生压缩失败时使用 DSH 的可读摘要。对话很短时，DSH 可能拒绝比原文更长的摘要，此时保留原历史。重启后无法恢复临时线程的内部状态。

### 可选的环境变量

在启动 DSH 前设置，修改后重启。

| 变量 | 作用 |
| --- | --- |
| `DSH_CODEX_BIN` | 指定 Codex 原生可执行文件绝对路径。Windows 默认先查 Microsoft Store 安装，再查 PATH 中的 `codex.exe`。 |
| `DSH_CODEX_COMPACTION=dsh` | 只请求 DSH 的文字摘要，省去并行的原生压缩。 |
| `DSH_CODEX_REUSE=0` | 每个用户回合新建线程，同时停用跨回合的原生压缩。 |
| `DSH_CODEX_DEBUG=1` | 在 DSH 主机日志中显示复用、压缩及回退状态。 |

## 验证及卸载

在仓库根目录运行 `npm test`，离线测试使用模拟 App Server。真实会话会使用登录账号的额度。可以在测试目录放一张图片和一个文本文件，请模型各读取一次，随后执行 `/compact`，再要求它不调用工具复述两份材料中的关键信息。重启后再试一次，可分别验证原生复用和 DSH 摘要恢复。

要卸载，先把默认预设切回原生模式、默认模型切回其他提供方，退出 DSH，再运行对应命令并重启。

```sh
dsh plugin --profile desktop remove dsh-codex-app-server
dsh plugin --profile web remove dsh-codex-app-server
```

## 相关项目

[wingoo/codex-plugin-dsh](https://github.com/wingoo/codex-plugin-dsh) 也通过本机 App Server 提供模型，文档列出早期 DSH 版本的兼容范围。本仓库独立实现，面向 DSH 0.4 的适配器接口。项目与 OpenAI 和 DeepSeek 均无官方隶属关系。

[MIT License](LICENSE)
