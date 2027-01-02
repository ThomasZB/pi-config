# pi-config

面向 [Pi Coding Agent](https://pi.dev)（`@earendil-works/pi-coding-agent`）的一组扩展、终端主题、子代理定义与工作流模板。

[English](../README.md) | 中文

---

## 功能

- **终端 UI 与状态栏**。按输入模式为提示符着色，折叠长粘贴和长消息，合并连续的工具调用，并单独展示文件差异。双行状态栏和 `/context` 面板显示上下文用量。
- **自适应压缩**。`/autocompact` 支持按模型窗口大小设置百分比阈值，在回合边界触发压缩并生成结构化摘要。
- **会话回溯与微压缩**。按 `#seq` 找回原文，检索同一项目的历史会话，合并重复读取的结果，并根据缓存成本裁剪旧工具输出。
- **持久记忆**。分别在项目的 `.pi/MEMORY.md` 和全局的 `~/.pi/agent/MEMORY.md` 保存笔记，会话启动时自动加载。
- **双模型分工与子代理**。通过 `/fast-model` 为辅助任务设置默认轻量模型。内置 4 个子代理（`scout`、`planner`、`reviewer`、`worker`）与 3 个串联工作流模板。
- **安全与辅助工具**。支持 Auto Mode 命令审核、敏感路径写保护、规划模式、会话移交（`/handoff`）、Git 检查点、交互式终端、联网搜索与抓取，以及 `.claude/rules/` 规则加载。
- **主题**。Graphite 浅色与深色主题跟随终端外观切换，也可选择 Tokyo Night 或 Catppuccin。

[快速开始](#快速开始) · [上下文与回溯](#上下文记忆与回溯) · [子代理与安全](#双模型分工子代理与安全) · [配置](#配置) · [命令与快捷键](#命令与快捷键) · [测试](#测试)

## 快速开始

### 兼容性

已在 Pi 1.8.0 和 1.10.0 上通过测试。建议使用支持 Truecolor 的终端。部分界面扩展依赖 Pi 内部接口，升级 Pi 后建议检查输入框和工具卡片。[回归测试](#测试)需要 Node.js 22.18 或更高版本。

### 安装完整套件

先克隆仓库并进入项目目录。

```bash
git clone https://github.com/ThomasZB/pi-config.git
cd pi-config
```

> [!WARNING]
> 两种安装模式都会替换 `$PI_CODING_AGENT_DIR`（默认为 `~/.pi/agent`）中的同名文件和**整个同名目录**。如果你改过 `extensions/`、`themes/`、`agents/` 或 `prompts/` 里的内容，请先备份。

**以下两种模式只选一种。** 日常使用建议复制安装，安装后可移走仓库。

```bash
./install.sh
```

本地开发建议用软链接，安装后需保留仓库目录。

```bash
./install.sh --link
```

如果 Pi 已在运行，执行 `/reload` 加载扩展。首次安装时若没有 `settings.json`，脚本会复制 [`settings.example.json`](../settings.example.json)。已有配置时，脚本只补齐缺失的 `theme`、`defaultTools` 和 `web`，保留 `auth.json`、`defaultProvider` 和 `defaultModel`。可通过 `/fast-model` 选择你的服务商提供的轻量模型。

### 其他安装方式

**Pi 包管理器。** 安装本地仓库可执行 `pi install /path/to/pi-config`，也可以直接从 Git 安装。

```bash
pi install git+https://github.com/ThomasZB/pi-config.git
```

包清单会注册扩展、主题和提示词模板。要使用内置子代理，还需把 `agents/*.md` 复制或链接到 Pi 的 `agents/` 目录（通常为 `~/.pi/agent/agents/`）。当 `agentScope` 为 `project` 或 `both` 时，也会加载项目的 `.pi/agents/`。

**按需安装。** 将需要的扩展文件复制到 `~/.pi/agent/extensions/` 或项目的 `.pi/extensions/`。使用 `plan-mode/` 或 `subagent/` 时请复制整个子目录。

### 在其他设备上更新

如果通过仓库安装，在 `main` 分支执行 `git pull --ff-only origin main`，再按原来的安装方式运行 `./install.sh` 或 `./install.sh --link`。链接模式也需要重新运行一次，才能为新增文件建立链接。安装脚本会替换同名文件和目录，请先备份安装目录中的本地修改。

如果通过 Git 包安装，执行 `pi update git+https://github.com/ThomasZB/pi-config.git`。若安装来源不同，以 `pi list` 显示的地址为准。更新后在已打开的会话中执行 `/reload`。

## 终端 UI 与状态栏

`extensions/pretty-ui.ts` 和 `extensions/pretty-footer.ts` 让连续调用工具时的终端输出更易读。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/pretty-ui-dark.png">
  <img src="images/pretty-ui-light.png" alt="Pi 示例会话，展示工具汇总、文件差异和正在运行的命令">
</picture>

- 输入区左侧的 `❯` 按普通对话、`/command`、`!shell` 三种模式着色。真彩色终端下，鼠标悬停时边框渐变高亮，当前任务用主题色呼吸动画标识。使用 `PI_REDUCE_MOTION=1 pi` 启动可关闭渐变和呼吸动画，保留静态状态和操作提示。
- 粘贴与长消息折叠：输入框内粘贴超过 5 行或 400 个字符会收拢为 `[paste #N +M lines]`；发送后的用户消息超过 6 行或 450 个字符会折叠为 3 行预览。点击卡片、输入 `/fold` 或按 `Ctrl+Alt+F` 可以展开或收起。
- 连续调用工具时，执行中显示当前操作，完成后收成一行，点击可查看每一步。失败时保留错误摘要。`write`、`edit` 以及修改文件的 `codemode` 调用会单独显示文件预览，点击或按 `Ctrl+O` 可展开。用 `/compact-tools` 切换回原始输出。
- Markdown 与压缩后历史保留：支持标题、带框代码块、多级列表和任务复选框渲染（`/pretty-md`）。触发 `/compact` 或自动压缩后，本地终端滚动区仍可保留压缩前的完整对话视图，同时发给模型的上下文依然是压缩后的版本（`/history` 可切换）。
- 双行状态栏（`/footer`）优先显示项目、模型、思考强度和上下文用量。空间充足时显示分支、扩展状态、路径、输入输出量、缓存、费用和轮数。进度条按完整窗口计算，达到自动压缩阈值的 85% 和 95% 时分别使用警告色和错误色。关闭自动压缩时以窗口容量为准。
- 上下文占用拆解（`/context`）：结合最近一轮 API 返回的真实 token 数进行校准，把窗口拆成 `System & Memory`、`Tool Definitions`、`Messages`、`Tool Outputs`、`Autocompact Buffer` 和 `Free Space` 六项，同时列出微压缩省下的 token 数以及占用 token 最多的 5 个条目，按用量降序排列，并标注各自的 `#seq`。
- 子代理任务有独立的进度卡。并行任务按派发顺序显示，空心圆表示排队，进程启动后开始计时。运行时点击可收起进度，完成后点击可查看输出。失败原因会保留在折叠视图里。
- Graphite 默认使用 `graphite-light/graphite-dark` 明暗配对，安装脚本会保留已有主题。可以用 `pi --use-theme graphite-light/graphite-dark` 临时试用。预览中的终端背景为纸白 `#FAF9F6` 和石墨灰 `#191A1D`，Pi 会沿用你的终端底色。`/settings` 里也可以选 `tokyo-night`、`catppuccin-mocha` 或 `catppuccin-latte`。
- 文件预览按文件类型为上下文和新文件添加语法高亮。修改行保留加减号，并用主题的增删色标记。

### 从回复中复制代码

如果最近一条已保存的助手回复只有一个完整的围栏代码块，按 `Alt+C` 就能直接复制其中的内容。复制时保留缩进，去掉围栏和终端显示产生的折行，也不会额外添加换行符。如果有多个代码块或没有代码块，Pi 会打开选择器，可复制单个代码块或整条回复的 Markdown、纯文本。

输入 `/smart-copy` 随时可以打开选择器，终端拦截 Alt 键时也能用。按数字 1–9 直接复制对应项，或用 ↑/↓ 选择后按 Enter。用 ←/→ 浏览当前分支上更早或更新的回复，按 Esc 取消。Pi 原生的 `Ctrl+X` 和 `/copy` 保持不变。

## 上下文、记忆与回溯

### 自适应压缩

`extensions/compaction-model.ts` 负责自动压缩触发策略与摘要质量控制，不向主对话注入任何额外的工具定义或系统提示词规则。不含命令的部分在 `extensions/compaction/auto.ts`，无界面的 Pi 可以用 `pi -e` 单独加载。项目的 `.pi/settings.json` 只有在 Pi 信任该项目时才生效：

- **压缩设置**。输入 `/autocompact` 打开全局设置，`/autocompact -p` 打开项目设置。可调整触发阈值、当前模型的压缩方式、文本摘要模型（`compaction.model`），也可立即压缩。手动 `/compact` 共用压缩方式和摘要模型。关闭自动压缩后仍可手动压缩。通过 `/autocompact status` 查看实际生效的设置，区分待验证、已生成和已复用。打开面板不会发送模型探测请求。
- 百分比优先阈值：`/autocompact` 支持按百分比配置（如 `80%`），会随当前激活模型的 `contextWindow` 自动缩放（200K 模型在 160K 触发，1M 模型在 800K 触发）。若使用固定 token 数（如 `160k`），也会自动限制不超过当前窗口的 80%，避免切到小窗口模型时来不及压缩。
- 回合边界触发：在 `turn_end` 边界通过 `CompactionEntryDraft` 触发压缩（并以 `agent_settled` 兜底），不会在多步工具循环执行到一半时强行中断。同时拦截 `session_before_compact`，让 `/autocompact off` 和自定义阈值即时生效。轮内压缩时，如果可回退到会话模型，自定义摘要模型或思考档位生成整份文本摘要共用 5 分钟。超时后丢弃未完成的摘要，由会话模型按同一切点重写。
- 尾部保留与防抖：压缩时保留的近期对话长度会根据「阈值扣掉系统提示词、工具定义和摘要后剩下的空间」来定，若预估仍偏大则逐次减半，确保压缩后明显落回阈值以下；如果只是最后一步的工具返回把上下文顶过阈值，回合中压缩会多等一步再切；一次压缩完成后，下次压缩会等上下文重新增长后再触发（除非能释放出不少于上次的空间）。
- 结构化状态摘要：为 `/compact`、自动压缩和 `/tree` 分支摘要注入状态保真约束，要求区分已验证事实与未验证猜测、保留修改的验证状态、记录已排除的错误路径，并保留回溯指针。
- **Codex 原生压缩**。自动模式识别直连 `openai-codex`，以及本机 Magpie 的 `codex/<模型>` 和 `<提供商>/codex/<模型>`。每层 Magpie 都需开启原生转发。例如，本机通过名为 `office` 的远端网关访问 Codex，本机执行 `magpie provider set office compaction=native`，提供 Codex 的网关执行 `magpie provider set codex compaction=native`。如果 Magpie 返回自生成的摘要，插件会保留 Pi 摘要，本会话内暂停重试这条路由。修改网关后可重新选择压缩方式再试。
  「上下文已压缩」卡片会显示「原生压缩 · 已生成」。后续请求成功使用该记录后，卡片更新为「原生压缩 · 已复用」。刚启动、恢复会话或执行 `/reload` 后直接压缩时，插件还没有当前请求，只能生成文本摘要。先正常对话一轮，再执行 `/compact` 即可尝试原生压缩。
  重开会话、重载扩展、切换模型或跳转分支时，如果有原生记录，输入框上方会提示下一轮能否尝试复用。提示在对话开始时收起。切换到其他模型会使用文本摘要，切回原模型时会重新验证当前分支最近一次压缩的记录。历史卡片保留过去的复用结果，`/autocompact status` 显示当前模型的状态。
  Pi 始终保留标准文本摘要。启用 `nativeCompaction` 后，当前 Codex 主模型还会压缩完整上下文窗口，每次压缩多发一次请求，额外消耗额度，也可能增加耗时。加密压缩对象和校验状态随会话写入磁盘。后续请求兼容时直接使用新窗口，不再拼回旧窗口的尾部；不兼容或压缩结果失效时回退到 Pi 的文本摘要。
  - 你自己发的消息会逐字留在新窗口里，因为加密对象只会转述。超过约 1000 token 的消息（多半是粘贴的日志）只留头尾，全部加起来不超过约 1.6 万 token，优先留新的，其余可用 `session_recall` 查到。
  - 直连 Codex 和自动识别的 Magpie 路由可在重启后复用已有的加密记录。手动开启的其他网关只在当前进程内复用，重启后回退到文本摘要。生成新记录则需要最近一次匹配的 Codex 请求，以复用过滤后的输入。刚 `/resume` 还没发起请求、指定了 `/compact` 自定义要求、上下文溢出恢复或禁用图片时，只做文本压缩。
  - 如果 Codex 明确拒绝压缩记录，当前分支会记下失效状态。仅在还没有输出内容或执行工具时，扩展才会用文本摘要请求补试一次。

### 会话回溯与微压缩

`extensions/session-recall.ts` 结合 `session_recall` 工具、`/recall` 命令和缓存感知裁剪：

- **压缩后原文回溯**。手动或自动压缩后，系统提示词会列出已压缩条目的序号范围，以及其中最近的用户消息索引（最多 15 条）。模型可以通过 `session_recall` 搜索更早的消息和工具输出，也可按 `#seq` 读取指定条目的原文。
- 跨会话项目连续性：自动索引同一工作目录（`cwd`）下的最近几次历史会话，新会话中可以用 `session_recall`（`session_id: "previous"` 或 `scope: "project"`）继续追查之前做过的工作。
- 未改动 `read` 去重拦截：当模型重复读取仍在上下文中完整保留、且内容完全未变的文件时，直接在结果阶段替换为单行 `#seq` 引用，不改动已有前缀从而不破坏提示词缓存；若文件在外部被修改过，则完整放行新内容并将旧快照标为过期。
- 缓存感知的窗口裁剪（默认关闭）：`/recall compact` 整理一次，`/recall on` 改为自动整理。折叠会改写更早的消息，其后的提示词缓存随之失效；对于把推理绑定到前文的模型（GPT-6.2 及以后、Claude 5.x），其后的推理也会丢失。自动整理时，收到新的用户输入（含运行中插话 `steer` 和追问 `followUp`）时，由 `fastModel` 审视当前打开的大工具输出摘要，折叠已经结束的排查日志，保留正在修改或对照的核心文件。每个候选都会做一次位置感知的后缀缓存回本计算：靠近队尾的输出重算代价低、可直接折叠；压在热缓存前缀前面的早期输出，则等到多轮节省收益大于缓存重写成本、或缓存闲置超过 `cacheTtlMinutes`（默认 6 分钟）自然过期后再折叠。折叠后仍保留首尾片段和 `#seq` 回溯指针。

### 持久记忆

`extensions/memory.ts` 在 `<cwd>/.pi/MEMORY.md`（项目级）和 `~/.pi/agent/MEMORY.md`（全局）保存 Markdown 记忆，非空内容会在会话启动时注入系统提示词，每个文件最多加载 200 行或 25 KB。系统提示词中的记忆在会话内保持不变，压缩后才重新读取；期间用户新增或编辑的内容会以消息形式告诉模型。模型通过 `memory` 工具读写并做去重和超限提示，用户也可以通过 `/remember [-g] <内容>` 和 `/memory [edit|edit-global]` 直接增删或编辑。

## 双模型分工、子代理与安全

### 轻量模型

用 `/fast-model` 设置 `settings.json` 中的 `fastModel`。压缩、`/tree` 分支摘要、`scout` 探索、智能微压缩和 Auto Mode 命令审核都可以使用这个默认模型。压缩时，轻量模型和摘要模型设置只影响 Pi 的文本摘要，不影响 Codex 原生压缩请求。

- 通过 `compaction.model` 和 `compaction.thinkingLevel` 单独配置压缩和分支摘要的模型及思考等级。
- 通过 `subagent.models.scout` 单独指定探索模型。`scout` 默认请求关闭思考。智能微压缩遇到无法关闭思考的模型时，会选择最低可用档位。
- `--fast-model` 和 `--compact-model` 只影响本次运行的压缩、分支摘要和智能微压缩。`scout` 和 Auto Mode 各自读取配置文件和环境变量，不读取这两个命令行参数。

### 子代理与工作流

`extensions/subagent/` 通过独立的 `pi` 子进程隔离上下文，支持单任务（`{ agent, task }`）、并行任务（`{ tasks }`，最多 8 个任务、4 并发）和链式传递（`{ chain }` 配合 `{previous}` 占位符）。`agents/` 目录下预置了 4 个代理：

| 代理 | 用途 | 模型 | 工具 |
| :--- | :--- | :--- | :--- |
| `scout` | 快速探索代码库（`omitContextFiles: true`） | `fast`（`thinking: off`） | `read`、`grep`、`find`、`ls`、`bash`、`codemode` |
| `planner` | 基于探索结论生成实施计划 | 当前会话模型 | `read`、`grep`、`find`、`ls` |
| `reviewer` | 代码质量与安全性审查 | 当前会话模型 | `read`、`grep`、`find`、`ls`、`bash` |
| `worker` | 独立负责诊断、实验、实现或验证 | 当前会话模型 | 默认工具集 |

需要定位证据时用 Scout，需要独立解决问题时用 Worker。任务能拆成互相独立的几部分，或还不知道该从哪里看起时，模型会委派；小的部分自己做。Worker 可以再委派一层，再下一层不能继续委派。Worker 默认继承主模型和思考等级，共享工作目录，但不继承对话；委派时需要传递关键证据和边界。`subagent` 和 `background` 按角色选择代理，不支持单次指定模型。可在项目或用户设置中用 `subagent.models.worker` 覆盖 Worker 模型。

`prompts/` 下提供 3 个串联模板命令：`/scout-and-plan <任务>`、`/implement <任务>`（`scout -> planner -> worker`）和 `/implement-and-review <任务>`（`worker -> reviewer -> worker`）。

每个 `scout` 默认限时 600 秒、最多 50 轮。模型和工具连续 120 秒没有进展，或重复执行相同的工具调用序列时，Scout 会提前停止。总时间用到 80% 后的下一轮，或进入最后一轮时，Scout 会停止调用工具，整理已有发现。触发限制时，错误信息会尽量保留已生成的回答、读过的文件和搜索命中位置。可在 `settings.json` 的 `subagent.scout` 中调整限制。

子代理上报的 token 用量和费用会计入主会话与状态栏，状态栏的对话轮数和最近一次缓存命中率则只统计主会话。更多细节见 [`extensions/subagent/README.md`](../extensions/subagent/README.md)。

### 自动研究模式

遇到需要持续探索的大型问题，主模型可在接到任务时或执行途中自行进入研究模式，不用输入命令，也不匹配关键词。状态栏会显示「研究中」。模型用 `research` 更新目标、证据和未解问题，结束或换任务时关闭。研究笔记留在对话中写下它的位置，压缩后把最新一条放在摘要之后。笔记随会话分支保存，恢复会话后仍然可用，不传给其他会话和子代理。研究模式不增加权限，不定时唤醒，也不强制续跑。

在 TUI 和 RPC 中，后台子代理可以用 `report` 提前回报关键发现。主模型可用 `background({ action: "send", id: 1, message: "先检查失败样本" })` 调整方向。消息在回合边界交付，不打断正在执行的工具；子代理若已收尾，不保证能收到。通信只对运行中的任务有效，恢复研究焦点不会重启旧进程，无需轮询。

### 后台任务与自动唤醒

可以直接说「跑一下耗时的测试，同时检查最近的改动。如果发现失败，继续排查原因。」模型可以自行选择用 `background` 执行一条 Bash 命令或委派一个用户级子代理。对应工具需要已启用，调用时沿用该工具的权限检查。

在 TUI 和 RPC 中，每轮工具调用结束后，Pi 会把已完成的后台任务结果一起交给模型，无需轮询。如果任务在模型撰写最终答复时才完成，这批结果可能触发一次补充回答。会话空闲时，200 毫秒内到达的结果只唤醒模型一次。Print 和 JSON 模式会等待结果再退出。

默认只在状态栏和 `action: "list"` 中展示进度。对于输出稀疏的 Bash 任务，可以启动时指定 `monitor: true`，或运行中调用 `background({ action: "subscribe", id: 1 })`。用 `action: "unsubscribe"` 和相同编号退订，不停止任务，也不影响完成通知。界面中也可使用 `/jobs subscribe 1` 和 `/jobs unsubscribe 1`。

订阅发送变化后的最新输出快照，不保证逐条投递。首条等待 1 秒，同一任务后续通知至少间隔 30 秒，每批都可能触发模型请求。任务完成后只交付结果，不再发送尚未交付的进度。

完成通知最多包含 8,000 字符的 Bash 输出，或 30,000 字符的子代理回答；更长的结果会附上临时文件路径。

用 `/jobs` 查看运行中的任务，用 `/jobs stop 1` 取消指定任务，或用 `/jobs stop all` 全部取消，模型会得知哪些任务被取消。任务只在当前会话内有效。按 Esc 只停止当前回合，后台任务继续运行，结果等到用户下次发消息时再处理，不会自行唤醒模型。切换会话树分支时，只取消不是由新分支启动的任务。重新加载或退出时，插件会取消所有未完成的任务。

### 安全与辅助工具

这些机制可以降低误操作风险。工具仍拥有当前账户的文件系统权限，`scout` 和 `reviewer` 都能调用 `bash`，其子进程还可能在未加载扩展的情况下运行。需要文件系统隔离时，请使用沙箱。

- **Auto Mode 命令审核**（`extensions/permission-gate.ts`，`/auto-mode`）。常规命令跳过模型审核。开启后，模型结合工作目录和近期用户消息，在一次审核中给出命令用途和判断理由。审核未完成时，界面会显示命中的规则和具体原因。高危规则始终需要本人确认，跳过模型审核。长命令默认折叠，只预览触发审核的行。按 Tab 查看全文，用 ↑↓ 滚动或 PgUp/PgDn 翻页，再按 Tab 返回。Esc 拒绝执行。RPC 界面提供“查看完整命令”选项。没有交互界面时，需要确认的命令会被阻止。
- **敏感路径写保护**（`extensions/protected-paths.ts`）。拦截对 `.git/`、`node_modules/`、`.env` 及 `.env.*` 的 `write` 和 `edit` 操作，允许 `.env.example`、`.env.sample`、`.env.template`、`.env.dist` 和 `.env.defaults`。
- **规划模式**（`extensions/plan-mode/`，`/plan`、`Ctrl+Alt+P`、`--plan`）。禁用内置的 `write` 和 `edit`，用白名单过滤 `bash` 命令，子代理只能用 `scout`、`planner` 和 `reviewer`，保留其他已启用的工具。Pi 从最后一个 `Plan:` 段落提取编号步骤，通过 `[DONE:n]` 标记跟踪进度。用 `/plan-todos` 查看进度，详见[规划模式说明](../extensions/plan-mode/README.md)。

其余内置扩展：

| 扩展 | 说明 |
| :--- | :--- |
| `web.ts` | 提供 `web_search` 和 `web_fetch` 工具，主走 DeepSeek Search/Fetch API（`DEEPSEEK_API_KEY`），搜索支持 Tavily（`TAVILY_API_KEY`）回退，抓取支持直连 HTTP 回退 |
| `handoff.ts` | `/handoff <目标>` 从当前会话提炼已验证事实、改动验证状态、排除路径和下一步计划，生成新会话草稿 |
| `git-checkpoint.ts` | 每轮开始前记下已跟踪文件的状态（保留最近 50 个），`/fork` 时可选择恢复。恢复前会先把当前改动存进 `git stash list`，未跟踪的文件保持不变 |
| `interactive-shell.ts` | 拦截交互式 `!` 命令（如 `!vim`、`!htop`、`!git rebase -i`，或用 `!i <命令>` 强制交互模式），暂停 TUI 让原生终端接管 |
| `claude-rules.ts` | 扫描 `.claude/rules/**/*.md` 并把可用规则文件列表注入系统提示词，由模型按需读取 |
| `questionnaire.ts` | 提供单题列表与多题标签页交互问答工具 `questionnaire` |
| `todo.ts` | 状态保存在会话分支中的 `todo` 工具与 `/todos` 查看命令 |
| `smart-copy.ts` | [从回复中复制代码](#从回复中复制代码) |
| `research.ts` | [自动研究模式](#自动研究模式)与分支焦点恢复 |
| `background.ts` | [后台任务与自动唤醒](#后台任务与自动唤醒) |
| `notify.ts` | 任务完成时发送终端通知（OSC 777、OSC 99 或 Windows toast） |
| `titlebar-spinner.ts` | 代理运行期间在终端标题栏显示旋转进度指示 |

## 配置

[`settings.example.json`](../settings.example.json) 展示了安装脚本新建配置时使用的设置。已有配置或通过 `pi install` 安装时，请以自己的 `settings.json` 为准。

- `theme` 使用 `graphite-light/graphite-dark` 配对亮色和暗色主题。
- `defaultTools` 添加 `["+grep", "+find", "+ls", "+codemode"]`。
- `fastModel` 指定[辅助任务的默认轻量模型](#轻量模型)。
- `autoCompact` 支持百分比或 token 数量。示例推荐 `"80%"`。未设置时沿用 Pi 原生压缩配置。设为 `"auto"` 可恢复原生阈值，设为 `"off"` 可关闭按阈值自动压缩。
- `/autocompact mode prefer` 为当前模型优先尝试原生压缩，适用于通过 HTTPS 或本机回环地址访问的兼容 `openai-responses` 网关。`mode off` 仅使用文本摘要，`mode auto` 清除当前范围的覆盖。配置保存在 `nativeCompactionOverrides`，按完整的 `提供商/模型` 匹配，例如 `{ "relay/team/gpt-example": "prefer" }`。同一模型的项目配置优先，仍遵守原生压缩总开关和图片过滤设置。
- 设置 `"nativeCompaction": false` 可关闭 [Codex 原生压缩](#自适应压缩)（默认 `true`）。项目配置 `.pi/settings.json` 优先于全局配置 `~/.pi/agent/settings.json`。关闭后不会删除已有的会话记录。
- `subagent.scout` 默认为 `{ "timeoutSeconds": 600, "idleTimeoutSeconds": 120, "maxTurns": 50 }`。
- `web`：`{ "deepseekApiKeyEnv": "DEEPSEEK_API_KEY" }`（可选配置 `tavilyApiKeyEnv` / `TAVILY_API_KEY`）。
- `microCompaction`：`enabled`（默认 `false`）控制是否自动折叠，其余键控制 `smartSelection`、`deduplicateReads`、`cacheTtlMinutes`、`keepRecentToolSteps`、`minToolResultChars` 以及缓存 ROI 参数。

可选环境变量：`DEEPSEEK_API_KEY`、`TAVILY_API_KEY`、`INTERACTIVE_COMMANDS` / `INTERACTIVE_EXCLUDE`（逗号分隔，覆盖 `interactive-shell.ts` 的交互式命令识别），以及 `PI_CODING_AGENT_DIR`。

## 命令与快捷键

| 命令 / 快捷键 / 启动参数 | 作用 |
| :--- | :--- |
| `/fast-model` | 选择或查看默认轻量模型。命令行参数的作用范围见[轻量模型](#轻量模型)。 |
| `/autocompact [-p] [80% \| 160k \| off \| auto \| mode \| status \| now]`（`--autocompact`） | 打开压缩设置、调整阈值和压缩方式、查看状态或立即压缩 |
| `/context` | 打开校准后的上下文占用拆解、微压缩省流与 Top 5 占用面板 |
| `/recall [status \| smart on\|off \| ttl <分钟> \| compact [all] \| on \| off]` | 查看回溯索引并控制智能窗口微压缩 |
| `/auto-mode [on \| off \| status]` | 查看或开关 Auto Mode 安全审核 |
| `/remember [-g] <内容>` / `/memory [edit \| edit-global]` | 添加、查看或编辑项目与全局持久记忆 |
| `/plan`（`Ctrl+Alt+P`、`--plan`） / `/plan-todos` | 切换规划模式或查看提取出的计划步骤 |
| `/todos` | 查看当前分支的 Todo 列表 |
| `/jobs`、`/jobs stop <编号>`、`/jobs stop all` | 查看或取消[后台任务](#后台任务与自动唤醒) |
| `/handoff <目标>` | 基于当前会话提炼移交提示词并开启新会话 |
| `/fold`（`Ctrl+Alt+F`） | 展开或折叠输入框粘贴块与对话中的长用户输入 |
| `Alt+C` / `/smart-copy` | [复制代码块或整条回复](#从回复中复制代码) |
| `/history` | 切换压缩后是否在本地滚动区保留完整历史 |
| `/compact-tools` | 切换命令合并卡片与活动动画 |
| `/pretty-md` | 切换终端富文本 Markdown 渲染 |
| `/usage` | 刷新原生 `openai-codex` 订阅剩余额度，按本地时间显示重置时间。双行状态栏随回复更新，只显示服务端返回的周期，不后台轮询。会话 Token 和估算费用见 `/session`。 |
| `/footer` | 切换双行遥测状态栏与默认状态栏 |
| `/scout-and-plan <任务>`、`/implement <任务>`、`/implement-and-review <任务>` | 运行串联子代理工作流 |
| `!vim`、`!htop`、`!git rebase -i`、`!i <命令>` | 挂起 TUI 运行原生交互式终端命令 |

## 测试

需要 Node.js 22.18+ 及 Pi 已安装的依赖：

```bash
bash tests/verify.sh
# 或指定已安装的 Pi 版本
bash tests/verify.sh 1.10.0
node --test tests/*-rpc.mjs
```

[`tests/verify.sh`](../tests/verify.sh) 会把扩展、代理定义和测试脚本复制到临时目录中，链接 `$PI_CODING_AGENT_DIR/install/releases/<version>/node_modules`（可用 `PI_NODE_MODULES` 覆盖）；在找到 `tsc`（或设置了 `TSC_BIN`）时先执行 `tsc --noEmit --strict` 类型检查，随后使用模拟 `pi` 子进程运行离线回归测试。单独运行的集成测试使用本机 Pi 和本地模拟服务。两组测试均不调用真实模型。

## 目录

```
extensions/   Pi 扩展（UI、状态栏、压缩、回溯、记忆、子代理、规划模式、安全与工具）
agents/       子代理定义（scout、planner、reviewer、worker）
prompts/      串联工作流提示词模板（scout-and-plan、implement、implement-and-review）
themes/       Graphite 浅色和深色、Tokyo Night、Catppuccin Mocha 和 Latte
tests/        离线回归测试与验证脚本
install.sh    安装脚本（复制或 --link 链接到 ~/.pi/agent）
settings.example.json   包含主题、fastModel、autoCompact 与 microCompaction 的示例配置
package.json  Pi 包清单
docs/         中文说明文档
```

## 相关工作与致谢

- [Pi Coding Agent](https://pi.dev)（`@earendil-works/pi-coding-agent`）。仓库中的 `subagent`、`plan-mode`、`permission-gate`、`protected-paths`、`git-checkpoint`、`handoff`、`interactive-shell`、`questionnaire`、`todo`、`claude-rules`、`notify` 和 `titlebar-spinner` 均源自或扩展自 Pi 官方扩展示例。
- 上下文卫生机制、持久 Auto Memory、轻量模型分流、Auto Mode 命令审核以及折叠交互参考了 [Claude Code](https://claude.com/claude-code)、`pi-vcc`（`#seq` 回溯）、`pi-smart-compact`（跨会话连续性），状态保真摘要规则参考了 arXiv:2611.05306 Appendix A。
- 配色方案参考 [Tokyo Night](https://github.com/folke/tokyonight.nvim) 与 [Catppuccin](https://github.com/catppuccin/catppuccin)（Mocha 与 Latte）。
- 扩展代码主要由编程代理在作者的设计、审查与测试下完成。
