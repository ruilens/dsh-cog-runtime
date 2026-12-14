# Changelog

## 0.6.2 — 2026-12-15

- 使用标准 JSON Schema 声明工具参数、必填字段和嵌套对象，适配 DSH 0.3 的工具参数校验。
- 验收测试使用原生真实路径与运行时返回的契约路径比对。

## 0.6.1 — 2026-11-25

收尾版：补上一个 Windows 特有的边界漏洞，并把元数据/文档/CI 补齐。

### 修复

- **junction 逃逸**：`insideReal`（证据文件）与 `readContract`（契约目录）都用了 `fs.realpathSync`，而 Windows 上该函数**不解析 junction**（只解析符号链接），`fs.realpathSync.native` 才解析。结果是工作区里一个 junction 指向外部目录时，外部文件可被当作工作区内证据；契约目录同理。现在两处统一走 `realPath()`（`.native` 优先，旧 Node 回退），并以实测确认修复。
- **`dsh.plugin.json` 版本落后**：0.6.0 时仍写 0.5.1，与 `package.json` 不一致。

### 改进

- `cog_plan` 的返回文本带 `contract=<path>`，与每节点 digest 一起进会话记录，便于事后核对"这份图是在哪份契约下建的"。

### 测试

- `smoke` 35 → 36：新增 junction 证据逃逸用例（平台不支持 junction 时自动跳过）。
- `accept` 24 → 26：新增契约目录内 junction 逃逸、以及"plan 输出与 status 都带契约路径"。
- 新增 `.github/workflows/ci.yml`：ubuntu + windows / node 24 跑 smoke + accept + live（零依赖，无需 install）。

## 0.6.0 — 2026-11-25

验收条件的作者权从 agent 手里拿走（方案 2，修订版）。

### 新增

- **契约模式**：`.cog/contract.json` 可直接含 `nodes`，也可写成 `{path, digest}` 指向机器级目录（`~/.dsh/cog/contracts/`）里的契约。契约存在时，`cog_plan` 只按契约建节点；工具参数里的 `accept` 与契约不一致直接拒绝。
- **三档模式**：`COG_ACCEPT_MODE=approve|mixed|strict`。未设置时：有 `userQuestions`（desktop/web）用 `approve`，否则 `mixed`。`approve` 会弹批准卡；拿不到 answerer（headless/subagent）自动降级到 `mixed`；`strict` 无契约直接拒绝开工。
- **摘要与篡改检测**：节点写入 `acceptDigest`（sha256，NFC/LF/trim/固定键序）。`cog_done` 前重算，不一致则拒绝并写 `accept_tampered`；契约改动写 `contract_changed`。
- **verify 质量 lint**：拒绝 `true`、`exit 0`、`node -e "process.exit(0)"`、无脚本路径的解释器命令。脚本存在性不在 plan 时检查，由 done 时的真实执行验证。
- **`cog_export_contract`**：从现有任务图导出契约草稿，拒绝覆盖已有文件。
- **状态展示**：`cog_status` 显示 `source=`、`digest=`、`unreviewed`、`WEAK_VERIFY` 与契约是否变更。
- v2 状态自动迁移为 v3：旧节点标 `acceptSource:"agent"` + `unreviewed:true`。

### 对抗评审修复（同版）

- **P0-1 按错误码降级**：DSH 的 `HarnessError` 用 `code` 路由，消息里不含码名。`approve` 路径改为读 `e.code`：`NO_PROVIDER` / `DELEGATED_CALLER` / `CALLER_NOT_LIVE` 降级到 `mixed`，`ASK_ABORTED` 原样抛出。此前 headless 和 subagent 下 `cog_plan` 会直接失败。
- **P0-2 契约消失检测**：`state.contractDigest` 存在但契约读不到（文件删除/指针删除/摘要不符）时，`cog_done` 拒绝并写 `contract_missing` / `contract_error`，`cog_status` 显示 `CONTRACT MISSING`。此前"契约被删"与"本来没契约"不可区分。
- **P1 契约必须是外部指针**：`.cog/contract.json` 只接受 `{path, digest}`，内联 `nodes` 直接拒绝；目标文件必须在 `COG_CONTRACT_DIR`（默认 `~/.dsh/cog/contracts`）内；`author: "export"` 的导出草稿不能当契约。堵住"agent 自己写契约"和"导出草稿洗白"。
- **次要**：契约模式下工具传的 `verify` 与契约不一致也会报错（此前只查 accept）；`contractPath` 写入 state 并在 status 展示；lint 不再误杀 `make` / `npm t` 这类短命令。
- 测试：accept 13 → 24 项，覆盖批准通过/拒绝、`NO_PROVIDER`/`DELEGATED_CALLER` 降级、`ASK_ABORTED` 不降级、契约删除、外部路径、导出洗白、verify 冲突。

### 未实现（有意）

- **`cog_reload_contract` 暂不提供**：契约变更后必须重新建计划。不给 agent 一个"重新接受"的自由工具，避免把刚拿走的权力换一种方式还回去。需要人工批准的重载留给下一版。

### 测试

- 新增 `test/accept.mjs`：13 项（契约来源、摘要、三档模式、篡改检测、导出、状态）。
- `npm test` = smoke 35 + accept 13；`npm run test:live` 7 项。
- 测试夹具改用真实脚本文件，配合新的 verify lint。

## 0.5.1 — 2026-11-24

Dogfood 实测发现的两个问题。

### 新增

- **被拒绝的完成尝试进决策账**：`cog_done` 因证据不成立被拒时，往 `decisions.jsonl` 追加 `{action:"rejected", node, reason}`。此前伪造尝试在账本里毫无痕迹，事后无法审计"谁试过蒙过去"。
- **状态写加跨进程锁**（`.cog/task.lock`，`O_EXCL`）：所有写操作（plan/done/fail/replan/block/claim/release）串行化。此前 `task.json` 是整文件读改写，两个进程同时写会互相覆盖（丢节点状态）。锁超时（默认 5s）抛错而不是硬等；锁文件超过 15s 未更新视为进程已崩，可接管。可用 `COG_LOCK_TIMEOUT_MS` / `COG_LOCK_STALE_MS` 调整。

### 测试

- `smoke` 31 → 35 项：拒绝留痕、锁不残留、锁被占用时快速失败、陈旧锁接管。
- `live` 6 → 7 项：六个进程并发 claim，验证不丢更新。

## 0.5.0 — 2026-11-24

此前 `package.json` 停留在 0.1.0，但代码里已经有 v0.2（verify 真执行、预算、resume）与 v0.3（黑板、所有权）。这一版把版本号对齐，并修掉一批"能靠声称完成"的口子。

### 修复

- **`command` / `test` 证据由运行时亲自执行**：此前只检查调用方自报的 `exitCode`，agent 从未运行命令也能通过（`{type:'command', ref:'npm test', exitCode:0}` 直接完成）。现在运行时会执行 `ref`，退出码非 0 即拒绝，输出尾部写进 `evidence.jsonl` 的 `note`。
- **`file` 证据必须是普通文件**：此前 `fs.existsSync` 对目录也返回真，`ref: 'out'` 可以拿空目录当产物。
- **拒绝软链逃逸**：证据文件现在同时校验 `realpath` 仍在工作区内，工作区里指向外部的软链不再能当产物。
- **`task.json` 损坏不再静默重置**：此前 JSON 解析失败被 `catch` 吞掉，`cog_status` 说"no plan yet"，`cog_plan` 直接覆盖旧图（数据丢失）。现在区分 `ENOENT` 与损坏，损坏时抛错并保持原文件不动。
- **`task.json` 原子写**：先写临时文件再 `rename`，避免写到一半崩掉留下截断状态。
- **`cog_replan` / `cog_block` 校验所有权**：此前任何 worker 都能改/阻塞别人持有的节点，单点所有权只覆盖 `done` / `fail`。
- **尝试预算边界**：`failures > max` 改为 `>=`，`maxAttemptsPerNode: 1` 时第一次失败即阻塞，不再多给一次尝试。
- **子进程错误分类**：`EPERM` / `ENOENT` / `ETIMEDOUT` 这类"根本起不来"的情况不再被说成"退出码 ?"，改为 `could not start (CODE)`，与"跑起来但退出非 0"分开。

### 测试

- `test/smoke.mjs`：20 → 31 项，新增对抗回归（伪造命令证据、目录当证据、状态损坏、越权 replan/block、预算边界、原子写、账本内容）。命令执行改为可注入执行器（`_internal.setExec`），不再依赖本机 PATH 与子进程。
- 新增 `test/live.mjs`：6 项真实子进程验收（verify 通过/失败的真实退出码、命令副作用、cwd、输出捕获）。
- `package.json` 新增 `npm test` / `npm run test:live`。

### 行为变更（升级注意）

- 现有的 `command` / `test` 证据会**真的被执行**：写在证据里的命令必须是可重放的（别写成 `运行了一下脚本"这种描述，也别写有破坏性副作用的命令）。
- `maxAttemptsPerNode: N` 现在表示"最多失败 N 次"，第 N 次失败即阻塞。
- 节点被 `cog_claim` 持有后，`cog_replan` / `cog_block` 必须传 `owner`（与 `cog_done` / `cog_fail` 一致），否则会被所有权检查拒绝。

## 未发布

- 0.1.0 – 0.4：任务图、证据账、决策账、`verify`、预算、`cog_resume`、黑板、单点所有权、真实长任务验证（版本号未同步，见上）。
