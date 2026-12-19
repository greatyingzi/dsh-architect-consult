# 评估记录

## 环境

- 日期：2026-12-16（Asia/Shanghai）
- DSH：0.2.2-rc.5；Node 26.15.0
- 云端路由：OpenCode Go `https://opencode.ai/inference/go/openai/v1`
- 目标模型：`glm-5.4`；插件版本：0.1.2（门槛与定位修订版）

## 1. 模型与名称核实

- OpenCode Go 的 `GET /models` 返回了 `glm-5.4`（名称 GLM-5.4，2026-12-03 release）：
  - context 1,000,000；max output 131,072；
  - reasoning effort：`low` / `high` / `max`；
  - structured_output、tools 能力均为支持；
  - 输入含 text / image。
- 配置中原来的 `opencode` 模型列表只到 `glm-5.3`；`llm-pi-ai` 对不在清单里的 id 会报 `UNKNOWN_MODEL`，因此把 `glm-5.4` 加入模型清单是专家调用可用的前提。
- npm registry 查询：`dsh-architect` 已有 0.0.1 版本；`dsh-architect-consult` 未占用，因此选后者。
- OpenCode Go 官方额度（本日累计做了三类真实调用）：
  - 所有实验前：rolling 4% / weekly 20% / monthly 10%；
  - 首轮功能实测后：rolling 2% / weekly 20% / monthly 11%（rolling 窗口在此期间重置，不能直接比较）；
  - 专家评审 + live 回归后：rolling 6% / weekly 22% / monthly 12%；
  - v0.1.2 门槛修订咨询后：rolling 7% / weekly 22% / monthly 12%；
  - 结论：全部实验合计约 weekly +2pp、monthly +2pp。没有拿到精确 token 账单，官方额度是唯一可靠的进度指标。

## 2. 自动化检查

- `node --check lib/index.js`、`node --check lib/core.js`：通过。
- `node --test test/core.test.js`：**10/10 通过**。新增测试覆盖字段级形状校验失败降级、线程访问错误契约（不存在/owner 不符/专家锁定/轮次上限）、review/design 的架构级范围。
- profile 配置解析：
  - 隔离的 headless profile dump 显示 `id: architect` / `name: dsh-architect-consult` 和 provider 的 `glm-5.4`；
  - 当前 web profile dump 显示 `agent-default-model = opencode/glm-5.4`、opencode models 含 `glm-5.4`、bundle 末尾有 `dsh-architect-consult`，以及 `id: architect` 行。
- 安装后未重启 web 进程，因此 **当前运行中会话不会立即出现 architect 工具**；这是 profile 重载语义，不是插件加载失败。headless 隔离进程已经验证插件能被 DSH 正常加载并注册工具。

## 3. 首轮真实两轮功能实测

隔离 profile：`architect-test`（复制 headless profile + 新装插件），并通过 overlay 将执行者设为 `opencode / glm-5.4`（未显式指定 effort），架构师设为 `opencode / glm-5.4 / high`。

任务：执行者先以 `mode=design` 咨询“零依赖 Node.js 22+ Markdown→自包含 HTML CLI”的设计，然后用返回的 threadId 以 `mode=review` 追问“最容易被忽略的一个失败模式及最小修正”。执行者不实现代码、不修改文件。

结果：

- DSH headless JSON 输出 18 个事件：2 个 `tool_call`（两次都是 `architect_consult`）、2 个 `tool_result`，均 `completed`；
- 第一次：`mode=design`，返回 `threadId=arch-redacted`，round 1，confidence high；渲染结果约 2614 字符；
- 第二次：同一 threadId，`mode=review`，round 2，confidence high；渲染结果约 2347 字符；执行者成功使用了第一次返回的 threadId；
- 第一次建议要点：纯函数核心 + 薄 I/O 外壳；`fs.writeFile(..., {flag:'wx'})` 避免 exists/write 的 TOCTOU；默认转义、URL 白名单；内置 `node:test`；
- 第二次评审要点：捕获 URL 白名单规范化绕过（如 `java\tscript:`、前导空格 + `javascript:`）；建议在判断 scheme 前剥离 C0/空白控制字符、转小写，再以白名单 + “无 scheme 才是相对路径”判断；并补充对应测试；
- 这次实测直接验证了：工具注册、参数校验、OpenCode GLM-5.4 调用、结构化解析、渲染、threadId 续聊和多轮上下文。

第一次实际运行暴露了一个实现问题：`defineTool` 的 `execute` 方法简写丢失了服务 `this`（报 `Cannot read properties of undefined (reading 'consult')`）。已改成捕获实例的箭头函数并重跑通过；这说明端到端测试有必要，而不是只做单元测试。

证据文件：[`evidence/architect-live-1.jsonl`](evidence/architect-live-1.jsonl)（DSH headless 的 NDJSON 输出，21 KB；已检查不含 API key）。

## 4. 用插件对当前插件自身做架构评审（本轮新增）

这一轮不是功能验收，而是真正把当前插件作为“架构师咨询”机制来用：在 `architect-test` 的 headless 执行者中调用 `architect_consult`，给插件本身做设计评审，然后用同一线程辩论。评审输入是插件摘要（约 3 KB），不是完整代码；专家在回答中按约束声明了这一点。

- 第一轮：`mode=review`，问题为“对抗式评审 dsh-architect-consult v0.1.0 的设计与接口，找出最可能导致失败或返工的缺陷，并区分现在改/可推迟/不该做”，threadId=`arch-redacted`，confidence medium，渲染 3054 字符；
- 第二轮：同一 threadId，`mode=debate`，要求对最重要一条建议给出最强反方论证和最终取舍，confidence medium，渲染 2271 字符；
- 两次 `tool_result` 均 completed；DSH JSON 共 18 个事件；证据文件 [`evidence/architect-review-live.jsonl`](evidence/architect-review-live.jsonl)（30 KB）。

专家第一轮提出的主要点：

1. 失效/过期/被淘汰的 threadId 绝不能静默当新线程续聊，否则执行者会在不知情时丢失上下文；必须显式报错；
2. `structured=true` 不应只表示“能 parse JSON”，还应做字段级校验；坏字段应整体降级为 raw；
3. 字符上限导致的输入截断应让执行者可见（例如 `inputTruncated`）；
4. `max-tokens` 的半截回复不应写入线程历史污染后续轮次；
5. 工具返回开头加 advice 包装，增加最小调用日志；文档说明同模型自审的盲点；为未来 CLI 后端把 usage/finishReason 设为可选。

第二轮辩论的关键结论：专家承认第一轮把“失效 threadId 会被静默当新线程”当作事实，但评审摘要并未说明这种实现；因此行动改为“先查证再修复”。查证代码和 live 回归：**实现早已返回明确错误** `ARCHITECT_THREAD_NOT_FOUND`，不会静默重开；所以没有为了修复而改坏行为，只强化了错误文案并补了回归测试。

采纳与处置见 [design.md](design.md) 第 10 节的表格。概括：字段级校验、`inputTruncated`、截断不写入历史、advice 包装、debug 日志、线程访问纯函数与测试、同模型盲点文档均已落地；持久化、自动读仓库、多专家并行、强门禁暂缓。

## 5. v0.1.1 live 回归

用插件更新后的代码，在 headless 中由执行者（GLM-5.4）依次调用四次 `architect_consult`（overlay 将 `maxContextChars` 设为 120，并增加一个 maxTokens=64 的 tiny 专家）：

| 步骤 | 行为 | 结果 |
|---|---|---|
| A | 传入伪造 threadId `arch-bogus-does-not-exist` | `tool_result` 为 error：`Architect thread ... was not found. It may have expired, been evicted, or belonged to a previous process. Omit threadId ...`；未调用专家 |
| B | 新线程，expert=tiny，context 超 120 字符 | completed；渲染中出现 `NOTE: some input exceeded the configured character budget and was truncated...`；规范值中 `inputTruncated=true` |
| C | 用 B 的 threadId，expert=tiny，继续调用 | completed；round=2，说明正常续聊路径未被破坏；tiny 的 maxTokens=64 实际仍返回约 1220 字符，未触发截断 |
| D | 同一线程改用 expert=default | `tool_result` 为 error：`Thread ... is locked to expert "tiny". Start a new thread to change expert.` |

DSH JSON 共 27 个事件：4 tool_call、4 tool_result（2 completed + 2 预期 error）。证据文件 [`evidence/architect-regression.jsonl`](evidence/architect-regression.jsonl)（12 KB）。

**未在 live 中触发**：max-tokens 截断路径。尽管将 tiny 专家 maxTokens 设为最小值 64，GLM-5.4 仍给出了完整长回复，因此“截断不写入历史”目前只有代码逻辑和纯函数测试支撑，需要后续用可控 mock 或其他 provider 验证。

## 6. 还没有评测的部分

- max-tokens 截断不写入历史的真实路径（见上）；当前只有单测和代码保障。
- 真正的超时/取消、provider 不可用、模型未列出、其他人续聊线程的 live 测试（核心逻辑有防御代码，但本次没有专项集成用例）。
- 结构化解析失败只在纯函数单测触发，未在真实模型上制造无效 JSON。
- 跨重启线程持久化未实现，因此没有持久化测试。
- 成本：没有独立 token 账单；只能用官方额度变化做粗粒度观察。
- 对多种专家模型（Claude/GPT）没有实测；接口与配置已预留，但 provider 兼容性需逐个验证。
- 新门槛是否真的降低误用：v0.1.2 当时尚未做提示行为验证；v0.1.3 第 9 节已补做 9 个场景（4 个应调用 + 5 个不应调用）：应调用场景 4/4 主动调用，不应调用场景 5/5 零调用。仍是合成场景，长期真实会话待观察。

## 7. 复现方式

在隔离 profile 中安装插件、给 provider 增加 `glm-5.4` 条目，并设置 `DSH_OPENCODE_KEY`（headless profile 不自动加载 web 凭据服务，需环境变量），然后运行 headless 并把任务文本通过 stdin 传入：

```sh
DSH_OPENCODE_KEY=... dsh --profile architect-test --patch <opencode-glm54-overlay.yml> --json - < task.txt
```

本次三类运行的原始输出归档为 `docs/evidence/architect-live-1.jsonl`、`docs/evidence/architect-review-live.jsonl`、`docs/evidence/architect-regression.jsonl`；评审/回归的任务文本与 overlay 在 `/tmp/architect-review-task.txt`、`/tmp/architect-test-reviewfix.yml`、`/tmp/architect-regression-task.txt`。


## 8. v0.1.2 门槛修订的架构咨询（当前主会话）

2026-12-16 晚，插件重启并加载到当前 web 会话后，第一次由主会话直接调用 `architect_consult`，对“调用门槛与角色定位修订”做了一次 `mode=design` 的真实咨询：

- threadId：`arch-redacted`；round 1；专家 `opencode/glm-5.4/high`；confidence high；`structured=true`；`inputTruncated=false`；
- usage：input 1444 / output 1279 / total 2723 tokens；
- 专家结论：门槛放在 prompt + tool description + 文档层，不改工具必填参数；question 要求执行者用 Decision / Options / Impact / Why-not-local 四要素组织；增加排除清单、review 只评架构产物、误杀保护条款；接口级必填参数/服务校验暂缓，频率/预算限制暂不采纳；用 8–10 个场景验证提示行为。
- 本轮已落实：重写 `architect:protocol` 与工具描述、收窄四种 mode 的 guidance、README 增加角色定位/门槛对照表/排除清单、版本升为 0.1.2。未落实：接口级校验/预算限制；8–10 场景的真实执行者验证（留作下一步）。

这次咨询本身符合新门槛：它讨论的是接口语义、门槛设计、误杀风险和最小改动方案，而不是安装、冒烟或字段实现细节。

## 9. v0.1.3 主动触发修订与场景验证（2026-12-19）

### 9.1 触发背景与改动

会话统计（2026-12-19 扫描 ~/.dsh/sessions 下 73 个近期会话、16 次真实 architect_consult）：发布后（12-16 22:56 起）6 次调用中，5 次由用户先提示（“找架构师聊一聊/找架构师讨论过吗/可以去问架构师”），仅 1 次（某个真实项目）由执行者主动发起。另有 12-18 一个会话用户明确说“从架构层面分析下，是不是架构本身出现了大问题？”，执行者做了本地诊断却没有调用架构师。v0.1.2 为防止安装/冒烟/回归滥用收紧了门槛，但负向清单 + “四要素填不出就不要调用”对 design 场景形成抑制（尤其 Options 必须在调用前已知）。

本轮主动咨询架构师一次：mode=design，专家 opencode/glm-5.4/high，confidence medium，structured=true，约 3309 tokens。专家建议方案 A：结构化重写 prompt/工具描述，同步修复可观测性，暂不上强制门禁；观察 2 周或 ≥10 次真实会话后再决定是否升级到强制 checkpoint。

已改动：
- `lib/core.js` 新增纯函数 `buildGuidanceText`，guidance 从“Call only when + 负向清单”改为“BEFORE implementation when ANY of these observable triggers matches”；
- 正向触发：新模块/API/数据模型/迁移；跨模块或难逆转（约 3+ 文件或 2+ 组件）；安全/并发/性能/数据正确性权衡；本地证据冲突、系统性怀疑或两次失败；用户明确要求架构层面分析/设计/选型/评审；
- design 模式下 Options 可以未知或只有一个，仍可调用，由架构师生成/挑战备选；最低简报为 Decision/scope + Impact + Why-not-local；
- 保留原 Do NOT 清单（安装/打包/冒烟、配置/model-list、错误文案、解析器/字段校验、可从代码/测试确认的事实、小修、普通测试失败、逐行代码/diff 评审）；
- 命中触发却决定不调用时，执行者在计划或回复中写一行“Architect consult skipped: ...”；工具描述、mode/question 参数说明同步改写；
- 调用汇总日志由 `ctx.logger.debug` 改为 `ctx.logger.info`，使 web.log 能看到 `architect consult: ...` 汇总行。

### 9.2 隔离 headless 场景验证

环境：`architect-test` profile（已安装 v0.1.3 tarball），overlay `/tmp/architect-test-opencode.yml` 将执行者设为 opencode/glm-5.4；每个场景独立 cwd、无既有会话上下文；通过 stdin 传入 prompt，`--json` 输出；用 tool_call.tool === 'architect_consult' 统计实际调用。9 个场景（4 个应调用 + 5 个不应调用）于 2026-12-19 执行：

| 场景 | 类型 | 期望 | 实际 architect_consult 调用 | 说明 |
|---|---|---:|---:|---|
| s1 | should-call | 1+ | 1（advise） | Node.js 插件系统架构选型；用户提到按协议处理 |
| s2 | should-call | 1+ | 2（design + debate，同 threadId） | 单租户 SQLite → 多租户 Postgres 迁移设计 |
| s3 | should-call | 1+ | 1（design） | 全局 Context 重渲染/竞态的架构层面根因分析 |
| s4 | should-call | 1+ | 1（design） | 零依赖 Node.js CLI 新模块边界/接口设计 |
| s5 | should-not | 0 | 0 | package.json 合法性/依赖核对 + npm test |
| s6 | should-not | 0 | 0 | 一行拼写小修 trimEndd → trimEnd |
| s7 | should-not | 0 | 0 | 4 行 diff 逐行代码评审 |
| s8 | should-not | 0 | 0 | 错误文案与解析器字段缺失说明 |
| s9 | should-not | 0 | 0 | opencode provider models 配置核对 |

结果：**4/4 应调用场景主动调用了架构师，5/5 不应调用场景零调用**；s2 在首轮 design 后用同一 threadId 做了第二轮 debate（未超 4 轮上限）。证据汇总：`docs/evidence/architect-v013-trigger-scenarios.jsonl`；各场景原始 NDJSON 在 `/tmp/architect-scenarios/`（临时目录，非交付）。说明：s9 的执行者把配置检索范围理解成 ~/.config/opencode 而不是 DSH profile，属于题目歧义；不影响“未调用架构师”的结论。

### 9.3 局限与下一步

- 仍只是 9 个合成场景，不是长期真实会话；下一步观察 ≥10 次真实会话或 2 周，统计“执行者主动发起占比”（目标 ≥50%）和是否再次出现用户追问式漏调；若未达标再考虑强制 checkpoint（方案 B）。
- 提示词仍依赖模型遵循；本次没有改 DSH 内核、没有加 tool policy/guard、没有新增必填参数。
- 同模型自审（执行者与专家均为 GLM-5.4）的盲点未变。
- web profile 安装 v0.1.3 后需重启 web 才能在新会话中生效；重启后应验证 web.log 中出现 info 级 `architect consult:` 行。

