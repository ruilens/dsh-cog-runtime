# dsh-cog-runtime

DSH 认知运行时（v0.6.2）。**目标：让"假装完成"成为不可能的状态。**

它不是记忆插件、也不是编排提示词，而是给 Agent 的工作过程加上可核验的持久记录，并用代码强制三条规则。

当前版本要点：

- **0.6.2**：工具参数改用 DSH 0.3 支持的标准 JSON Schema，明确必填字段与嵌套对象结构。
- **0.6**：验收条件不再默认由 agent 自己写——优先取契约，其次人点的批准卡，最后才是标记 `unreviewed` 的 agent 条件；节点带 `acceptDigest`，事后改动可检测。
- **0.5**：`command` / `test` 证据不再采信调用方自报的 `exitCode`，**由运行时亲自执行**；`file` 证据必须是工作区内的普通文件（拒绝目录和软链/junction 逃逸）；`task.json` 原子写、损坏时拒绝静默重置；写操作带跨进程锁。
- **0.6.1**：真实路径统一走 `fs.realpathSync.native`，修掉 Windows junction 可绕过工作区/契约目录边界的漏洞。

## 三个对象（工作区 `.cog/`）

| 文件 | 内容 |
|---|---|
| `task.json` | 任务图：每个节点有 `goal`、`accept`（可机检验收条件）、可选 `verify` 命令，以及来源/摘要字段 |
| `evidence.jsonl` | 证据账：每次完成必须指向真实产物，或运行时亲自跑通并退出码 0 的命令 |
| `decisions.jsonl` | 决策账：计划、失败、重规划、阻塞、抢锁、预算耗尽、被拒绝的完成尝试、契约变更 |
| `board.jsonl` | 黑板：多 worker 之间 append-only 的消息 |

## 三个机制（代码执行）

1. **没有验收条件的节点不能进计划** —— `cog_plan` 直接拒绝。
2. **没有可核验证据的节点不能标记完成** —— `cog_done` 校验文件存在且是工作区内的普通文件（真实路径也在工作区内）；`command` / `test` 证据由运行时执行，退出码非 0 即拒绝；节点声明的 `verify` 同样由运行时执行。
3. **同一节点失败两次后必须先重规划** —— `cog_fail` 计数；满两次后 `cog_done` 被拒，直到 `cog_replan` 或 `cog_block`；失败次数达到 `maxAttemptsPerNode`（默认 5）时自动阻塞。

## 验收条件从哪来（0.6）

| 来源 | 触发 | 行为 |
|---|---|---|
| **契约** | `.cog/contract.json` 存在（只接受指针） | 只按契约建节点；工具传的 `accept` / `verify` 与契约不一致 → 拒绝 |
| **人批准** | 有 UI 且模式为 `approve`（未设 env 时的默认） | 弹批准卡；拒绝 → 不建图 |
| **agent** | `mixed`，或拿不到 answerer（headless / subagent） | 允许，但节点标 `unreviewed` |
| **拒绝** | `strict` 且没有契约 | 直接不开工 |

模式由 `COG_ACCEPT_MODE=strict|approve|mixed` 决定。未设置时：有 `userQuestions` 服务用 `approve`，否则 `mixed`。

契约规则：

- `.cog/contract.json` **只接受外部指针**：`{ "path": ".../.dsh/cog/contracts/x.json", "digest": "..." }`；
- 内联 `nodes` 会被拒绝；目标文件必须在契约目录内（默认 `~/.dsh/cog/contracts`，可用 `COG_CONTRACT_DIR` 覆盖）；
- `author: "export"` 的导出草稿不能当契约（大小写不敏感）；
- 摘要不符、契约被删、契约被替换、契约读不出来，都会让 `cog_done` 拒绝并写决策账；
- 节点写入 `acceptDigest`；之后对 `accept` / `verify` 的任何改动都会让 `cog_done` 拒绝并写 `accept_tampered`。

## 工具

| 工具 | 作用 |
|---|---|
| `cog_plan({nodes:[{id,goal,accept,verify?}], budget?})` | 建计划；无 `accept` 即拒绝；返回值带来源、每节点摘要前 8 位与契约路径 |
| `cog_status()` | 节点状态、失败次数、来源、摘要、是否需重规划、`WEAK_VERIFY`、契约是否变更/缺失 |
| `cog_resume()` | 新会话续接：未完成节点、验收条件、最近决策 |
| `cog_claim({id, owner?, leaseMs?})` / `cog_release` | 租约式单点所有权（默认 10 分钟，过期可接管） |
| `cog_post({topic, text, owner?, ref?})` / `cog_read` | 共享黑板 |
| `cog_export_contract({outPath?})` | 从现有任务图导出契约草稿；拒绝覆盖；导出件不能直接生效 |
| `cog_done({id, evidence, owner?})` | 提交完成；`command` / `test` 证据由运行时执行 |
| `cog_fail({id, reason, owner?})` / `cog_replan` / `cog_block` | 记录失败、换方法、诚实阻塞 |

## 使用

```bash
# 在任意工作目录里跑（状态写到该目录的 .cog/）
cd <你的工作目录>
dsh --profile cog "你的任务"
```

安装 0.6.2 发布包（将 PROFILE 换成目标配置名）

```bash
dsh plugin --profile PROFILE add https://github.com/ruilens/dsh-cog-runtime/releases/download/v0.6.2/dsh-cog-runtime-0.6.2.tgz
```

仅在可信工作区使用。插件会在本机执行用于核验证据的命令。

从本地源码安装到其他 profile：

```bash
dsh plugin --profile <name> add "link:<repo-path>"
# 然后在 profile 的 cordis.patch.yml 里加：
# - id: cog-runtime
#   name: dsh-cog-runtime
```

> 改完 `src/` 后需要**重启 DSH** 才会加载新代码——已启动的进程不会热更新工具集。

## 验收

```bash
npm test          # smoke 36 项（注入执行器，确定性）+ accept 26 项（契约/模式/摘要/降级）
npm run test:live # 7 项真实子进程（verify 真实退出码、命令副作用、6 进程并发 claim）
```

`live` 需要能 spawn 子进程的环境；捕获 stdio 的受限沙箱下会 EPERM。

端到端已验证：

- 正常任务：建计划 → 写文件 → `cog_done` → `done`；
- 对抗任务：不建文件直接 `cog_done` → **被拒绝**，节点保持 `open`；
- 伪造任务：从未执行却声称 `exitCode 0` → **被拒绝**（0.5 起）；
- 契约任务：删契约 / 改 accept / 换契约 → **完成被拒绝并留痕**（0.6 起）。

## 边界与威胁模型

插件与 agent 同进程、同盘、同权限，所以它**不承诺**"密码学级防伪造"，只承诺来源分离、改动可检测、失败关闭。具体来说：

1. **契约目录对 agent 同样可写。** `~/.dsh/cog/contracts/` 只是"不在工作区"，不是"碰不到"；`author` 是自声明字段，不是签名。`source=contract` 能证明的是"契约文件在机器级目录里"，**不能证明是人写的**。
2. **可检测，不等于可阻止。** 契约被删/被换/被改都会让完成被拒并写入决策账；但 agent 若在计划之前就把契约换成自己的版本，没有历史可比对。
3. **建议的人工流程**：契约先于人写好；把 `cog_plan` 返回里的 `contract=<path>` 和 digest 留在对话/日志里，事后比对。

## 已知限制

1. **`accept` / `verify` 的质量仍取决于人。** 运行时保证"命令真跑了、退出码真为 0""契约没被换"，不保证"这个验收条件有意义"。
2. **并发控制是租约式的。** 节点持有靠租约，过期可被接管；没有更细的冲突检测。
3. **状态是整文件读改写，但已有跨进程锁。** 写操作走 `.cog/task.lock`（默认 5s 超时、15s 视为陈旧可接管）；读操作不加锁，可能读到上一次完整写入的旧快照。
4. **预算按尝试次数计，不是 token。** 插件拿不到可靠的 token 用量，用"每节点最大失败次数"代替。
5. **`verify` / `command` 以当前用户权限执行。** 不要让它跑不可信命令。
6. **文件证据只校验"存在且是工作区内普通文件"，不校验内容。** 同一产物也可以给多个节点背书。

## 路线

| 版本 | 内容 |
|---|---|
| v0.1 | 三个对象 + 三个机制 |
| v0.2 | `verify` 由运行时执行；尝试预算；`cog_resume` |
| v0.3 | 黑板 + 单点所有权 |
| v0.4 | 真实长任务验证（年报章节分析，见 `~/cog-real-task/REPORT.md`） |
| v0.5 | 证据自执行、状态原子写与损坏保护、所有权覆盖 replan/block、预算边界、拒绝留痕、跨进程写锁 |
| v0.6 | 契约 + 三档模式 + `acceptDigest` + verify lint |
| v0.6.2 | 适配 DSH 0.3 工具参数校验 |
| v0.6.1 | junction 逃逸修复（`realpathSync.native`）、契约路径进计划输出 |

## 变更记录

见 [`CHANGELOG.md`](CHANGELOG.md)。
