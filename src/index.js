// dsh-cog-runtime — v0.5 认知运行时（单 agent）
//
// 三个持久对象（工作区 .cog/）：
//   task.json       任务图：节点必带可机检验收条件，可选 verify 命令
//   evidence.jsonl  证据账：完成必须指向真实产物或运行时亲自跑通的命令
//   decisions.jsonl 决策账：计划、失败、重规划、阻塞
//   board.jsonl     黑板：多 worker 的 append-only 消息
//
// 三个强制机制（代码执行，不靠提示词）：
//   1. 没有验收条件的节点不能进计划
//   2. 没有可核验证据的节点不能完成；command/test 证据由运行时自己执行，不采信调用方自报的 exitCode
//   3. 同一节点失败两次后必须先重规划；尝试预算用完自动阻塞
//
// 0.5.0：command/test 证据真执行；file 证据要求真实普通文件且拒绝软链逃逸；
//        task.json 原子写、损坏时拒绝静默重置；replan/block 也校验所有权；预算边界改为 >=。
// 0.5.1：被拒绝的完成尝试写入决策账；状态写加跨进程锁，读改写不再互相覆盖。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execSync } from 'node:child_process'

export const name = 'dsh-cog-runtime'
export const inject = ['tools']

const DIR = '.cog'
const TASK = 'task.json'
const EVID = 'evidence.jsonl'
const DECI = 'decisions.jsonl'
const BOARD = 'board.jsonl'
const DEFAULT_MAX_ATTEMPTS = 5
const DEFAULT_LEASE_MS = 10 * 60 * 1000
const VERIFY_TIMEOUT_MS = Number(process.env.COG_VERIFY_TIMEOUT_MS) || 300_000
const LOCK = 'task.lock'
const CONTRACT = 'contract.json'
const CONTRACT_DIR = path.join(os.homedir(), '.dsh', 'cog', 'contracts')
const contractDir = () => path.resolve(process.env.COG_CONTRACT_DIR || CONTRACT_DIR)
const lockTimeoutMs = () => Number(process.env.COG_LOCK_TIMEOUT_MS) || 5_000
const lockStaleMs = () => Number(process.env.COG_LOCK_STALE_MS) || 15_000

const now = () => new Date().toISOString()
const dirOf = cwd => path.join(cwd, DIR)
const taskPath = cwd => path.join(dirOf(cwd), TASK)
const evidPath = cwd => path.join(dirOf(cwd), EVID)
const deciPath = cwd => path.join(dirOf(cwd), DECI)
const boardPath = cwd => path.join(dirOf(cwd), BOARD)

// ---------------- 存储 ----------------

function readState(cwd) {
  const file = taskPath(cwd)
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (e) {
    if (e && e.code === 'ENOENT') return null
    throw new Error(`cog: cannot read ${DIR}/${TASK} (${e?.code || e?.message || e})`)
  }
  let state
  try {
    state = JSON.parse(raw)
  } catch {
    throw new Error(
      `cog: ${DIR}/${TASK} is corrupt (invalid JSON) — refusing to reset the task graph. `
      + `Repair it, or move ${DIR}/${TASK} aside to start over.`,
    )
  }
  if (!state || !Array.isArray(state.nodes)) {
    throw new Error(`cog: ${DIR}/${TASK} is corrupt (missing "nodes" array) — refusing to reset the task graph`)
  }
  return state
}

/** 原子写：先落临时文件再 rename，避免写到一半崩掉留下截断的 task.json。 */
function writeState(cwd, state) {
  fs.mkdirSync(dirOf(cwd), { recursive: true })
  const target = taskPath(cwd)
  const tmp = `${target}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2))
  fs.renameSync(tmp, target)
}

function appendLine(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.appendFileSync(file, JSON.stringify(obj) + '\n')
}

function loadState(cwd) {
  const s = readState(cwd)
  if (!s) throw new Error('cog: no plan yet — call cog_plan first')
  return s
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * 状态写锁（跨进程）：task.json 是整文件读改写，两个进程同时写会互相覆盖。
 * 用 O_EXCL 建锁文件；超时抛错而不是硬等；锁文件过旧视为进程已崩，可接管。
 */
function withLock(cwd, fn) {
  fs.mkdirSync(dirOf(cwd), { recursive: true })
  const lock = path.join(dirOf(cwd), LOCK)
  const started = Date.now()
  for (;;) {
    try {
      const fd = fs.openSync(lock, 'wx')
      try { fs.writeSync(fd, String(process.pid)) } finally { fs.closeSync(fd) }
      break
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
      try {
        const st = fs.statSync(lock)
        if (Date.now() - st.mtimeMs > lockStaleMs()) {
          fs.rmSync(lock, { force: true })
          continue
        }
      } catch {}
      if (Date.now() - started >= lockTimeoutMs()) {
        throw new Error(
          `cog: another process is writing ${DIR}/${TASK} (lock ${DIR}/${LOCK}). Retry after it finishes.`,
        )
      }
      sleepSync(25)
    }
  }
  try {
    return fn()
  } finally {
    try { fs.rmSync(lock, { force: true }) } catch {}
  }
}

function findNode(state, id) {
  const n = state.nodes.find(x => x.id === id)
  if (!n) throw new Error(`cog: unknown node ${id}`)
  return n
}

function summary(state) {
  const by = { open: 0, done: 0, blocked: 0 }
  for (const n of state.nodes) by[n.status] = (by[n.status] || 0) + 1
  return { total: state.nodes.length, ...by }
}

// ---------------- 证据与校验 ----------------

/**
 * 统一取真实路径。Windows 上 `fs.realpathSync` 不解析 junction（符号链接才解析），
 * `fs.realpathSync.native` 走 GetFinalPathNameByHandle，junction 也会解析。逃逸检查必须用它。
 */
const realPath = p => (typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native : fs.realpathSync)(p)

function inside(cwd, p) {
  const abs = path.resolve(cwd, p)
  const root = path.resolve(cwd)
  const rel = path.relative(root, abs)
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel)
}

/** 真实路径也必须落在工作区内，拦住软链 / junction 指向外部的证据。 */
function insideReal(cwd, abs) {
  let realAbs, realRoot
  try {
    realAbs = realPath(abs)
    realRoot = realPath(cwd)
  } catch {
    return true // 解析失败交给后面的 stat 报"不存在"
  }
  const rel = path.relative(realRoot, realAbs)
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel)
}

/**
 * 命令执行接缝：默认真跑（见 realExec），测试可用 setExec 注入桩。
 * 注入函数签名 (cmd, cwd) => { status, stdout, stderr }；status 非 0 视为失败。
 */
let execImpl = null
export function setExec(fn) {
  execImpl = typeof fn === 'function' ? fn : null
}

function realExec(cwd, cmd, timeoutMs) {
  return execSync(cmd, {
    cwd,
    timeout: timeoutMs,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: true,
  })
}

/**
 * 跑一条命令并归一化成败。子进程错误的两种性质分开报：
 * 起不来（EPERM/ENOENT/ETIMEDOUT，有 e.code）≠ 跑起来但退出码非 0。
 */
function execChecked(cwd, cmd, label) {
  let stdout = ''
  try {
    if (execImpl) {
      const r = execImpl(cmd, cwd) || {}
      const status = Number(r.status ?? 0)
      stdout = String(r.stdout || '')
      if (status !== 0) {
        const err = new Error('nonzero exit')
        err.status = status
        err.stdout = r.stdout
        err.stderr = r.stderr
        throw err
      }
      return { stdout }
    }
    stdout = String(realExec(cwd, cmd, VERIFY_TIMEOUT_MS) || '')
    return { stdout }
  } catch (e) {
    const tail = String((e.stdout || '') + (e.stderr || '')).slice(-800)
    const spawnCode = typeof e.code === 'string' ? e.code : null
    if (spawnCode) {
      throw new Error(`${label} could not start (${spawnCode}): ${cmd}${tail ? `\n${tail}` : ''}`)
    }
    throw new Error(`${label} failed (exit ${e.status ?? '?'}): ${cmd}${tail ? `\n${tail}` : ''}`)
  }
}

function checkEvidence(cwd, ev) {
  if (!ev || typeof ev !== 'object') throw new Error('cog_done: evidence items must be objects')
  const type = String(ev.type || '')
  if (!['file', 'command', 'test'].includes(type)) {
    throw new Error(`cog_done: evidence.type must be file|command|test, got "${type}"`)
  }
  const ref = String(ev.ref || '').trim()
  if (!ref) throw new Error('cog_done: evidence.ref is required')
  const note = String(ev.note || '')

  if (type === 'file') {
    if (!inside(cwd, ref)) throw new Error(`cog_done: file evidence must be inside the workspace: ${ref}`)
    const abs = path.resolve(cwd, ref)
    let st
    try {
      st = fs.statSync(abs)
    } catch {
      throw new Error(`cog_done: evidence file does not exist: ${ref}`)
    }
    if (!st.isFile()) {
      throw new Error(`cog_done: evidence must be a regular file, not a directory: ${ref}`)
    }
    if (!insideReal(cwd, abs)) {
      throw new Error(`cog_done: evidence resolves outside the workspace (symlink): ${ref}`)
    }
    return { type, ref, exitCode: 0, note }
  }

  // command / test：不采信调用方自报的 exitCode，由运行时自己跑一遍。
  if (ev.exitCode !== undefined && Number(ev.exitCode) !== 0) {
    throw new Error(`cog_done: ${type} evidence requires exitCode 0, got ${ev.exitCode}`)
  }
  const { stdout } = execChecked(cwd, ref, `cog_done: ${type} evidence`)
  return { type, ref, exitCode: 0, note: note || stdout.slice(-500) }
}

/** 运行时自己执行节点的 verify 命令，退出码非 0 即拒绝。 */
function runVerify(cwd, node) {
  const cmd = String(node.verify || '').trim()
  if (!cmd) return null
  const { stdout } = execChecked(cwd, cmd, 'cog_done: verify command')
  return { type: 'verify', ref: cmd, exitCode: 0, note: stdout.slice(-500) }
}

// ---------------- 核心操作 ----------------

export function cogPlan(cwd, nodes, budget, meta) {
  return withLock(cwd, () => cogPlanLocked(cwd, nodes, budget, meta))
}

function cogPlanLocked(cwd, nodes, budget, meta = {}) {
  if (!Array.isArray(nodes) || nodes.length === 0) {
    throw new Error('cog_plan: nodes must be a non-empty array')
  }
  const state = readState(cwd) || { version: 3, createdAt: now(), nodes: [] }
  if ((state.version || 2) < 3) {
    for (const n of state.nodes) {
      if (!n.acceptSource) n.acceptSource = 'agent'
      if (n.unreviewed === undefined) n.unreviewed = true
      if (!n.acceptDigest) n.acceptDigest = digestOfNode(n)
    }
    state.version = 3
  }
  const source = meta.source || 'agent'
  const unreviewed = meta.unreviewed !== undefined ? !!meta.unreviewed : source === 'agent'
  if (meta.contractDigest) state.contractDigest = meta.contractDigest
  if (meta.contractPath) state.contractPath = meta.contractPath
  if (Number(budget?.maxAttemptsPerNode) > 0) {
    state.budget = { maxAttemptsPerNode: Number(budget.maxAttemptsPerNode) }
  } else if (!state.budget) {
    state.budget = { maxAttemptsPerNode: DEFAULT_MAX_ATTEMPTS }
  }
  const added = []
  for (const raw of nodes) {
    const id = String(raw?.id || '').trim()
    const goal = String(raw?.goal || '').trim()
    const accept = String(raw?.accept || '').trim()
    const verify = String(raw?.verify || '').trim()
    if (!id) throw new Error('cog_plan: every node needs an id')
    if (!goal) throw new Error(`cog_plan: node ${id} needs a goal`)
    if (!accept) {
      throw new Error(`cog_plan: node ${id} has no acceptance criterion — refused (a node must be checkable)`)
    }
    const lint = lintVerify(cwd, verify)
    if (source === 'agent' && !lint.ok) {
      throw new Error(`cog_plan: node ${id} verify rejected — ${lint.reason}`)
    }
    if (state.nodes.some(n => n.id === id)) throw new Error(`cog_plan: duplicate node ${id}`)
    state.nodes.push({
      id, goal, accept, verify,
      acceptSource: source,
      acceptDigest: digestOfNode({ id, goal, accept, verify }),
      approvedAt: meta.approvedAt || null,
      approvedBy: source === 'human' ? 'human' : null,
      unreviewed,
      weakVerify: !lint.ok || lint.weak,
      status: 'open',
      owner: null,
      failures: 0,
      strategyChangeRequired: false,
      replans: 0,
      evidence: [],
      createdAt: now(),
    })
    added.push(id)
  }
  writeState(cwd, state)
  appendLine(deciPath(cwd), { at: now(), action: source === 'contract' ? 'plan_contract' : source === 'human' ? 'plan_approved' : 'plan_agent', nodes: added, budget: state.budget })
  const digests = added.map(id => `${id}:${state.nodes.find(n => n.id === id).acceptDigest.slice(0, 8)}`).join(' ')
  const contractNote = meta.contractPath ? ` | contract=${meta.contractPath}` : ''
  return `planned ${added.length} node(s): ${added.join(', ')} | source=${source} | ${digests}${contractNote} | ${JSON.stringify(summary(state))}`
}

export function cogStatus(cwd) {
  const state = readState(cwd)
  if (!state) return 'no plan yet — call cog_plan first'
  const lines = state.nodes.map(n => {
    const src = n.acceptSource || 'agent'
    const dig = (n.acceptDigest || digestOfNode(n)).slice(0, 8)
    return `${n.id} [${n.status}] owner=${n.owner || '-'} failures=${n.failures}`
      + `${n.strategyChangeRequired ? ' REPLAN_REQUIRED' : ''}`
      + `${n.verify ? ' verify=yes' : ' verify=no'}${n.weakVerify ? ' WEAK_VERIFY' : ''}`
      + ` source=${src}${n.unreviewed ? '(unreviewed)' : ''} digest=${dig} — ${n.goal}`
  })
  const extra = []
  try {
    const c = readContract(cwd)
    if (!c && state.contractDigest) {
      extra.push(`CONTRACT MISSING — completion is refused (expected ${state.contractDigest.slice(0, 8)}${state.contractPath ? ` at ${state.contractPath}` : ''})`)
    } else if (c && state.contractDigest && c.digest !== state.contractDigest) {
      extra.push(`CONTRACT CHANGED (was ${state.contractDigest.slice(0, 8)}, now ${c.digest.slice(0, 8)}) — completion is refused until re-planned`)
    } else if (c) {
      extra.push(`contract ok (${c.digest.slice(0, 8)})`)
    }
  } catch (e) {
    extra.push(`CONTRACT ERROR: ${e?.message || e}`)
  }
  return [JSON.stringify(summary(state)) + ` budget=${JSON.stringify(state.budget || {})}`, ...lines, ...extra].join('\n')
}

/** v0.2: 重启后续接——列出未完成节点、验收条件与最近决策。 */
export function cogResume(cwd) {
  const state = readState(cwd)
  if (!state) return 'no plan yet — call cog_plan first'
  const open = state.nodes.filter(n => n.status === 'open')
  const blocked = state.nodes.filter(n => n.status === 'blocked')
  let recent = []
  try {
    recent = fs.readFileSync(deciPath(cwd), 'utf8').trim().split('\n').slice(-5)
  } catch {}
  const lines = []
  lines.push(`resume: ${JSON.stringify(summary(state))}`)
  if (open.length) {
    lines.push('open nodes:')
    for (const n of open) lines.push(`- ${n.id}: ${n.goal} | accept: ${n.accept}${n.verify ? ` | verify: ${n.verify}` : ''}${n.owner ? ` | owner: ${n.owner}` : ''}${n.strategyChangeRequired ? ' | REPLAN_REQUIRED' : ''}`)
  } else {
    lines.push('open nodes: none')
  }
  if (blocked.length) lines.push(`blocked: ${blocked.map(n => n.id).join(', ')}`)
  if (recent.length) lines.push('recent decisions:\n' + recent.join('\n'))
  return lines.join('\n')
}

export function cogDone(cwd, id, evidence, owner) {
  return withLock(cwd, () => cogDoneLocked(cwd, id, evidence, owner))
}

function cogDoneLocked(cwd, id, evidence, owner) {
  const state = loadState(cwd)
  const node = findNode(state, String(id || ''))
  requireOwnership(node, owner, 'cog_done')
  if (node.status !== 'open') throw new Error(`cog_done: node ${node.id} is ${node.status}`)
  const mode = acceptMode()
  if (node.unreviewed && mode === 'strict') {
    throw new Error(`cog_done: node ${node.id} has unreviewed acceptance criteria and COG_ACCEPT_MODE=strict`)
  }
  if (node.acceptDigest) {
    const current = digestOfNode(node)
    if (current !== node.acceptDigest) {
      appendLine(deciPath(cwd), { at: now(), action: 'accept_tampered', node: node.id, was: node.acceptDigest.slice(0, 8), now: current.slice(0, 8) })
      throw new Error(`cog_done: accept for ${node.id} changed since approval (${node.acceptDigest.slice(0, 8)} to ${current.slice(0, 8)}) — re-plan with an approved contract`)
    }
  }
  if (state.contractDigest) {
    let contract = null
    try { contract = readContract(cwd) } catch (e) {
      appendLine(deciPath(cwd), { at: now(), action: 'contract_error', node: node.id, reason: String(e?.message || e).slice(0, 300) })
      throw new Error(`cog_done: contract cannot be trusted — ${e?.message || e}`)
    }
    if (!contract) {
      appendLine(deciPath(cwd), { at: now(), action: 'contract_missing', node: node.id })
      throw new Error('cog_done: the contract that authorized this plan is missing — completion refused')
    }
    if (contract.digest !== state.contractDigest) {
      appendLine(deciPath(cwd), { at: now(), action: 'contract_changed', node: node.id, was: state.contractDigest.slice(0, 8), now: contract.digest.slice(0, 8) })
      throw new Error(`cog_done: contract changed since plan (${state.contractDigest.slice(0, 8)} to ${contract.digest.slice(0, 8)}) — completion refused`)
    }
  }
  if (node.strategyChangeRequired) {
    throw new Error(`cog_done: node ${node.id} failed twice — call cog_replan or cog_block first`)
  }
  let checked
  let verified
  try {
    if (!Array.isArray(evidence) || evidence.length === 0) {
      throw new Error('cog_done: evidence must be a non-empty array (no evidence, no completion)')
    }
    checked = evidence.map(ev => checkEvidence(cwd, ev))
    verified = runVerify(cwd, node)
  } catch (e) {
    // 被拒绝的完成尝试也进决策账：让"试图蒙过去"留痕，而不是无声消失
    appendLine(deciPath(cwd), { at: now(), action: 'rejected', node: node.id, reason: String(e?.message || e).slice(0, 500) })
    throw e
  }
  if (verified) checked.push(verified)
  node.status = 'done'
  node.evidence = checked
  node.doneAt = now()
  writeState(cwd, state)
  for (const ev of checked) appendLine(evidPath(cwd), { at: now(), node: node.id, ...ev })
  appendLine(deciPath(cwd), { at: now(), action: 'done', node: node.id, evidence: checked.length, verified: !!verified })
  return `done ${node.id} (${checked.length} evidence item(s)${verified ? ', verify passed' : ''}) | ${JSON.stringify(summary(state))}`
}

export function cogFail(cwd, id, reason, owner) {
  return withLock(cwd, () => cogFailLocked(cwd, id, reason, owner))
}

function cogFailLocked(cwd, id, reason, owner) {
  const state = loadState(cwd)
  const node = findNode(state, String(id || ''))
  requireOwnership(node, owner, 'cog_fail')
  if (node.status !== 'open') throw new Error(`cog_fail: node ${node.id} is ${node.status}`)
  const why = String(reason || '').trim()
  if (!why) throw new Error('cog_fail: reason is required')
  node.failures += 1
  const max = Number(state.budget?.maxAttemptsPerNode) || DEFAULT_MAX_ATTEMPTS
  if (node.failures >= max) {
    node.status = 'blocked'
    node.blockedAt = now()
    writeState(cwd, state)
    appendLine(deciPath(cwd), { at: now(), action: 'budget_exhausted', node: node.id, failures: node.failures, reason: why })
    return `blocked ${node.id}: attempt budget exhausted (${node.failures}/${max})`
  }
  if (node.failures >= 2) node.strategyChangeRequired = true
  writeState(cwd, state)
  appendLine(deciPath(cwd), { at: now(), action: 'fail', node: node.id, failures: node.failures, reason: why })
  if (node.strategyChangeRequired) {
    return `fail ${node.id} (${node.failures}/${max}) — REPLAN REQUIRED: call cog_replan with a different approach, or cog_block`
  }
  const left = max - node.failures
  return `fail ${node.id} (${node.failures}/${max}) — ${left <= 1 ? 'next failure exhausts the budget and blocks the node' : 'one more failure will require a strategy change'}`
}

export function cogReplan(cwd, id, approach, owner) {
  return withLock(cwd, () => cogReplanLocked(cwd, id, approach, owner))
}

function cogReplanLocked(cwd, id, approach, owner) {
  const state = loadState(cwd)
  const node = findNode(state, String(id || ''))
  requireOwnership(node, owner, 'cog_replan')
  const how = String(approach || '').trim()
  if (!how) throw new Error('cog_replan: approach is required')
  node.strategyChangeRequired = false
  node.replans += 1
  writeState(cwd, state)
  appendLine(deciPath(cwd), { at: now(), action: 'replan', node: node.id, approach: how })
  return `replanned ${node.id} (#${node.replans}) — you may attempt cog_done again`
}

export function cogBlock(cwd, id, reason, owner) {
  return withLock(cwd, () => cogBlockLocked(cwd, id, reason, owner))
}

function cogBlockLocked(cwd, id, reason, owner) {
  const state = loadState(cwd)
  const node = findNode(state, String(id || ''))
  requireOwnership(node, owner, 'cog_block')
  const why = String(reason || '').trim()
  if (!why) throw new Error('cog_block: reason is required')
  node.status = 'blocked'
  node.blockedAt = now()
  writeState(cwd, state)
  appendLine(deciPath(cwd), { at: now(), action: 'block', node: node.id, reason: why })
  return `blocked ${node.id} | ${JSON.stringify(summary(state))}`
}

// ---------------- v0.3 所有权与黑板 ----------------

function ownerKey(owner) {
  const o = String(owner || '').trim()
  return o || 'main'
}

/** 抢一个节点。已被他人持有且租约未过期 → 拒绝；租约过期可被接管。 */
export function cogClaim(cwd, id, owner, leaseMs) {
  return withLock(cwd, () => cogClaimLocked(cwd, id, owner, leaseMs))
}

function cogClaimLocked(cwd, id, owner, leaseMs) {
  const state = loadState(cwd)
  const node = findNode(state, String(id || ''))
  const who = ownerKey(owner)
  if (node.status !== 'open') throw new Error(`cog_claim: node ${node.id} is ${node.status}`)
  const nowMs = Date.now()
  const lease = Number(leaseMs) > 0 ? Number(leaseMs) : DEFAULT_LEASE_MS
  if (node.owner && node.owner !== who && Number(node.leaseUntil || 0) > nowMs) {
    throw new Error(`cog_claim: node ${node.id} is owned by ${node.owner} until ${new Date(node.leaseUntil).toISOString()}`)
  }
  const stolen = node.owner && node.owner !== who
  node.owner = who
  node.claimedAt = new Date(nowMs).toISOString()
  node.leaseUntil = nowMs + lease
  writeState(cwd, state)
  appendLine(deciPath(cwd), { at: now(), action: stolen ? 'claim_after_lease' : 'claim', node: node.id, owner: who })
  return `claimed ${node.id} for ${who} (lease ${Math.round(lease / 1000)}s)${stolen ? ' [took over expired lease]' : ''}`
}

/** 释放节点。只有持有者或无人持有时可以释放。 */
export function cogRelease(cwd, id, owner) {
  return withLock(cwd, () => cogReleaseLocked(cwd, id, owner))
}

function cogReleaseLocked(cwd, id, owner) {
  const state = loadState(cwd)
  const node = findNode(state, String(id || ''))
  const who = ownerKey(owner)
  if (node.owner && node.owner !== who) {
    throw new Error(`cog_release: node ${node.id} is owned by ${node.owner}`)
  }
  node.owner = null
  node.leaseUntil = 0
  writeState(cwd, state)
  appendLine(deciPath(cwd), { at: now(), action: 'release', node: node.id, owner: who })
  return `released ${node.id}`
}

/** 黑板：追加一条消息，供其他 worker 读取。 */
export function cogPost(cwd, topic, text, owner, ref) {
  const t = String(topic || '').trim()
  const body = String(text || '').trim()
  if (!t) throw new Error('cog_post: topic is required')
  if (!body) throw new Error('cog_post: text is required')
  const entry = { at: now(), owner: ownerKey(owner), topic: t, text: body, ref: String(ref || '') }
  appendLine(boardPath(cwd), entry)
  return `posted to ${t}`
}

/** 黑板：读消息，可按 topic 过滤，默认最近 50 条。 */
export function cogRead(cwd, topic, limit) {
  let lines = []
  try {
    lines = fs.readFileSync(boardPath(cwd), 'utf8').trim().split('\n').filter(Boolean)
  } catch {
    return 'board: empty'
  }
  const n = Number(limit) > 0 ? Number(limit) : 50
  let items = lines.map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  const t = String(topic || '').trim()
  if (t) items = items.filter(x => x.topic === t)
  items = items.slice(-n)
  if (!items.length) return t ? `board: no messages for ${t}` : 'board: empty'
  return items.map(x => `[${x.at}] ${x.owner} → ${x.topic}: ${x.text}${x.ref ? ` (ref: ${x.ref})` : ''}`).join('\n')
}

function requireOwnership(node, owner, action) {
  if (!node.owner) return
  if (owner === undefined || owner === null || String(owner).trim() === '') {
    throw new Error(`${action}: node ${node.id} is owned by ${node.owner}; pass owner to act on it`)
  }
  if (ownerKey(owner) !== node.owner) {
    throw new Error(`${action}: node ${node.id} is owned by ${node.owner}, not ${ownerKey(owner)}`)
  }
}

// ---------------- v0.6 验收条件作者权 ----------------

const canonicalText = s => String(s || '').normalize('NFC').replace(/\r\n?/g, '\n').trim()

/** 稳定的节点规范形式：固定键序、NFC、LF、trim。 */
function canonicalNode(n) {
  return JSON.stringify({
    id: canonicalText(n.id),
    goal: canonicalText(n.goal),
    accept: canonicalText(n.accept),
    verify: canonicalText(n.verify),
  })
}
const sha256 = s => crypto.createHash('sha256').update(s, 'utf8').digest('hex')
const digestOfNode = n => sha256(canonicalNode(n))
const digestOfNodes = nodes => sha256(nodes.map(canonicalNode).join('\n'))

/**
 * 读契约。支持两种形态：
 *   1) .cog/contract.json 直接含 nodes；
 *   2) 含 { path, digest }，指向机器级目录里的契约（工作区外）。
 * 返回 null 表示没有契约。
 */
function readContract(cwd) {
  const file = path.join(dirOf(cwd), CONTRACT)
  let raw
  try { raw = fs.readFileSync(file, 'utf8') } catch (e) { if (e && e.code === 'ENOENT') return null; throw e }
  let ref
  try { ref = JSON.parse(raw) } catch { throw new Error(`cog: ${DIR}/${CONTRACT} is corrupt (invalid JSON)`) }
  if (Array.isArray(ref.nodes)) {
    throw new Error(`cog: inline contracts are not accepted — put the contract in ${contractDir()} and reference it with {path, digest}`)
  }
  if (typeof ref.path !== 'string' || !ref.path.trim()) {
    throw new Error(`cog: ${DIR}/${CONTRACT} must contain a "path" reference (inline nodes are not accepted)`)
  }
  const root = contractDir()
  const target = path.isAbsolute(ref.path) ? path.resolve(ref.path) : path.resolve(root, ref.path)
  let body
  try { body = JSON.parse(fs.readFileSync(target, 'utf8')) } catch (e) { throw new Error(`cog: cannot read contract at ${target} (${e?.code || e?.message || e})`) }
  if (!Array.isArray(body.nodes)) throw new Error(`cog: contract at ${target} has no nodes array`)
  const rootReal = fs.existsSync(root) ? realPath(root) : root
  const targetReal = realPath(target)
  const rel = path.relative(rootReal, targetReal)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`cog: contract must live in ${root}, got ${targetReal}`)
  }
  if (String(body.author || '').toLowerCase() === 'export') {
    throw new Error('cog: exported drafts are not contracts — review the draft, set "author": "human", and place it in the contract directory')
  }
  const digest = digestOfNodes(body.nodes)
  if (ref.digest && String(ref.digest) !== digest) {
    throw new Error(`cog: contract digest mismatch (declared ${String(ref.digest).slice(0, 8)}, actual ${digest.slice(0, 8)})`)
  }
  return { nodes: body.nodes, digest, path: targetReal }
}

/** 验收条件质量检查：拒绝一眼就废的 verify。 */
function lintVerify(cwd, verify) {
  const v = canonicalText(verify)
  if (!v) return { ok: true, weak: true, reason: 'no verify command' }
  if (v.length < 2 || /^(true|false|:|exit\s+0|echo.*)$/i.test(v)) {
    return { ok: false, weak: true, reason: 'verify is trivially true' }
  }
  if (/node\s+-e\s+["']?process\.exit\(\s*0\s*\)/i.test(v)) {
    return { ok: false, weak: true, reason: 'verify merely calls process.exit(0)' }
  }
  if (/(node|python|py|sh|bash|pwsh|powershell)/i.test(v)) {
    const paths = v.match(/[\w./\-]+\.(mjs|js|cjs|ts|py|sh|ps1)/gi) || []
    if (!paths.length) return { ok: false, weak: true, reason: 'verify runs an interpreter but references no script file' }
    // 脚本可以稍后由 agent 创建；存在性由 done 时的真实执行来验证。
  }
  return { ok: true, weak: false, reason: 'ok' }
}

const acceptMode = () => {
  const m = String(process.env.COG_ACCEPT_MODE || '').trim().toLowerCase()
  return ['strict', 'approve', 'mixed'].includes(m) ? m : ''
}

/** 工具层：决定这批节点的验收条件来自哪里。 */
async function resolveAcceptance(ctx, exec, cwd, nodes) {
  if (!Array.isArray(nodes) || nodes.length === 0) return { nodes, source: 'agent', unreviewed: true }
  const contract = readContract(cwd)
  if (contract) {
    const byId = new Map(contract.nodes.map(n => [String(n.id), n]))
    const out = []
    for (const raw of nodes) {
      const id = String(raw?.id || '').trim()
      const c = byId.get(id)
      if (!c) throw new Error(`cog_plan: node ${id} is not in the contract — the contract is authoritative`)
      const provided = canonicalText(raw?.accept)
      if (provided && canonicalText(c.accept) !== provided) {
        throw new Error(`cog_plan: node ${id} accept differs from the contract — the contract is authoritative`)
      }
      const providedVerify = canonicalText(raw?.verify)
      if (providedVerify && canonicalText(c.verify) !== providedVerify) {
        throw new Error(`cog_plan: node ${id} verify differs from the contract — the contract is authoritative`)
      }
      out.push({ id, goal: c.goal, accept: c.accept, verify: c.verify })
    }
    return { nodes: out, source: 'contract', contractDigest: contract.digest, contractPath: contract.path }
  }
  const mode = acceptMode() || (ctx.get('userQuestions') ? 'approve' : 'mixed')
  if (mode === 'strict') {
    throw new Error(
      'cog_plan: no .cog/contract.json and COG_ACCEPT_MODE=strict — refusing to plan unreviewed acceptance criteria. '
      + 'Write a contract, or set COG_ACCEPT_MODE=mixed to proceed (nodes will be marked unreviewed).',
    )
  }
  if (mode === 'approve') {
    const uq = ctx.get('userQuestions')
    if (uq) {
      try {
        const detail = nodes.map(n => `- ${n.id}: ${n.goal}\n  accept: ${n.accept}${n.verify ? `\n  verify: ${n.verify}` : ''}`).join('\n')
        const res = await uq.ask({
          questions: [{ id: 'approve-plan', header: '验收条件确认', question: `批准这 ${nodes.length} 个节点的验收条件吗？`, detail, options: [{ label: '批准' }, { label: '拒绝' }] }],
          ...(exec?.agent !== undefined ? { agent: exec.agent } : {}),
          signal: exec?.signal,
        })
        const choice = res?.answers?.[0]?.selected?.[0]
        if (choice === '批准') return { nodes, source: 'human', approvedAt: now() }
        throw new Error('cog_plan: the human rejected the acceptance criteria — the graph was not created')
      } catch (e) {
        const code = String(e?.code || '')
        if (code === 'ASK_ABORTED' || /rejected the acceptance criteria/.test(String(e?.message))) throw e
        const degradable = ['NO_PROVIDER', 'DELEGATED_CALLER', 'CALLER_NOT_LIVE'].includes(code)
          || /NO_PROVIDER|DELEGATED_CALLER|CALLER_NOT_LIVE|not live/i.test(String(e?.message))
        if (!degradable) throw e
        // 没有 answerer / subagent：降级到 mixed
      }
    }
  }
  return { nodes, source: 'agent', unreviewed: true }
}

/** 从现有任务图导出契约草稿（人审阅后再放到机器级目录）。 */
export function cogExportContract(cwd, outPath) {
  const state = loadState(cwd)
  const target = outPath ? path.resolve(cwd, outPath) : path.join(dirOf(cwd), 'contract.export.json')
  if (fs.existsSync(target)) throw new Error(`cog_export_contract: refusing to overwrite ${target}`)
  const doc = {
    version: 1,
    task: path.basename(path.resolve(cwd)),
    author: 'export',
    createdAt: now(),
    nodes: state.nodes.map(n => ({ id: n.id, goal: n.goal, accept: n.accept, verify: n.verify || '' })),
  }
  fs.writeFileSync(target, JSON.stringify(doc, null, 2))
  return `exported ${doc.nodes.length} node(s) to ${target} — review it, then move it to ${CONTRACT_DIR}`
}

// ---------------- dsh 接线 ----------------

function cwdOf(exec) {
  try {
    const h = exec?.agent?.session?.header?.cwd
    if (typeof h === 'string' && h) return h
  } catch {}
  try {
    const h2 = exec?.session?.header?.cwd
    if (typeof h2 === 'string' && h2) return h2
  } catch {}
  try {
    if (typeof exec?.cwd === 'string' && exec.cwd) return exec.cwd
  } catch {}
  return process.cwd()
}

function ownerOf(exec, explicit) {
  if (explicit !== undefined && explicit !== null && String(explicit).trim()) return String(explicit).trim()
  try {
    const id = exec?.agent?.session?.id ?? exec?.session?.id
    if (typeof id === 'string' && id) return id
  } catch {}
  return 'main'
}

const textOutput = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: String(value) }],
}

// tools.register receives JSON Schema directly. DSH projects it unchanged.
function objectSchema(properties, required = []) {
  return { type: 'object', properties, required, additionalProperties: false }
}

const NODE_ITEMS = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'goal', 'accept'],
  properties: {
    id: { type: 'string', description: 'Unique node id.' },
    goal: { type: 'string', description: 'What this node must achieve.' },
    accept: { type: 'string', description: 'Machine-checkable acceptance criterion.' },
    verify: { type: 'string', description: 'Optional shell command the runtime runs on completion; must exit 0.' },
  },
}

const EVIDENCE_ITEMS = {
  type: 'object',
  additionalProperties: false,
  required: ['type', 'ref'],
  properties: {
    type: { type: 'string', description: 'One of: file, command, test.' },
    ref: { type: 'string', description: 'Workspace file path, or a command the runtime will execute.' },
    exitCode: { type: 'integer', description: 'Optional; if given must be 0. The runtime executes command/test evidence itself.' },
    note: { type: 'string', description: 'Optional short note.' },
  },
}

export function apply(ctx) {
  ctx.tools.register({
    name: 'cog_plan',
    description:
      'Create or extend the task graph. Every node MUST carry a machine-checkable acceptance criterion (accept); nodes without one are rejected. A node may also declare a verify command that the runtime runs on completion.',
    parameters: objectSchema({
      nodes: { type: 'array', description: 'Task nodes.', items: NODE_ITEMS },
      budget: { ...objectSchema({ maxAttemptsPerNode: { type: 'integer' } }), description: 'Optional {maxAttemptsPerNode} (default 5).' },
    }, ['nodes']),
    output: textOutput,
    async execute(args, exec) {
      const cwd = cwdOf(exec)
      const meta = await resolveAcceptance(ctx, exec, cwd, args?.nodes)
      return cogPlan(cwd, meta.nodes, args?.budget, meta)
    },
  })

  ctx.tools.register({
    name: 'cog_status',
    description: 'Show the task graph: node id, status, failures, verify flag, and whether a strategy change is required.',
    parameters: objectSchema({}),
    output: textOutput,
    async execute(_args, exec) {
      return cogStatus(cwdOf(exec))
    },
  })

  ctx.tools.register({
    name: 'cog_resume',
    description:
      'Resume after a restart: list open nodes with their acceptance criteria and verify commands, plus the last few decisions. Call this at the start of a new session.',
    parameters: objectSchema({}),
    output: textOutput,
    async execute(_args, exec) {
      return cogResume(cwdOf(exec))
    },
  })

  ctx.tools.register({
    name: 'cog_done',
    description:
      'Mark a node done. Evidence must be verifiable: a regular file inside the workspace, or a command/test the runtime executes itself (it is NOT trusted to just report exitCode 0). If the node declares a verify command, the runtime runs that too.',
    parameters: objectSchema({
      id: { type: 'string', description: 'Node id.' },
      evidence: { type: 'array', description: 'Evidence items.', items: EVIDENCE_ITEMS },
      owner: { type: 'string', description: 'Owner identity if the node is claimed.' },
    }, ['id', 'evidence']),
    output: textOutput,
    async execute(args, exec) {
      return cogDone(cwdOf(exec), args?.id, args?.evidence, args?.owner)
    },
  })

  ctx.tools.register({
    name: 'cog_fail',
    description:
      'Record a failed attempt. After two failures the node requires a strategy change; when the attempt budget is exhausted the node is blocked automatically.',
    parameters: objectSchema({
      id: { type: 'string', description: 'Node id.' },
      reason: { type: 'string', description: 'What failed and why.' },
      owner: { type: 'string', description: 'Owner identity if the node is claimed.' },
    }, ['id', 'reason']),
    output: textOutput,
    async execute(args, exec) {
      return cogFail(cwdOf(exec), args?.id, args?.reason, args?.owner)
    },
  })

  ctx.tools.register({
    name: 'cog_replan',
    description:
      'Record a different approach for a node that failed twice. Clears the strategy-change requirement and allows cog_done again.',
    parameters: objectSchema({
      id: { type: 'string', description: 'Node id.' },
      approach: { type: 'string', description: 'The different approach, concretely.' },
      owner: { type: 'string', description: 'Owner identity if the node is claimed.' },
    }, ['id', 'approach']),
    output: textOutput,
    async execute(args, exec) {
      return cogReplan(cwdOf(exec), args?.id, args?.approach, args?.owner)
    },
  })

  ctx.tools.register({
    name: 'cog_block',
    description:
      'Mark a node blocked and hand it back honestly. Use this instead of pretending completion when the acceptance criterion cannot be met.',
    parameters: objectSchema({
      id: { type: 'string', description: 'Node id.' },
      reason: { type: 'string', description: 'Why it cannot be completed.' },
      owner: { type: 'string', description: 'Owner identity if the node is claimed.' },
    }, ['id', 'reason']),
    output: textOutput,
    async execute(args, exec) {
      return cogBlock(cwdOf(exec), args?.id, args?.reason, args?.owner)
    },
  })

  ctx.tools.register({
    name: 'cog_claim',
    description:
      'Claim a node before working on it. Fails if another owner holds an unexpired lease; an expired lease can be taken over. This is the single-ownership rule for multiple workers.',
    parameters: objectSchema({
      id: { type: 'string', description: 'Node id.' },
      owner: { type: 'string', description: 'Worker identity. Defaults to the session id.' },
      leaseMs: { type: 'integer', description: 'Lease duration in milliseconds (default 600000).' },
    }, ['id']),
    output: textOutput,
    async execute(args, exec) {
      return cogClaim(cwdOf(exec), args?.id, ownerOf(exec, args?.owner), args?.leaseMs)
    },
  })

  ctx.tools.register({
    name: 'cog_release',
    description: 'Release a claimed node. Only the holder (or an unowned node) can be released.',
    parameters: objectSchema({
      id: { type: 'string', description: 'Node id.' },
      owner: { type: 'string', description: 'Worker identity. Defaults to the session id.' },
    }, ['id']),
    output: textOutput,
    async execute(args, exec) {
      return cogRelease(cwdOf(exec), args?.id, ownerOf(exec, args?.owner))
    },
  })

  ctx.tools.register({
    name: 'cog_post',
    description:
      'Post a message to the shared blackboard so other workers can read it. Append-only; use it instead of chatting between agents.',
    parameters: objectSchema({
      topic: { type: 'string', description: 'Thread/topic key.' },
      text: { type: 'string', description: 'Message text.' },
      ref: { type: 'string', description: 'Optional artifact reference (file path, URL, node id).' },
      owner: { type: 'string', description: 'Worker identity. Defaults to the session id.' },
    }, ['topic', 'text']),
    output: textOutput,
    async execute(args, exec) {
      return cogPost(cwdOf(exec), args?.topic, args?.text, ownerOf(exec, args?.owner), args?.ref)
    },
  })

  ctx.tools.register({
    name: 'cog_read',
    description: 'Read blackboard messages, optionally filtered by topic. Returns the most recent first-limit entries.',
    parameters: objectSchema({
      topic: { type: 'string', description: 'Optional topic filter.' },
      limit: { type: 'integer', description: 'Max messages (default 50).' },
    }),
    output: textOutput,
    async execute(args, exec) {
      return cogRead(cwdOf(exec), args?.topic, args?.limit)
    },
  })

  ctx.tools.register({
    name: 'cog_export_contract',
    description:
      'Export the current task graph as a contract draft for a human to review. Refuses to overwrite an existing file. Move the reviewed file to the machine-level contract directory and reference it from .cog/contract.json.',
    parameters: objectSchema({
      outPath: { type: 'string', description: 'Optional output path (default .cog/contract.export.json).' },
    }),
    output: textOutput,
    async execute(args, exec) {
      return cogExportContract(cwdOf(exec), args?.outPath)
    },
  })
}

export const _internal = {
  readState, writeState, loadState, findNode, inside, insideReal, checkEvidence, runVerify,
  execChecked, setExec, summary,
  taskPath, evidPath, deciPath, boardPath, ownerKey, requireOwnership,
  readContract, digestOfNode, digestOfNodes, canonicalNode, lintVerify, resolveAcceptance,
  CONTRACT_DIR, acceptMode,
}
