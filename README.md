# dsh-codex-app-server

在 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 里选用本机已登录 ChatGPT 的 [Codex App Server](https://developers.openai.com/codex/app-server/)。模型、角色和工具各自独立。无需给 DSH 配置 OpenAI API Key。

A community model provider for DSH. ChatGPT authentication stays in Codex. Empty delegates to either DSH teammates or persistent native Codex engineers in one DSH panel. The plugin has no runtime dependencies or build step.

## 安装

已在 Windows 上测试 DSH `0.4.0-rc.1` 的 Web 运行时和 Codex `0.180.0-alpha.5.1`。另用 DSH Desktop `0.4.0-rc.2` 自带的 SDK 验证了 Empty Persistent 在新会话和续接会话中的 Shell 权限。需要支持 `isolatedDynamicTools` 和 `thread/inject_items` 的 App Server，实验预设还使用 `turn/start` 的 `additionalContext`。使用本机可信的单用户 DSH 实例。

1. 在 Codex Desktop 或 CLI 用 ChatGPT 登录。CLI 用户可用 `codex login status` 检查。
2. 退出要更新的 DSH 实例。选用对应 profile 的一条命令。
3. 重新打开 DSH，在模型菜单选择 **Codex App Server · ChatGPT** 下的模型和推理等级。在新对话发第一条消息前选择预设。原生 **Minimal** 和 **Standard** 保留原有设置。

```sh
# DSH Desktop
dsh plugin --profile desktop add github:pnut2022/dsh-codex-app-server#v0.4.1

# DSH Web
dsh plugin --profile web add github:pnut2022/dsh-codex-app-server#v0.4.1
```

Windows 桌面版若未把 `dsh` 加入 PATH，可在安装目录打开 PowerShell，用 `& ".\resources\runtime\cli\bin\dsh.cmd"` 替换命令中的 `dsh`。网络受限时，下载并解压仓库，把 `github:…#v0.4.1` 换成该目录的绝对路径。以本地目录安装时需保留该目录。

插件注册 `codex-app-server` 模型提供方和下列三个预设。安装包不更改默认模型、默认预设、团队开关或访问权限。已开始的会话保留各自的预设。

| 新对话预设 | 模型可用的工具 | 长对话与重启 |
| --- | --- | --- |
| Empty | DSH 工具，临时隔离线程 | DSH 文字摘要和近期消息 |
| Empty Persistent (实验) | DSH 工具直接调用，另有少量 Codex 工具 | Codex 原生压缩，重启后续接原线程 |
| Codex Native | 原生 Codex 工具、指令和项目上下文 | Codex 原生压缩和持久线程 |

## 试用 Empty Persistent

新建对话，选 **Empty Persistent (实验)** 和 **Codex App Server · ChatGPT**。继续在 DSH 里交代任务、查看成员和验收。普通成员默认用 Empty，工程师可指定 `codex-native`。团队开关无需调整。想切回稳定版时另开 Empty 对话即可。

- 预设 ID 是 `codex-persistent`。它传入空人设，关闭 Codex 的技能说明、原生多智能体及环境上下文。Codex 的工作目录是临时空目录，执行沙箱为只读。项目 Shell、读图和派单都使用 `dsh` 命名空间，按 DSH 自己的权限执行。**DSH Full Access 仍然可以写项目及其他目录。**
- 从 `0.4.1` 起，适配器在每轮开始时读取当前 DSH 会话的沙箱策略。它通过应用上下文 `dsh_shell` 说明 `dsh.pwsh` 或 `dsh.bash` 的项目权限，避免把 Codex 临时目录的只读限制误套到项目上。升级后可在原会话继续，权限和审批设置保持原样。若先前的回复说文件没有保存，请先核对现有文件，再明确要求保存。插件不会自动重放旧任务。
- 本机测试的 Windows 环境下有 7 个直接调用的 DSH 工具。额外出现的 `functions.exec` 用于运行 JavaScript，`functions.wait` 等待脚本，`functions.send_message_to_user_async` 发送本轮内的公开消息。脚本等待与 DSH 的 `wait_agent` 各自独立。插件请求排除原生 Shell 等嵌套工具。此模式没有开启显式工具隔离，其他 Codex 版本、账号和本地配置的实际工具列表可能不同。
- 自动压缩由 Codex 决定。空闲时输入 `/compact` 可手动触发一次 [App Server 原生压缩](https://learn.chatgpt.com/docs/app-server)。压缩后端由 Codex 和模型服务决定。DSH 保留原聊天记录，不再为同一次压缩请求文字摘要。另一个进程或独立客户端不应同时修改这条 Codex 线程。
- DSH 和本机 Codex 分别保存会话。DSH 存储域 `codex_persistent` 仅记录线程关联、工作目录、模型、创建时间、消息数和校验值。每轮结束释放进程，下一轮历史匹配时通过 `thread/resume` 续接。同一回合的工具调用共用一个进程。模型或工具变化、历史编辑、分支、上轮未完成时，从 DSH 可见历史新建线程，超长历史可能需要额外处理。原线程丢失或工作目录变化时会报错。请保留相同账号和 Codex 数据目录。
- 实验预设使用官方二进制的实验性协议字段。升级 Codex 后可先用测试对话验证一次读图、派单和压缩后续聊。Windows 下如显示 `PTY shell exited during startup`，检查 DSH 终端和 Windows 沙箱启动情况。插件不会自动提升权限或重试命令。

## 在 Empty 里招原生 Codex 工程师

新建 **Empty** 会话，模型选 **Codex App Server · ChatGPT**。平时只需和主会话讲话，例如

> 你负责定目标和验收。需要编程时，用 subagent 招一名 codex-native 软件工程师，取名 engineer。先告诉他允许改哪些文件、怎么测试。以后返工用 send_message 找同一个人。其他成员用 Empty。

| `subagent` 的 `agent_preset` | 谁负责实际工作 | 适合的任务 |
| --- | --- | --- |
| 省略或 `codex-empty` | DSH 空人设、持久 Shell、读图和成员消息 | 评审、策划、数值 |
| `codex-native` | 本机 Codex 的默认指令、项目上下文、Skills 与工具 | 编程、调试、测试 |

两个选项共用 DSH 的成员目录和控制工具。可用 `name` 指定小写英文名，如 `engineer`，用 `description` 写面板中显示的中文任务名。无需安装一次性 Codex 子智能体插件，也无需开启 Agent Teamwork。直接选择 **Codex Native** 会让当前会话自己运行原生 Codex。若需要主会话管理团队，请选 **Empty**。

在主会话右上方打开**会话面板 → 子智能体**，点成员行尾箭头打开右栏。展开耗时、分析和首行即可查看 Native 的公开进度、命令状态、退出码和文件名摘要。这里不会转发内部推理、完整终端输出或补丁。最终答复单独交回在线主会话。

可以在右栏追问，也可以让主会话转达。直接发给成员的消息留在该成员的对话里。主会话可能只收到结果，涉及需求变更时建议由主会话转达。成员运行期间，普通发送排到下一轮，**插话发送**会尝试用 `turn/steer` 当场补充文字。已进入最终回答、带附件或原轮已结束时按 DSH 队列继续。停止操作会请求 `turn/interrupt`，已完成的文件修改仍会保留。

### 原生线程和权限

- 每位 Native 成员独占一条持久 Codex 线程。完成后可以释放进程，下次使用 `thread/resume` 续接。DSH 的 `codex_native` 存储只记录会话与线程的映射、工作目录和创建时间。对话另由 DSH 与本机 Codex 各自保存。卸载插件不会清除历史。
- Native 使用 Codex 原生上下文管理。请保留相同账号、工作目录与 Codex 数据目录。线程缺失、工作区变化或从已有对话分支时，插件可能拒绝继续，以免重放旧命令。此时请在主会话招新成员重新交代任务。
- Native 读取 DSH 会话的沙箱模式，要求 Codex 返回相符的模式。权限由本机 Codex 执行，使用非交互审批 `never`，不会弹窗申请扩大权限。DSH 工具白名单不控制 Codex 内置工具、已配置的 MCP 服务或项目钩子。**Full Access 会让原生工程师也能访问工作区以外的文件。** 请只在可信项目使用，尽量选择工作区内修改。插件请求关闭 Codex 额外的原生多代理功能，成员统一由 DSH 创建。

## Empty 与子代理

Empty 复用 DSH 的持久 Shell、读图、上下文压缩及子代理服务。主会话可以用 `subagent` 创建独立会话，用 `list_agents` 查成员，用 `send_message` 追问或续接，用 `wait_agent` 等回报，用 `interrupt_agent` 中断工作。Empty 子级只保留 Shell、读图、查成员及发消息。最多委派一层，并发上限沿用 DSH 的子智能体设置。无需打开 Agent Teamwork。

[DSH spawn](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.4.0-rc.1/packages/subagent/subagent-spawn-in-process) 为成员创建新对话。父级要在派单中交代所需信息。默认继承模型选择和工作目录，成员共用文件，建议把不同文件交给不同成员。Full Access 下成员也可以更改本机文件。通过 Shell 另起的 `codex exec` 进程不加入 DSH 的成员树。

试用时可在新对话中发送以下消息。

> 请用 subagent 找两名成员，分别心算 317 × 43 和 317 × 40 + 317 × 3。等两位都完成再比较结果。不要操作文件。

打开主会话右上角的**会话面板 → 子智能体**。创建首位成员后才出现这个区域。悬停查看状态、耗时和用量。点成员行尾箭头打开侧栏，多位成员可以并排查看。可以给成员直接发消息，完成结果也会回到在线的主会话。

### 空人设的边界

使用 Empty 预设的主、子会话都使用空人设。适配器向 Codex 显式传入空的 `baseInstructions` 和 `developerInstructions`。保留工具声明、必要运行环境、通讯身份、委派任务和交付说明。子代理不会自动继承父对话历史。服务端自身的指令不在插件控制范围内。Native 会话省略这两个指令覆盖项。

在测试版本上，使用隔离的本地模型端点对比了三种输入。省略 `baseInstructions` 时隔离线程拒绝启动。单个空格仍生成一条开发者消息。空字符串只留下工具定义和用户输入。

## Empty 与其他使用临时线程的 DSH 预设

- 在 DSH 0.4 Windows 的持久 PowerShell 工具说明中提示规避中文弯双引号的转义问题。遇到含弯双引号且返回非零退出码的命令时，附上诊断提示。原命令不会被自动改写或重试。

- 通过本地 stdio 连接 Codex，用 `account/read` 确认登录类型，用 `model/list` 取得可见模型、图片能力和推理等级。插件不读取登录文件，也不导出账号令牌。
- 每个会话使用隔离的临时 Codex 线程。插件要求 Codex 确认预期模型、只读沙箱与工具隔离。模型只能通过 DSH 当前提供的工具请求操作。**DSH 的 Full Access 仍可让这些工具修改本机文件。** 执行权限取决于所用 DSH profile。
- 支持文本流、图片输入、工具返回图片、同一轮内多次调用，以及取消与超时处理。新对话标题取自首条用户消息。所有发给模型的对话、历史、图片及工具结果均会通过 Codex 传给模型服务。仅在信任服务器使用者的环境安装。
- 在模型、目录、人设、工具和历史匹配时继续使用已加载的线程。最多保留 4 个空闲进程，10 分钟后释放。编辑历史、切换配置或重启时，按 DSH 的历史重建。切换 Codex 账号前请先退出 DSH。
- DSH 先按 131,072 tokens 计算上下文预算。Codex 返回有效窗口后采用实测值。界面中的用量取自最近一次模型响应，包含缓存及可用的推理计数，不能用来推算整轮费用。

### 上下文压缩

Empty、Minimal 等由 DSH 管理历史的会话使用 DSH 的 `/compact` 和自动压缩。DSH 调用配置的摘要模型生成可读文字，插件不再额外发起 `thread/compact/start`。无需设置 `DSH_CODEX_COMPACTION`。Empty Persistent 的同名命令仅操作该会话的 Codex 线程。

DSH 写入摘要后，下一轮从该摘要和保留的近期消息重建线程，重启后也使用同一份历史。若工具还在执行，当前回合会先收完工具结果。摘要生成失败或被 DSH 拒绝时，原历史仍然有效。

Codex Native 工程师使用独立的持久线程，压缩继续由 Codex 管理。插件不修改 Codex 自身的自动压缩阈值。

### 可选的环境变量

在启动 DSH 前设置，修改后重启。

| 变量 | 作用 |
| --- | --- |
| `DSH_CODEX_BIN` | 指定 Codex 原生可执行文件绝对路径。Windows 默认先查 Microsoft Store 安装，再查 PATH 中的 `codex.exe`。 |
| `DSH_CODEX_REUSE=0` | 只对临时线程生效。每个用户回合新建线程。 |
| `DSH_CODEX_DEBUG=1` | 在 DSH 主机日志中显示线程复用及历史重建状态。 |

## 验证及卸载

在仓库根目录运行 `npm test`，离线测试使用模拟 App Server。真实会话会使用登录账号的额度。可以在测试目录放一张图片和一个文本文件，请模型各读取一次，随后执行 `/compact`。确认 DSH 采纳摘要后，在重启前后分别要求模型不调用工具复述两份材料中的关键信息，检查摘要恢复效果。

要卸载，先把默认预设切回原生模式、默认模型切回其他提供方，退出 DSH，再运行对应命令并重启。

```sh
dsh plugin --profile desktop remove dsh-codex-app-server
dsh plugin --profile web remove dsh-codex-app-server
```

## 相关项目

[wingoo/codex-plugin-dsh](https://github.com/wingoo/codex-plugin-dsh) 也通过本机 App Server 提供模型，文档列出早期 DSH 版本的兼容范围。本仓库独立实现，面向 DSH 0.4 的适配器接口。项目与 OpenAI 和 DeepSeek 均无官方隶属关系。

[MIT License](LICENSE)
