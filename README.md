# dsh-architect-consult — 架构师插件

给 DeepSeek Harness（DSH）加一位独立的“架构师”：执行者主会话通过一个工具调用另一位云端模型，取得结构化的建议、设计、评审或反驳；需要时用同一个 `threadId` 多轮讨论，讨论完再落地实施。

> 目标架构：**执行者 = 主会话（当前配置为 OpenCode GLM-5.4）**，**架构师 = 本插件调用的独立专家模型（默认 OpenCode GLM-5.4，可换成其他已配置模型）**。专家只给建议，不改文件、不跑命令；执行者负责验证和实现。

## 1. 名字

| 层次 | 名称 | 用途 |
|---|---|---|
| 产品/插件显示名 | **架构师（Architect）** | 面向用户的称呼 |
| npm 包与 bundle 名 | **`dsh-architect-consult`** | `dsh plugin add` 的名；`dsh-architect` 这个 npm 名已被占用，故加 `-consult` |
| Cordis 插件行 id | `architect` | profile patch 里覆盖配置用 `- id: architect` |
| Cordis 服务 | `ctx.architect` | 其他插件/脚本的程序化接口 |
| 模型工具 | `architect_consult` | 主会话与子代理调用的接口 |
| 系统提示段落 | `architect:protocol` | 让执行者知道何时以及如何请教 |

命名原则是“**一个动作，一个名词**”：`architect_consult` 是动作，`ctx.architect` 是能力，`architect` 是插件身份。避免拆成 `ask_architect` / `review_architect` / `debate_architect` 等一堆名字，参数里的 `mode` 已经覆盖这些语义。

## 2. 架构

```text
主会话（执行者，opencode/glm-5.4）
  │  architect_consult({ mode, question, context, constraints?, attempted?, threadId?, expert? })
  ▼
dsh-architect-consult  (ctx.architect)
  ├─ 系统提示段 architect:protocol：何时问、如何讨论、谁负责落地
  ├─ 线程表：threadId / owner / expert / rounds / 历史消息
  └─ ctx.llm.stream → 专家模型（opencode/glm-5.4，reasoning high）
  ▲ 结构化建议 + threadId
```

这不是另起一个 DSH 会话（那样会牵涉跨会话权限边界），也不是让专家拿工具。专家调用是**同进程的一次独立 LLM 请求**：没有仓库访问权限，不能执行代码；它只看到执行者打包给它的问题和上下文。

**角色定位：按需顾问，不是常驻架构师。** 每次专家回合都是一次独立的 `ctx.llm.stream`：不传 `threadId` 就重新打包上下文；同一 `threadId` 只是同一议题的短期多轮讨论；线程仅在进程内存中，重启即失效，专家没有跨线程或跨项目记忆。它的价值是给出独立的结构化架构判断，而不是持续记住项目，也不是替执行者做代码审查。

## 3. 接口

### 3.1 模型工具：`architect_consult`

输入参数：

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `mode` | `advise \| design \| review \| debate` | 否 | 默认 `advise`。`advise` 为高影响决策选方向；`design` 做架构级设计；`review` 只评审架构方案/ADR/迁移计划/设计文档；`debate` 在同一线程压力测试架构决定 |
| `question` | string | 是 | 架构级决策或问题。优先按 `Decision: …; Options: …; Impact: …; Why-not-local: …` 组织；`design` 模式下 `Options` 可以未知或只有一个，此时明确说明并让架构师生成/挑战备选。至少给出决策范围、影响和已检查的本地证据 |
| `context` | string | 否 | 紧凑上下文：目标、相关路径与片段、观察到的行为、证据、假设。不要整仓库倾倒 |
| `constraints` | string[] | 否 | 硬约束，建议必须遵守 |
| `attempted` | string[] | 否 | 已尝试的方案及结果，避免专家重复建议 |
| `threadId` | string | 否 | 不传 = 新咨询；传上次返回的 `threadId` = 同一架构议题的下一轮，仅短期内存上下文，重启即失效，不是长期记忆 |
| `expert` | string | 否 | 配置中的专家 id，省略 = 默认专家；线程创建后专家锁定 |

**返回值**（成功时的规范 JSON 值，同时在渲染文本里给模型可读版本）：

```text
threadId, expert{id,label,provider,model,reasoningEffort?}, mode, round,
structured, recommendation, reasoning[], alternatives[{option,chooseWhen,tradeoffs}],
risks[], nextSteps[], openQuestions[], confidence(low|medium|high|unknown),
raw, truncated, inputTruncated, finishReason, usage{inputTokens,outputTokens,cacheReadTokens,
cacheWriteTokens,reasoningTokens,totalTokens?}, durationMs
```

要点：

- **结构化输出 + 字段级校验 + 降级**：专家被要求只返回固定 JSON；解析器接受裸 JSON、带代码围栏围住的 JSON、夹在说明文字里的 JSON，也兼容 snake_case 别名。只有字段形状也通过校验（`recommendation` 为非空字符串；数组只含字符串；`alternatives` 为含 `option/chooseWhen/tradeoffs` 的对象；`confidence` 为 low/medium/high）才标记 `structured=true`；否则整体降级为 `structured=false`、`raw=原文`，不会把坏字段交给执行者。
- **raw 去重**：解析成功时 `raw=""`，避免同一段内容在工具结果里重复计 token；失败时才带原文。
- **截断可见**：`truncated`（`finishReason=max-tokens`）时回复仍返回供参考，但**不会写入线程历史**（`round` 不递增），渲染提示用同一 `threadId` 缩小问题重试。`inputTruncated` 标记 question/context/constraints/attempted 是否触达字符上限，渲染中也会给出 NOTE。
- **建议不是指令**：渲染末尾固定标注 “This is advice, not verified fact… you remain the executor”。

**讨论（多轮）**：第一次调用省略 `threadId`，返回的线程 ID 用来追问。线程内保存完整消息（user + assistant 角色），每轮上限由 `maxThreadRounds`（默认 4）控制；未知、过期、被淘汰、达到上限、专家不一致或不属于当前 agent 的 `threadId` 都会返回明确错误（如 `ARCHITECT_THREAD_NOT_FOUND`），**不会静默当作新线程**，错误文本会要求省略 `threadId` 重开并重述关键上下文。线程按当前 agent 的 session id 隔离，另一个 agent 不能续聊或关闭。

### 3.2 程序化接口：`ctx.architect`

模型工具只是薄壳，核心在 Cordis 服务 `Architect` 上。其他插件、脚本或测试可以直接用：

| 方法 | 作用 |
|---|---|
| `consult(request): Promise<ArchitectConsultResult>` | 核心入口；新线程或续聊，和工具共用一套逻辑。`request` 含 `mode/question/context/constraints/attempted/threadId/expert/owner/signal` |
| `listExperts(): ArchitectExpertSummary[]` | 列出配置的专家（id、label、provider、model、effort、maxTokens、是否默认）；不调用付费模型 |
| `status(): Promise<ArchitectStatus>` | 配置诊断：provider 是否已注册、model 是否出现在 provider 的模型清单、线程数；不调用付费模型 |
| `listThreads(owner?): ArchitectThreadInfo[]` | 查看线程元数据（不暴露消息正文）；传 owner 只看自己的线程 |
| `closeThread(threadId, owner?): boolean` | 提前关闭线程；owner 不匹配会拒绝 |

`status()` 和 `listExperts()` 适合插件安装后的自检。直接调用示例：

```js
const result = await ctx.architect.consult({
  mode: 'review',
  question: '这个迁移方案的最大风险是什么？',
  context: '当前表 2M 行；采用双写 + 分批回填；窗口为 2 小时。',
  constraints: ['不能停服'],
  attempted: ['已在 staging 跑过全量回填，耗时 40 分钟'],
  owner: agent.id,
  signal,
})
console.log(result.recommendation, result.threadId)
```

### 3.3 配置接口

`dsh plugin add` 安装后的默认配置等价于：

```yaml
- id: architect
  name: dsh-architect-consult
  config:
    defaultExpert: default
    experts:
      default:
        label: GLM-5.4 (OpenCode Go)
        provider: opencode
        model: glm-5.4
        reasoningEffort: high
        maxTokens: 16000
    defaultMaxTokens: 16000
    defaultTimeoutMs: 180000
    maxQuestionChars: 8000
    maxContextChars: 24000
    maxThreadRounds: 4
    threadTtlMs: 86400000
    maxThreads: 64
    guidance:
      enabled: true
      order: 2950
```

所有会影响成本、延迟、上下文和保留期的旋钮都在配置里，没有写死在调用点。

**换专家模型**：在 web profile 的 `cordis.patch.yml` 里覆盖 `architect` 行：

```yaml
- id: architect
  name: dsh-architect-consult
  config:
    defaultExpert: glm54
    experts:
      glm54:
        label: GLM-5.4
        provider: opencode
        model: glm-5.4
        reasoningEffort: high
        maxTokens: 16000
      # 示例：先确认 provider 的 models 中已列出该模型，且支持所选 effort
      # gpt6:
      #   label: GPT-6 Luna
      #   provider: openai
      #   model: gpt-6-luna
      #   reasoningEffort: high
      #   maxTokens: 16000
```

注意 DSH 的 patch 是**整行配置替换**而不是深合并：覆盖 `architect` 时只需写想改的字段，其余字段由 schema 默认值补齐。

**provider 前置条件**：当前实现通过 `ctx.llm.stream` 走 DSH 已注册的 provider。`llm-pi-ai` 对未列出的模型 id 会报 `UNKNOWN_MODEL`，所以要在对应 provider 的 `models` 中列出专家模型（本仓库已给当前 web profile 的 `opencode` 加上 `glm-5.4`）。这也意味着以后换成 Claude/GPT 只需：注册 provider → 把模型加入 `models` → 改专家的 `provider/model`。

**关于“以后换成 Claude Code”**：本版专家后端只实现“DSH `ctx.llm` provider/model”。Claude Code 是一个带工具和文件权限的编程 CLI，不是模型路由；要直接调用它，应新增一个专家后端适配器（把 CLI 包装成 `consult` 的另一个实现），同时保持 `architect_consult` / `ctx.architect.consult` 接口不变。不建议在插件内偷偷给专家开文件或命令权限。

## 4. 协作流程与调用门槛

插件会往系统提示里注入一段 `architect:protocol`（默认 order 2950），并在工具描述里重复门槛。**架构师是按需顾问，不是常驻同事，也不是第二代码审查员。** 摘要：

**调用前简报（优先按四要素组织，但不要求四要素齐全）**：

- **Decision**：到底要决定什么架构选择；
- **Options**：可行方案及取舍；`design` 模式下可以未知或只有一个——明确说明，让架构师生成或挑战备选；
- **Impact**：影响面、可逆性、硬约束；
- **Why-not-local**：已经读过哪些代码/文档、跑过哪些测试，具体还缺什么证据。

**主动调用时机（满足任意一条，在写代码前主动咨询，不需要等用户说“找架构师”）**：

1. 新项目、新功能、新模块/包/服务、新公开 API、新数据模型/schema、迁移或兼容性边界；
2. 跨模块或难逆转：涉及多个模块/文件（约 3+ 个文件或 2+ 个组件）、长期契约、大重构或上线；
3. 安全、并发、性能、数据正确性、部署或可运维性存在实质权衡，或有两个可行方案；
4. 本地调查后仍证据冲突、怀疑系统性根因，或已失败两次后准备换结构性方案；
5. 用户明确要求架构层面分析、设计、选型、方案对比，或大改/上线前的架构评审——即使执行者认为自己可以本地分析。

命中触发条件却选择不调用时，执行者要在计划或回复中写一行 `Architect consult skipped: ...` 的理由，不能静默跳过。

| 该说给架构师 | 执行者自查，不该占用架构师 |
|---|---|
| 公开 API / 跨模块契约的取舍 | 安装、打包、冒烟测试、构建验证 |
| 数据模型、schema、迁移与回滚方案 | 配置核对、model list 检查 |
| 安全 / 并发 / 数据正确性的系统级边界 | 错误文案措辞、解析边界、字段校验细节 |
| 有明显 trade-off 的架构选择、反复失败后仍不明原因的根因 | 读代码/文档/测试即可确认的事实、小修、普通测试失败排查 |

**Review 边界**：`mode=review` 只用于架构方案、ADR、迁移计划、设计文档；不用于逐行代码评审、diff 验收或实现细节自检。普通代码质量问题由执行者自己检查和测试。

**误杀保护**：如果问题可能让决策难以逆转、改变跨模块契约，或影响安全、并发、数据正确性，即使一部分看起来可自查，也应咨询；不确定是例行检查还是架构风险时，宁可问一次架构级问题，也不要问五个例行问题。

**流程**：
1. 用合适的 `mode` 发起；上下文紧凑（目标、相关路径/片段、证据、已尝试），不倾倒整仓库。
2. 用返回的 `threadId` 只在同一架构议题上追问、质疑假设或补证据；它是短期内存上下文，不是长期项目记忆。建议可执行即停，默认最多 4 轮。
3. 执行者负责验证与实现：对照仓库和测试检查建议，告诉用户接受/拒绝了什么。专家输出是 advice，不是 instruction，不能覆盖用户。
4. 工具失败时如实报告具体错误，不编造专家回答。

这一版的门槛通过 **prompt + 工具描述 + 文档** 传递，不新增必填参数，也不在服务端做语义校验（无法可靠判断“是否架构级”，强制形状只会导致形式化填空）。若部署不想注入提示，把 `guidance.enabled` 设为 `false`。

## 5. 打包与当前 DSH 本地安装

打包（可复现安装包）：

```sh
cd dsh-architect-consult
npm pack --pack-destination dist
# prepack 会先跑 npm test；产物为 dist/dsh-architect-consult-0.1.3.tgz
```

本地安装到当前 web profile（**当前使用的是 tarball，不是 link**）：

```sh
dsh plugin --profile web add ./dist/dsh-architect-consult-0.1.3.tgz
```

已在 `~/.dsh/profiles/web` 完成（2026-12-16）：

- 安装 `dsh-architect-consult@0.1.2`（从打包 tarball 安装）并把 bundle 加入 profile；
- `opencode` provider 的 models 加入 `glm-5.4`；
- **执行者默认模型**改为 `opencode / glm-5.4 / reasoningEffort: high`；
- 子代理可选模型加入 `glm-5.4`。

v0.1.3（2026-12-19，主动触发修订版）已在 `~/.dsh/profiles/web` 安装：`dsh-architect-consult@0.1.3`（tarball）。安装前备份：`package.json.bak-pre-tarball-v013-20261219-155208`、`pnpm-lock.yaml.bak-pre-tarball-v013-20261219-155208`、`cordis.patch.yml.bak-pre-tarball-v013-20261219-155208`。生效需要重启 web；重启后 `web.log` 应出现 info 级 `architect consult:` 行。

安装 v0.1.2 前的备份：`package.json.bak-pre-tarball-v012-20261216-225840`、`pnpm-lock.yaml.bak-pre-tarball-v012-20261216-225840`。更早、从 v0.1.1 tarball 安装前的备份：`package.json.bak-pre-tarball-20261216-222518`、`pnpm-lock.yaml.bak-pre-tarball-20261216-222518`；改动默认模型/provider 前的备份：`cordis.patch.yml.bak-pre-architect-20261216-214909`、`package.json.bak-pre-architect-20261216-214909`、`pnpm-lock.yaml.bak-pre-architect-20261216-214909`。

**生效需要重启 DSH**：本轮安装完成后执行一次 `launchctl kickstart -k gui/501/ai.dsh.web`，不使用循环脚本或轮询重启。重启后插件加载，新会话会用新默认模型。

回滚到安装插件前：

```sh
cd ~/.dsh/profiles/web
cp cordis.patch.yml.bak-pre-architect-20261216-214909 cordis.patch.yml
cp package.json.bak-pre-architect-20261216-214909 package.json
cp pnpm-lock.yaml.bak-pre-architect-20261216-214909 pnpm-lock.yaml
pnpm install
# 然后重启 DSH
```

仅回滚到 v0.1.3 安装前（恢复 v0.1.2）：

```sh
cd ~/.dsh/profiles/web
cp package.json.bak-pre-tarball-v013-20261219-155208 package.json
cp pnpm-lock.yaml.bak-pre-tarball-v013-20261219-155208 pnpm-lock.yaml
cp cordis.patch.yml.bak-pre-tarball-v013-20261219-155208 cordis.patch.yml
pnpm install
# 然后重启 DSH
```

仅回滚到 v0.1.2 安装前（恢复 v0.1.1 tarball 安装）：

```sh
cd ~/.dsh/profiles/web
cp package.json.bak-pre-tarball-v012-20261216-225840 package.json
cp pnpm-lock.yaml.bak-pre-tarball-v012-20261216-225840 pnpm-lock.yaml
pnpm install
# 然后重启 DSH
```

从零安装到别的 profile：

```sh
dsh plugin --profile <name> add ./dist/dsh-architect-consult-0.1.3.tgz
# 并在该 profile 的 llm provider models 中列出专家模型（如 glm-5.4）
```

开发期也可以 `dsh plugin --profile <name> add .` 以 link 方式安装源码；交付/日常使用推荐上面的 tarball 安装。

## 6. 测试

```sh
cd dsh-architect-consult
node --test test/core.test.js
```

11 个纯函数测试覆盖：系统提示契约、用户提示组装、guidance 主动触发与排除清单、裸/围栏/夹带 JSON 解析、snake_case 与 confidence 归一化、解析失败降级、字段级形状校验、线程访问错误契约、上下文首尾截断、四种 mode 表、review/design 的架构级范围。

隔离的 headless profile 里做过两类真实 OpenCode GLM-5.4 实测：一是功能验收两轮对话；二是用本插件对插件自身做一轮 `review` + 一轮 `debate`，并做了无效 threadId、输入截断、专家锁定、续聊轮次的 live 回归。v0.1.2 还在当前主会话中直接调用了 `architect_consult`，针对“调用门槛与定位修订”做了一次 architecture design 咨询。v0.1.3 在隔离 headless profile 中补做了 9 个触发场景验证：4/4 应调用场景主动调用，5/5 不应调用场景零调用；详见 [docs/evaluation.md](docs/evaluation.md) 第 9 节，设计取舍见 [docs/design.md](docs/design.md)。

## 7. 已知边界

- **按需顾问，不是常驻同事**：每次专家回合都是独立请求，不传 threadId 就重新打包上下文；threadId 只是同一议题的短期上下文，不是长期项目记忆。
- **线程只在本进程内存里**：插件 HMR/重启后旧 threadId 失效并返回明确错误，需要新开；没有跨重启持久化。
- **默认执行者与专家同为 GLM-5.4**：这是同模型自审，系统性盲点相关性高；需要真正独立的第二意见时，把 `experts` 中的专家切到异构模型（接口不变）。
- **专家看不到仓库**：所有证据由执行者打包；上下文质量决定回答质量，这也是为什么有 `maxContextChars` 和“不要倾倒整仓库”的提示。
- **专家不执行**：没有工具、没有文件权限、没有命令权限；它不会真的改代码或跑测试。
- **结构化输出不是硬保证**：解析失败会退化成 raw 文本，执行者仍可使用，但字段级自动处理会缺失。
- **引导不是强制**：执行者可以选择不调用；若要强门禁，应另加 tool policy/guard，而不是改这个插件。
- **系统提示段常驻**：`architect:protocol`（order 2950）每会话占用约一小段 token；可把 `guidance.enabled` 设为 `false`，或调 order 避免与其他插件冲突。
- **成本**：每次请教都是一次独立计费的云端模型调用；上下文和历史线程会增加输入 token。默认单次输出上限 16k，总超时 180 秒，最多 4 轮。
- **线程所有权**：按 DSH agent（session）id 绑定；跨 agent 续聊会被拒绝，避免把某个会话的专家上下文泄漏给另一个 agent。
