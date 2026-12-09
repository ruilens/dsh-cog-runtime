// 真实子进程验收：确认 verify 与 command/test 证据是由运行时亲自执行的。
// 与 smoke.mjs 的分工：smoke 用注入的执行器测判定逻辑，这里用真进程测执行链路。
// 注意：在捕获 stdio 的受限沙箱里跑会 EPERM，需要在正常权限下执行。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert'
import { spawn } from 'node:child_process'
import { cogPlan, cogDone, _internal } from '../src/index.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cog-live-'))
const cases = []
const test = (name, fn) => cases.push({ name, fn })
const sub = (name) => {
  const d = path.join(root, name)
  fs.mkdirSync(d, { recursive: true })
  return d
}

// 1. verify 真跑、真通过
test('verify runs as a real process and passes', () => {
  const d = sub('verify-ok')
  fs.writeFileSync(path.join(d, 'verify-ok.mjs'), 'process.exit(0)\n')
  cogPlan(d, [{ id: 'v1', goal: 'x', accept: 'y', verify: 'node verify-ok.mjs' }])
  fs.writeFileSync(path.join(d, 'out.txt'), 'x')
  assert.match(cogDone(d, 'v1', [{ type: 'file', ref: 'out.txt' }]), /verify passed/)
})

// 2. verify 真失败 → 报出真实退出码
test('verify failure reports the real exit code', () => {
  const d = sub('verify-fail')
  cogPlan(d, [{ id: 'v2', goal: 'x', accept: 'y', verify: 'node -e "process.exit(7)"' }])
  fs.writeFileSync(path.join(d, 'out.txt'), 'x')
  assert.throws(
    () => cogDone(d, 'v2', [{ type: 'file', ref: 'out.txt' }]),
    /verify command failed \(exit 7\)/,
  )
})

// 3. command 证据被真执行：命令产生副作用，副作用真实存在
test('command evidence is really executed (side effect proves it)', () => {
  const d = sub('cmd-side-effect')
  cogPlan(d, [{ id: 'c1', goal: 'x', accept: 'y' }])
  const marker = path.join(d, 'ran.txt')
  const cmd = `node -e "require('fs').writeFileSync('ran.txt','1')"`
  cogDone(d, 'c1', [{ type: 'command', ref: cmd, exitCode: 0 }])
  assert.strictEqual(fs.readFileSync(marker, 'utf8'), '1')
})

// 4. 真失败的命令不能被自报的 exitCode 0 蒙过去
test('a really failing command cannot be claimed as success', () => {
  const d = sub('cmd-fail')
  cogPlan(d, [{ id: 'c2', goal: 'x', accept: 'y' }])
  assert.throws(
    () => cogDone(d, 'c2', [{ type: 'command', ref: 'node -e "process.exit(2)"', exitCode: 0 }]),
    /command evidence failed \(exit 2\)/,
  )
})

// 5. test 类型同样走真执行，且输出尾部进 note
test('test evidence is executed and its output is recorded', () => {
  const d = sub('test-evidence')
  cogPlan(d, [{ id: 'c3', goal: 'x', accept: 'y' }])
  cogDone(d, 'c3', [{ type: 'test', ref: 'node -e "console.log(\'live-ok\')"' }])
  const line = fs.readFileSync(_internal.evidPath(d), 'utf8').trim().split('\n').map(JSON.parse)
    .find(l => l.type === 'test')
  assert.ok(line, '有 test 证据行')
  assert.match(line.note, /live-ok/)
})

// 6. 工作区内的相对路径 cwd 正确
test('commands run inside the workspace cwd', () => {
  const d = sub('cwd')
  cogPlan(d, [{ id: 'c4', goal: 'x', accept: 'y' }])
  cogDone(d, 'c4', [{ type: 'command', ref: 'node -e "console.log(process.cwd())"' }])
  const line = fs.readFileSync(_internal.evidPath(d), 'utf8').trim().split('\n').map(JSON.parse)
    .find(l => l.type === 'command')
  assert.strictEqual(fs.realpathSync(line.note.trim()), fs.realpathSync(d))
})

// 7. 跨进程并发：六个进程同时 claim 不同节点，不能丢更新
test('concurrent writers do not lose updates', async () => {
  const d = sub('concurrent')
  const n = 6
  const nodes = Array.from({ length: n }, (_, i) => ({ id: `w${i}`, goal: `g${i}`, accept: 'a' }))
  cogPlan(d, nodes)
  const href = new URL('../src/index.js', import.meta.url).href
  const script = path.join(d, 'worker.mjs')
  fs.writeFileSync(script, [
    `const { cogClaim } = await import(${JSON.stringify(href)})`,
    'const [dir, id, owner] = process.argv.slice(2)',
    'cogClaim(dir, id, owner)',
  ].join('\n'))
  const codes = await Promise.all(nodes.map((nd, i) => new Promise((resolve) => {
    const p = spawn(process.execPath, [script, d, nd.id, `w${i}`], { stdio: 'ignore' })
    p.on('exit', (code) => resolve(code))
  })))
  assert.deepStrictEqual(codes, Array(n).fill(0), '每个 worker 都应正常退出')
  const state = JSON.parse(fs.readFileSync(_internal.taskPath(d), 'utf8'))
  const owners = state.nodes.map(x => x.owner).filter(Boolean).sort()
  assert.deepStrictEqual(owners, nodes.map((_, i) => `w${i}`).sort(), '六次 claim 都要落盘')
})

let pass = 0
for (const c of cases) {
  try {
    await c.fn()
    pass++
    console.log('PASS', c.name)
  } catch (e) {
    console.log('FAIL', c.name, '—', e.message)
    process.exitCode = 1
  }
}

fs.rmSync(root, { recursive: true, force: true })
console.log(`\n${pass}/${cases.length} passed`)
