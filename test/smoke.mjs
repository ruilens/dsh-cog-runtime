// 机制验收测试：不启动 dsh，直接测核心机制。
// 命令类证据用注入的执行器（_internal.setExec）跑，结果确定、不依赖本机 PATH；
// 真实子进程行为另见 test/live.mjs。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert'
import {
  cogPlan, cogStatus, cogResume, cogDone, cogFail, cogReplan, cogBlock,
  cogClaim, cogRelease, cogPost, cogRead, _internal,
} from '../src/index.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cog-smoke-'))
const cases = []
const test = (name, fn) => cases.push({ name, fn })
const sub = (name) => {
  const d = path.join(root, name)
  fs.mkdirSync(d, { recursive: true })
  return d
}
const dir = sub('main')

// ---- 注入的执行器：只认命令名里的约定标记，其余一律成功 ----
let execCalls = []
_internal.setExec((cmd) => {
  execCalls.push(cmd)
  if (/FAIL_EXIT/.test(cmd)) return { status: 3, stdout: '', stderr: 'stub failed' }
  if (/FAIL_SPAWN/.test(cmd)) {
    const e = new Error('spawn stub')
    e.code = 'ENOENT'
    throw e
  }
  return { status: 0, stdout: `stub ran: ${cmd}` }
})

// 1
test('plan rejects node without accept', () => {
  assert.throws(() => cogPlan(dir, [{ id: 'a', goal: 'do something' }]), /no acceptance criterion/)
})

// 2
test('plan accepts checkable node', () => {
  const out = cogPlan(dir, [{ id: 'n1', goal: 'write report', accept: 'out/report.md exists' }])
  assert.match(out, /planned 1 node/)
  assert.ok(fs.existsSync(_internal.taskPath(dir)))
})

// 3
test('done rejects empty evidence', () => {
  assert.throws(() => cogDone(dir, 'n1', []), /no evidence/)
})

// 4
test('done rejects missing file', () => {
  assert.throws(() => cogDone(dir, 'n1', [{ type: 'file', ref: 'out/report.md' }]), /does not exist/)
})

// 5
test('done rejects path outside workspace', () => {
  assert.throws(() => cogDone(dir, 'n1', [{ type: 'file', ref: '../outside.txt' }]), /inside the workspace/)
})

// 6
test('done accepts existing file', () => {
  fs.mkdirSync(path.join(dir, 'out'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'out/report.md'), '# ok')
  const out = cogDone(dir, 'n1', [{ type: 'file', ref: 'out/report.md' }])
  assert.match(out, /done n1/)
})

// 7
test('two failures require replan', () => {
  cogPlan(dir, [{ id: 'n2', goal: 'fix bug', accept: 'test passes' }])
  cogFail(dir, 'n2', 'first attempt failed')
  const out = cogFail(dir, 'n2', 'second attempt failed')
  assert.match(out, /REPLAN REQUIRED/)
  assert.throws(() => cogDone(dir, 'n2', [{ type: 'command', ref: 'node check.mjs' }]), /failed twice/)
  cogReplan(dir, 'n2', 'use a different algorithm')
  const okOut = cogDone(dir, 'n2', [{ type: 'command', ref: 'node check.mjs' }])
  assert.match(okOut, /done n2/)
})

// 8
test('caller-supplied non-zero exitCode is rejected outright', () => {
  cogPlan(dir, [{ id: 'n3', goal: 'run check', accept: 'exit 0' }])
  assert.throws(() => cogDone(dir, 'n3', [{ type: 'command', ref: 'node check.mjs', exitCode: 1 }]), /exitCode 0/)
})

// 9
test('block marks node blocked', () => {
  const out = cogBlock(dir, 'n3', 'acceptance cannot be met')
  assert.match(out, /blocked n3/)
  assert.match(cogStatus(dir), /n3 \[blocked\]/)
})

// 10
test('evidence and decisions are persisted', () => {
  const ev = fs.readFileSync(_internal.evidPath(dir), 'utf8').trim().split('\n')
  const de = fs.readFileSync(_internal.deciPath(dir), 'utf8').trim().split('\n')
  assert.ok(ev.length >= 2, 'evidence lines')
  assert.ok(de.some(l => l.includes('"action":"fail"')), 'decision log has fail')
  assert.ok(de.some(l => l.includes('"action":"block"')), 'decision log has block')
})

// 11
test('verify command passes', () => {
  cogPlan(dir, [{ id: 'v1', goal: 'verified node', accept: 'check passes', verify: 'node verify-pass.mjs' }])
  fs.writeFileSync(path.join(dir, 'ok.txt'), 'x')
  const out = cogDone(dir, 'v1', [{ type: 'file', ref: 'ok.txt' }])
  assert.match(out, /verify passed/)
})

// 12
test('verify command failure blocks completion and reports the exit code', () => {
  cogPlan(dir, [{ id: 'v2', goal: 'bad verify', accept: 'check passes', verify: 'FAIL_EXIT verify.mjs' }])
  fs.writeFileSync(path.join(dir, 'bad.txt'), 'x')
  assert.throws(
    () => cogDone(dir, 'v2', [{ type: 'file', ref: 'bad.txt' }]),
    /verify command failed \(exit 3\)/,
  )
})

// 13 —— 0.5.0：预算用尽即阻塞（>=），不再多给一次
test('attempt budget exhaustion blocks node', () => {
  cogPlan(dir, [{ id: 'b1', goal: 'budget', accept: 'x' }], { maxAttemptsPerNode: 2 })
  assert.match(cogFail(dir, 'b1', 'one'), /next failure exhausts the budget/)
  assert.match(cogFail(dir, 'b1', 'two'), /budget exhausted/)
  assert.match(cogStatus(dir), /b1 \[blocked\]/)
  assert.throws(() => cogFail(dir, 'b1', 'three'), /is blocked/)
})

// 14
test('resume lists open nodes with criteria', () => {
  cogPlan(dir, [{ id: 'r1', goal: 'resume me', accept: 'file exists', verify: 'node verify-ok.mjs' }])
  const out = cogResume(dir)
  assert.match(out, /r1/)
  assert.match(out, /accept: file exists/)
  assert.match(out, /verify: node verify-ok.mjs/)
})

// 15
test('claim is exclusive', () => {
  cogPlan(dir, [{ id: 'c1', goal: 'own me', accept: 'x' }])
  const out = cogClaim(dir, 'c1', 'A')
  assert.match(out, /claimed c1 for A/)
  assert.throws(() => cogClaim(dir, 'c1', 'B'), /owned by A/)
})

// 16
test('release allows another owner', () => {
  cogRelease(dir, 'c1', 'A')
  const out = cogClaim(dir, 'c1', 'B')
  assert.match(out, /claimed c1 for B/)
})

// 17
test('expired lease can be taken over', () => {
  cogPlan(dir, [{ id: 'c2', goal: 'lease', accept: 'x' }])
  cogClaim(dir, 'c2', 'A', 50)
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120)
  const out = cogClaim(dir, 'c2', 'B', 1000)
  assert.match(out, /took over expired lease/)
})

// 18
test('done enforces ownership', () => {
  cogPlan(dir, [{ id: 'c3', goal: 'owned work', accept: 'x' }])
  cogClaim(dir, 'c3', 'A')
  fs.writeFileSync(path.join(dir, 'c3.txt'), 'x')
  assert.throws(() => cogDone(dir, 'c3', [{ type: 'file', ref: 'c3.txt' }]), /owned by A/)
  assert.throws(() => cogDone(dir, 'c3', [{ type: 'file', ref: 'c3.txt' }], 'B'), /owned by A, not B/)
  const out = cogDone(dir, 'c3', [{ type: 'file', ref: 'c3.txt' }], 'A')
  assert.match(out, /done c3/)
})

// 19
test('blackboard post and read', () => {
  cogPost(dir, 'plan', 'A 负责解析', 'A')
  cogPost(dir, 'plan', 'B 负责校验', 'B')
  cogPost(dir, 'other', '无关消息', 'C')
  const plan = cogRead(dir, 'plan')
  assert.match(plan, /A 负责解析/)
  assert.match(plan, /B 负责校验/)
  assert.doesNotMatch(plan, /无关消息/)
  const all = cogRead(dir)
  assert.match(all, /无关消息/)
})

// 20
test('cannot claim a finished node', () => {
  assert.throws(() => cogClaim(dir, 'c3', 'D'), /is done/)
})

// ---------- 0.5.0 对抗用例 ----------

// 21 —— 命令证据必须由运行时真跑，而不是听调用方说
test('command evidence is executed by the runtime', () => {
  const d = sub('cmd-run')
  execCalls = []
  cogPlan(d, [{ id: 'x1', goal: 'tests pass', accept: 'exit 0' }])
  const out = cogDone(d, 'x1', [{ type: 'command', ref: 'node suite.mjs', exitCode: 0 }])
  assert.match(out, /done x1/)
  assert.deepStrictEqual(execCalls, ['node suite.mjs'])
})

// 22 —— 声称成功但真跑失败 → 拒绝（旧的伪造漏洞）
test('fake command evidence is rejected even when the caller claims exitCode 0', () => {
  const d = sub('cmd-fake')
  cogPlan(d, [{ id: 'x2', goal: 'tests pass', accept: 'exit 0' }])
  assert.throws(
    () => cogDone(d, 'x2', [{ type: 'command', ref: 'FAIL_EXIT suite.mjs', exitCode: 0 }]),
    /command evidence failed \(exit 3\)/,
  )
  assert.match(cogStatus(d), /x2 \[open\]/)
})

// 23 —— 目录不算文件证据
test('directory is not accepted as file evidence', () => {
  const d = sub('dir-evidence')
  fs.mkdirSync(path.join(d, 'outdir'))
  cogPlan(d, [{ id: 'x3', goal: 'prod', accept: 'out exists' }])
  assert.throws(() => cogDone(d, 'x3', [{ type: 'file', ref: 'outdir' }]), /regular file/)
})

// 24 —— 状态文件损坏：报错而不是静默重置
test('corrupt task.json is reported, not silently reset', () => {
  const d = sub('corrupt')
  cogPlan(d, [{ id: 'k1', goal: 'important', accept: 'x' }])
  const file = _internal.taskPath(d)
  fs.writeFileSync(file, '{ not json')
  assert.throws(() => cogStatus(d), /corrupt/)
  assert.throws(() => cogPlan(d, [{ id: 'k2', goal: 'new', accept: 'y' }]), /corrupt/)
  assert.strictEqual(fs.readFileSync(file, 'utf8'), '{ not json', '损坏文件保持原样')
})

// 25 —— 缺 task.json 仍返回 no plan yet（ENOENT 与损坏要区分）
test('missing task.json reports no plan yet', () => {
  const d = sub('empty')
  assert.match(cogStatus(d), /no plan yet/)
})

// 26 —— 非持有者不能 replan
test('non-holder cannot replan', () => {
  const d = sub('own-replan')
  cogPlan(d, [{ id: 'o1', goal: 'A 的活', accept: 'x' }])
  cogClaim(d, 'o1', 'A')
  assert.throws(() => cogReplan(d, 'o1', 'B 说换方法'), /cog_replan: node o1 is owned by A/)
  assert.throws(() => cogReplan(d, 'o1', 'B 说换方法', 'B'), /owned by A, not B/)
  assert.match(cogReplan(d, 'o1', 'A 自己换方法', 'A'), /replanned o1/)
})

// 27 —— 非持有者不能 block
test('non-holder cannot block', () => {
  const d = sub('own-block')
  cogPlan(d, [{ id: 'o2', goal: 'A 的活', accept: 'x' }])
  cogClaim(d, 'o2', 'A')
  assert.throws(() => cogBlock(d, 'o2', 'B 说阻塞'), /cog_block: node o2 is owned by A/)
  assert.match(cogBlock(d, 'o2', 'A 自己阻塞', 'A'), /blocked o2/)
})

// 28 —— 预算为 1 时第一次失败就阻塞
test('budget of 1 blocks on the first failure', () => {
  const d = sub('budget-1')
  cogPlan(d, [{ id: 'b0', goal: 'x', accept: 'y' }], { maxAttemptsPerNode: 1 })
  assert.match(cogFail(d, 'b0', 'one'), /budget exhausted \(1\/1\)/)
})

// 29 —— 原子写不留临时文件
test('state writes are atomic and leave no temp files', () => {
  const d = sub('atomic')
  cogPlan(d, [{ id: 't1', goal: 'x', accept: 'y' }])
  cogClaim(d, 't1', 'A')
  const leftovers = fs.readdirSync(path.join(d, '.cog')).filter(n => n.endsWith('.tmp'))
  assert.deepStrictEqual(leftovers, [])
})

// 30 —— verify 起不来时不能说成"退出码非 0"
test('verify spawn failure is reported as could-not-start', () => {
  const d = sub('spawn')
  cogPlan(d, [{ id: 's1', goal: 'x', accept: 'y', verify: 'FAIL_SPAWN pytest' }])
  fs.writeFileSync(path.join(d, 'a.txt'), 'x')
  assert.throws(
    () => cogDone(d, 's1', [{ type: 'file', ref: 'a.txt' }]),
    /could not start \(ENOENT\)/,
  )
})

// 31 —— evidence 账记录的是运行时亲自跑的结果
test('evidence ledger stores the runtime-run command result', () => {
  const lines = fs.readFileSync(_internal.evidPath(dir), 'utf8').trim().split('\n').map(l => JSON.parse(l))
  const cmdLine = lines.find(l => l.type === 'command' && l.ref === 'node check.mjs')
  assert.ok(cmdLine, '有 command 证据行')
  assert.strictEqual(cmdLine.exitCode, 0)
  assert.match(cmdLine.note, /stub ran/)
})

// ---------- 0.5.1：审计留痕与跨进程锁 ----------

// 32 —— 被拒绝的完成尝试要进决策账
test('rejected completion attempts are recorded in the decision log', () => {
  const d = sub('rejected-log')
  cogPlan(d, [{ id: 'rj1', goal: 'x', accept: 'y' }])
  assert.throws(() => cogDone(d, 'rj1', [{ type: 'command', ref: 'FAIL_EXIT check.mjs' }]), /failed \(exit 3\)/)
  const lines = fs.readFileSync(_internal.deciPath(d), 'utf8').trim().split('\n').map(l => JSON.parse(l))
  const rejected = lines.filter(l => l.action === 'rejected')
  assert.strictEqual(rejected.length, 1)
  assert.strictEqual(rejected[0].node, 'rj1')
  assert.match(rejected[0].reason, /failed \(exit 3\)/)
  assert.match(cogStatus(d), /rj1 \[open\]/)
})

// 33 —— 正常写完不留锁文件
test('no lock file is left behind after state writes', () => {
  const d = sub('lock-clean')
  cogPlan(d, [{ id: 'lk1', goal: 'x', accept: 'y' }])
  cogClaim(d, 'lk1', 'A')
  cogRelease(d, 'lk1', 'A')
  assert.deepStrictEqual(fs.readdirSync(path.join(d, '.cog')).filter(n => n.includes('lock')), [])
})

// 34 —— 锁被占用时快速失败，不覆盖别人的状态
test('a held lock fails fast instead of clobbering state', () => {
  const d = sub('lock-held')
  cogPlan(d, [{ id: 'h1', goal: 'x', accept: 'y' }])
  const lock = path.join(d, '.cog', 'task.lock')
  fs.writeFileSync(lock, String(process.pid))
  const prev = process.env.COG_LOCK_TIMEOUT_MS
  process.env.COG_LOCK_TIMEOUT_MS = '80'
  try {
    assert.throws(() => cogPlan(d, [{ id: 'h2', goal: 'y', accept: 'z' }]), /another process is writing/)
    assert.match(cogStatus(d), /h1/, '旧状态仍在')
  } finally {
    fs.rmSync(lock, { force: true })
    if (prev === undefined) delete process.env.COG_LOCK_TIMEOUT_MS
    else process.env.COG_LOCK_TIMEOUT_MS = prev
  }
})

// 35 —— 陈旧锁（进程崩了）可被接管
test('a stale lock is taken over', () => {
  const d = sub('lock-stale')
  cogPlan(d, [{ id: 'q1', goal: 'x', accept: 'y' }])
  const lock = path.join(d, '.cog', 'task.lock')
  fs.writeFileSync(lock, '99999')
  const old = new Date(Date.now() - 60_000)
  fs.utimesSync(lock, old, old)
  assert.match(cogPlan(d, [{ id: 'q2', goal: 'y', accept: 'z' }]), /planned 1 node/)
  assert.ok(!fs.existsSync(lock))
})

// ---------- 0.6.1：junction 逃逸（Windows）----------

// 36 —— 工作区内 junction 指向外部，不能当文件证据
test('junction evidence escape is rejected', () => {
  const d = sub('junction-ev')
  const outside = sub('junction-outside')
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside')
  try { fs.symlinkSync(outside, path.join(d, 'leak'), 'junction') } catch { return } // 平台不支持则跳过
  cogPlan(d, [{ id: 'j1', goal: 'g', accept: 'a' }])
  assert.throws(
    () => cogDone(d, 'j1', [{ type: 'file', ref: 'leak/secret.txt' }]),
    /outside the workspace/,
  )
})

let pass = 0
for (const c of cases) {
  try {
    c.fn()
    pass++
    console.log('PASS', c.name)
  } catch (e) {
    console.log('FAIL', c.name, '—', e.message)
    process.exitCode = 1
  }
}

_internal.setExec(null)
fs.rmSync(root, { recursive: true, force: true })
console.log(`\n${pass}/${cases.length} passed`)
