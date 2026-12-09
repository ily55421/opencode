# 首轮请求冷等待与模型链路排查计划（2026-12）

状态：进行中。测量边界已落地并由确定性 trace 断言验证；cohort 采样仍依赖源码构建的 backend 与 OTLP collector。本记录不批准跳过插件 readiness，也不预先选择性能优化方案。

## 目标与范围

找出从用户按下发送到首段可见文本之间的实际等待，分别量出前端目录/模型目录等待、Location 构建、插件激活、prompt/context 准备、模型传输与生成、事件发布和 UI 展示。优先确认冷 Location 的首轮请求是否被插件 readiness 推迟，并区分模型/上游网络与本机工具执行。

只有当工具执行或结算在目标工作负载中达到下文门槛，才投入工具耗时优化。测量过程不改变请求内容、插件顺序、模型选择、工具可见性或取消语义。

## 已核实的基线

### fork.11 历史报告

[`性能对比报告-fork11.md`](../research/性能对比报告-fork11.md) 的三个真实会话使用 Windows 单机、fork.11、`18888` 中继和 `deepseek-flash`：

| 场景 | 总耗时 | 模型流阶段占比 | 工具结算 | 并行增益 |
| --- | ---: | ---: | ---: | ---: |
| `grep` + `read` | 12.6 s | 99.2% | 0.1 s（0.6%） | 1.53× |
| `write` → `shell` → `edit` | 21.4 s | 未列 | 0.4 s | 0.99×（依赖链） |
| 同步发出 3 个 `grep` | 10.4 s | 99.1% | 0.1 s（0.8%） | 2.63× |

报告还记录了中继健康时 gap 约为 0；此前一次 248 s gap 被定位为中继排队。它足以说明当时工具结算不是主要耗时、可并行的 grep 已获得明显收益；它不能代表其他模型、网络路线、插件配置或冷 Location。

### 当前计时边界

- `script/session-efficiency.ts` 从已持久化的 user message 时间开始计算 wall。`Session.prompt` 会在 `SessionPrompt.prepare` 等插件激活、运行 prompt hook 并准备输入，随后才 admission。因此现有 wall/gap 不覆盖用户发送前端的等待，也不覆盖这段 admission 前的服务端等待。
- 脚本的 `streamMs` 是 assistant step 开始到 provider stream 结束的时间，包含上游等待和模型生成，不能单独解释为模型计算时间或网络时间。`settleMs` 是 stream 结束到 assistant step 完成；它可能含工具等待和收尾工作。判断工具成本要同时看 tool part 的 `time.ran` → `time.completed`，不要把 `settleMs` 全当作工具执行时间。
- `SessionPrompt.prepare` 在 prompt hook、附件和 skill 处理前等待 `Plugin.awaitActivation`。`SessionRunner.drain` 与 `prepareContext` 也有 readiness 检查；这些等待保证首轮能读到插件提供的 hook、skill、agent/model catalog 和工具。
- 桌面 Web composer 在 Location 尚未提供 agent/model selection 且 catalog 仍 loading 时会 hold 住发送；catalog 加载后才派发。现有 `composer.spec.ts` 已覆盖等待、Esc 取消和只发送一次。故完整首轮延迟可能在请求发到 server 之前就已发生。
- `SessionStep.attempt` 已记录 `opencode.llm.first_output_ms`，但它从 step 开始计到第一个被归类为 output 的事件；该事件可能是 text、reasoning 或 tool input，不能直接称为首个可见文本 TTFT。
- `publish-llm-event.ts` 以 100 ms 周期合并文本和推理 delta。工具调用事件通过独立事件发布，不经过该 delta 合并器；这段批处理最多解释增量显示的刷新延迟，不能解释插件 readiness、provider 首包延迟或工具执行耗时。
- `experimental.defer_tool_schemas` 仅在显式启用且 schema 估算量超过 `max(2,000 tokens, context window 的 10%)` 时才延迟大部分工具 schema。首次发现工具可能增加一次模型调用；小工具面不应假定有收益。

## 待回答的问题

1. 按发送后到首段可见文本的完整用户等待中，前端 hold、Location 构建、插件 readiness、prompt/context、本机排队、模型传输、provider 首包/生成、事件发布和 UI 各占多少？
2. 冷 Location 的等待是否明显高于同进程 warm Location？慢点来自插件下载/加载/执行、catalog 查询，还是其他启动工作？
3. provider stream 时间中，首个 provider frame/LLM event 花了多久，首文本 delta 到达后又花多久？中继或网络排队是否可从现有 span/代理日志独立识别？
4. 目标工作负载的工具 `ran` → `completed` 是否足以影响用户等待？瓶颈是一个本机工具、外部子进程/服务，还是多个可并行工具的结算关键路径？
5. 对大工具面的会话，deferred schema 是否减少输入 token 和请求时间，收益是否抵消首次 `tool_search` 调用？

## 测量设计

### 计时点与归因

所有 server 内部阶段使用同一单调时钟；浏览器阶段使用浏览器自己的 `performance` 时钟。不要直接相减两台机器的 wall-clock 时间。用 request/session/run 关联 ID 对齐 span 和事件，并且不记录 prompt 正文、附件内容或插件配置值。

| 标记 | 位置 | 要回答的事 |
| --- | --- | --- |
| `C0` Enter/发送按钮按下 | composer | 用户实际开始等待的时间 |
| `C1` composer 开始 hold、hold 解除 | app composer | agent/model catalog 是否挡住发送，挡了多久 |
| `C2` prompt API 发出、响应返回 | client/server 边界 | 测 HTTP 往返；响应时间与 admission/runner 可能重叠，不能当作阶段分界 |
| `S0` Location service lookup 开始、完成 | server Location service map | 这次是新建还是复用 Location，layer build 花多久 |
| `S1` `Plugin.awaitActivation` 开始、结束 | `SessionPrompt.prepare`；必要时记录 runner/context 再次等待 | 冷 readiness 实际挡了多久 |
| `S2` prompt hook、附件/skill 准备、inbox admission 完成 | `SessionPrompt.prepare` / `Session.prompt` | 插件等待之后的 prompt 准备成本 |
| `S3` execution drain 开始、context 准备完成、model request prepare 完成 | `SessionRunner.drain`、`prepareContext`、`SessionModelRequest.prepare` | 本机排队和首个模型请求准备成本 |
| `S4` transport connect/reuse、request send、首个 inbound frame、stream 完成 | WS 或实际 HTTP transport | 连接、发送后等待及 stream 阶段 |
| `S5` 首个 text delta、首个 reasoning delta、首个 tool-input/tool-call 事件、最后一个 provider event | `SessionStep.attempt` / publisher | 首输出类型、首文本、剩余生成分别用了多久 |
| `C3` 前端收到并应用首个非空 text delta | session event consumer/render | 从 server 已发布到用户看到文本的 UI 延迟 |
| `S6` 每个工具的 `ran`、`completed`、所属 step 和同一步并发关系 | durable tool parts | 单工具耗时及真正可并行的关键路径 |

优先复用现有 `Effect.fn`/`Effect.withSpan` 和 session/WebSocket span；CLI 已支持通过 `OTEL_EXPORTER_OTLP_ENDPOINT` 与 `OTEL_EXPORTER_OTLP_HEADERS` 导出 OTLP。先检查现有 trace 能覆盖哪些阶段，只为缺失的边界加短 span/时间属性，不把诊断时间戳写入 durable session event。若 HTTP provider route 缺少发送/首响应阶段，则在实际 HTTP transport 处补测；不能拿 WebSocket `connect`/`send` span 代替 HTTP 请求测量。

把现有 `opencode.llm.first_output_ms` 保留为兼容的“首个模型输出事件”指标，并另外记录首个 text、reasoning、tool input/call 的阶段时间。首文本可见延迟应以非空 text delta 到达前端为准；对照 delta 合并器发布时间和前端应用时间，单独算 100 ms 合并与 UI 处理的贡献。

### 运行矩阵

先用 5 次 pilot 确认采集定义正确，再按下列条件采样。每个 cohort 至少 30 次用于比较中位数和离散度；若要声称 P95 改善，扩到每组至少 100 次。provider 调用有成本时，pilot 后只为出现明显信号的 cohort 扩样，并明确标注样本数。

| cohort | 服务器进程 | Location | 插件状态 | 用途 |
| --- | --- | --- | --- | --- |
| A | warm | 已建立且 readiness settled | 常用配置 | warm 对照，使用新 session |
| B | warm | 新目录/新 Location | 同进程缓存下的常用配置 | 隔离 Location 首次构建成本 |
| C | warm | 新 Location | 含可控慢激活插件的测试配置 | 验证插件等待与首轮延迟的因果关系 |
| D | cold process | 首个 Location | 常用配置 | 量完整进程冷启动；不得与单纯 cold Location 混称 |
| E | warm/cold 配对 | 新 Location | 无外部插件与常用插件配置 | 估计插件配置对等待的影响，保留内建插件行为 |

C cohort 使用隔离 fixture 插件，分别提供 hook、skill/tool 或 model catalog 能力，确认请求在 readiness 前确实不能安全执行。真实 provider 实验不靠人为 sleep 模拟网络；网络/中继数据来自真实 transport span、代理日志或受控直连对照。每次记录 location cold/warm、进程 cold/warm、插件数量区间、provider/model/variant、transport 类型、是否复用连接、输入/缓存/输出 token、重试、工具集合和版本。固定 prompt、模型变体、generation 参数与输出预算；记录输出 token 实际值，不把不同输出量误作等价样本。

如果比较 relay 与 direct，只有在同一 provider、同一模型、同一请求配置且现成网络设置允许时才做；否则把“provider/relay/network 等待”保留为合并类别，不推断成纯网络问题。区分首包时间与后续 token 速率；长 stream 可能主要由输出 token 数和模型吞吐决定。

### 采样和输出

1. 先确认被测 server 正在运行的 backend CLI 确实是本次源码构建，记录 `--version`、commit、staged CLI 哈希、OS、Bun、client 和模型变体。遵守根 `AGENTS.md` 的 installed-backend 验证约定。
2. 保留现有 `session-efficiency.ts --json` 结果，按 session ID 采集 wall、stream、settle、gap、token/cache、step、每工具耗时和 parallel gain。不要用 title 近似筛选而选错会话。
3. 同一 run 同时采集 OTLP trace 与前端 `C0`–`C3` 计时。若 trace 未启用或阶段缺失，先补齐采集，再开始正式对比。
4. 每个 cohort 输出原始匿名 run 表和汇总中位数、范围、样本数；满足样本量后再报告 P95。标明重试、连接复用/回退及失败样本，不静默剔除慢样本。
5. 用因果关键路径归因，不把重叠 span 的时长直接相加；prompt API 响应可能晚于 runner 启动：
   - 前端：`C0 → C2 request dispatch`，单列 catalog hold；API response 另记为 HTTP 往返指标。
   - server admission：Location lookup → inbox admission，拆 Location、plugin wait、prompt preparation。
   - 本机 runner：inbox admission → request ready，拆 drain/context/request prepare；记录和 API response 的重叠。
   - provider/transport：request send → 首个 provider frame/LLM event。
   - 生成与展示：首个 provider output → stream end；其中单列首 text delta、100 ms 合并器和 `C3` UI 延迟。
   - 工具：每工具 `ran → completed` 与同 step 的最长并发路径；另列 step settle 收尾，不把两者混成一个数。

## 判断门槛

以下是本轮用于筛选工作的初始门槛，不是产品 SLO。pilot 后若发现采集精度或典型会话时长不适用，先在报告中说明并调整，再比较数据。

- **插件/Location 冷等待候选**：同类冷请求中 readiness 或 Location 构建可重复地超过 200 ms，且至少占 click → 首个可见文本中位数的 10%。同时确认差异不是前端 catalog hold、server HTTP 往返或冷进程初始化造成的。
- **prompt/context 本机准备候选**：其阶段可重复地超过 200 ms 且占 click → request send 中位数至少 10%；先定位具体调用/钩子，禁止用缩减上下文功能来掩盖无关等待。
- **provider/网络候选**：request send 后到首个 provider event 是 click → 首文本的主要部分时，先比较可观测的 connect、上游/中继排队、首响应和 token 速率。只有拿到独立网络证据才归因网络；否则报告为 provider/transport 等待。
- **工具优化候选**：工具 `ran → completed` 的关键路径在目标 cohort 中达到总 wall 中位数的 10%，或单个可行动的本机工具在重复样本中造成至少 200 ms 的用户等待。若工具结算继续接近 fork.11 的 0.1–0.4 s 且不足 1%，关闭本轮工具优化。
- **增量展示候选**：首 provider 文本已及时到达，但 100 ms delta 合并器和前端处理可测地增加首个可见文本延迟，才单独评估发布间隔。它不作为 provider 慢或工具执行慢的解释。
- **schema 延迟加载候选**：仅挑 schema 估算量确实超过阈值的会话做同任务 A/B；比较输入 token、缓存复用、总模型调用数、发现工具次数和总延迟。工具面小或首次 `tool_search` 抵消收益时，不扩大应用面。

## 按测量结果选择优化

### 若冷 Location / plugin readiness 是主因

1. 保留 `Plugin.awaitActivation` 的语义；先考虑把 Location/catalog readiness 预热前移到用户打开 workspace/Location 时，比较“等待移到前台操作之前”后的总启动成本和首个请求等待。
2. 核实当前 app 是否已在 Location 切换时发起 catalog 请求；若已发起，查清请求为什么仍未在用户发送前完成，避免重复预热。
3. 只在数据证明有效且不会改变 hook 输入顺序时，评估与插件激活并行的独立准备工作。调用 plugin hook、读取插件贡献的模型/agent/skill/tool 前仍必须等 readiness。
4. 验收覆盖慢插件、失败插件、插件提供模型/tool/hook、冷 Location 首次 prompt、Esc 取消/重试只 admission 一次，以及后续配置 reload。已有 app held-send 回归测试应保持通过。

直接删掉 readiness 等待不作为候选：`Plugin.awaitActivation` 的服务注释明确指出，冷 Location 上早到的请求会看到空 registry，可能丢失插件参与的 admission/context/model/tool 行为。任何更细粒度 readiness 拆分必须先证明每个被提前执行的阶段不依赖这些能力。

### 若 provider/网络/生成是主因

先用 transport 和中继数据区分连接建立、复用/回退、代理排队、首响应和生成速率。若首响应前等待占比高且可归因连接或中继，再讨论连接预热/复用或代理路径；若首响应正常而生成时间随输出 token 增长，优先评估模型/provider 和输出预算，不能靠工具调度声称提速。记录缓存读写和请求 token，避免通过破坏稳定前缀换取一次性收益。

### 若工具执行达到门槛

按工具名、调用参数类别、`ran` → `completed`、并发批次和工具内部 I/O 拆分热点。优先处理实际可并行且没有数据依赖的调用，或有重复证据的本机慢路径。`write → shell → edit` 这类依赖链保持顺序；现有 3× grep 结果说明可并行路径已工作，不以串行依赖链的 0.99× 结果为理由引入并发。

### 若大工具 schema 达到门槛

使用现有 `experimental.defer_tool_schemas` 做显式 opt-in A/B，不改默认值。确认 schema token 节省、缓存前缀变化和首次发现工具的额外模型调用都被计入总 wall 与成本。

## 验收与交付

排查完成时提交一份简短实测结果，至少包含：

- 每 cohort 的版本/环境/配置摘要、样本数及 p50/范围；有足够样本时才报 P95。
- click、dispatch、admission、plugin wait、request ready、request send、首 provider event、首 text delta、首 UI 文本、stream end、tool settle 的时间拆分。
- 将 fork.11 报告作为历史参照，并说明 provider、relay、插件和冷/热状态是否可比。
- 明确选中的一个瓶颈分支，以及哪些候选被数据排除；如果阶段不可观测，标为 `not_recorded`，不填 0。
- 若进入实现，先做同配置 A/B，再按分支运行对应的 core/app 回归；行为契约变化同步更新其 topic doc。性能结论必须基于确认运行的是新 backend CLI 的构建。

## 决策与推翻条件

当前选择是“先量完整 click-to-first-visible 链路”。移除插件等待、普遍开启 schema 延迟、缩短 100 ms 批处理和优化工具执行都暂不选；前三者可能改变请求/界面/工具可用语义，工具优化则没有 fork.11 数据支持。

以下结果会推翻本计划中的优先级判断：

- 冷请求的 plugin/Location wait 小于门槛，而首 provider event 或模型生成占据主要等待：转向 provider/transport 分析。
- composer catalog hold 已在请求发出前消失，且 server plugin wait 不显著：不做 plugin 预热改动。
- 真实目标 cohort 的工具关键路径达到工具门槛：改为工具专项，不再以历史 0.1 s 代替当前实测。
- span 阶段和 durable 时间无法对齐，或某些路径没有首包/首文本时间：暂停归因，先修正采集定义。

## 相关实现

- `script/session-efficiency.ts`
- `doc/research/性能对比报告-fork11.md`
- `packages/core/src/session/prompt.ts` `SessionPrompt.prepare`
- `packages/core/src/session/session.ts` `Session.prompt`
- `packages/core/src/plugin/service.ts` `Plugin.awaitActivation`
- `packages/core/src/plugin/supervisor.ts` `PluginSupervisor.activate`
- `packages/core/src/location-services.ts` `buildLocationServiceMap`
- `packages/core/src/session/runner/llm.ts` `SessionRunner.drain`、`prepareContext`
- `packages/core/src/session/runner/step.ts` `SessionStep.attempt`
- `packages/core/src/session/runner/publish-llm-event.ts` `createLLMEventPublisher`
- `packages/core/src/session/model-request.ts` `SessionModelRequest.prepare`
- `packages/core/src/session/model-transport.ts` `SessionModelTransport.connect`、`SessionModelTransport.send`
- `packages/core/src/session/tool-surface.ts` `SessionToolSurface.plan`
- `packages/app/src/composer/machine.ts` `submit`
- `packages/app/e2e/regression/composer.spec.ts` held-send 回归
- `doc/context-economics.md` 工具 schema surface 说明
- `specs/v2/catalog-config-plugin-lifecycle.md` 是历史决策记录；核对当前行为以现行 Core 实现为准。

## 执行记录（本轮）

本轮只做计划允许的第一步：补齐缺失的采集边界，并用确定性 trace 断言验证。没有改运行时行为，也没有开始 cohort 采样。

### 已补齐的计时边界

| 计划标记 | 新增 span / 属性 | 位置 |
| --- | --- | --- |
| `S0` | `Location.build`，带 `location.directory`、`location.workspace_id`；缓存命中不产生 span，故 span 存在即冷构建 | `packages/core/src/location-services.ts` `buildLocationServiceMap` |
| `S1` | `SessionPrompt.awaitPluginActivation` | `packages/core/src/session/prompt.ts` `SessionPrompt.prepare` |
| `S4` | `AI.http.execute`，带 `http.response.status_code`；计到响应头为止，不含 body 流 | `packages/ai/src/route/executor.ts` |
| `S5` | `opencode.llm.first_text_ms`、`opencode.llm.first_reasoning_ms`、`opencode.llm.first_tool_call_ms`；`opencode.llm.first_output_ms` 保留原义 | `packages/core/src/session/runner/step.ts` `SessionStep.attempt` |

已有、无需改动的边界：`SessionPrompt.prepare`、`SessionInbox.admit`、`SessionRunner.drain`、`SessionRunner.prepareContext`、`SessionModelRequest.prepare`、`SessionStep.attempt`、`Tool.execute`，以及 `SessionModelTransport.connect` / `SessionModelTransport.send`。边界与决策写在 `doc/observability.md`。

### 验证

- `packages/core/test/session-runner-recorded.test.ts`：在 cassette 驱动的真实请求路径上断言 `first_text_ms` 为数字、`first_reasoning_ms` / `first_tool_call_ms` 缺席、`AI.http.execute` 的 `http.response.status_code` 为 200、`SessionPrompt.awaitPluginActivation` 存在。
- `packages/core/test/location-build-span.test.ts`（新增）：同一 Location 取两次只产生一个 `Location.build`，且带目录与 `location.workspace_id`；构建与复用在同一个测试里对照。

### 仍未完成（阻塞项）

- cohort A–E 采样缺两个前置条件：被测服务当前安装的是 `2.2.5-fork.4`，不是本次源码构建；导出 span 需要 OTLP collector 端点，本机没有配置。
- `C0`–`C3` 是浏览器阶段（composer catalog hold、首文本上屏）。app 侧目前没有任何 `performance` 采集，本轮未实现，计划中这部分仍是 `not_recorded`。
- `first_tool_call_ms` / `first_reasoning_ms` 只有代码路径与「缺失即未发生」的反向断言；仓库只有一条纯文本 cassette，工具调用/reasoning 的正向断言需要真实 provider 录制。

因此判断门槛（插件/Location、provider、工具、增量展示、schema）仍未获得数据，本轮不改默认行为，也不选择优化分支。
