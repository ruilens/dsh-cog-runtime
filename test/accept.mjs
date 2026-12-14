// v0.6 验收条件作者权测试：契约、摘要、三档模式、lint、失败降级。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert'
import {
  cogPlan, cogStatus, cogDone, cogExportContract, _internal,
} from '../src/index.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cog-accept-'))
const contractRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cog-contracts-'))
process.env.COG_CONTRACT_DIR = contractRoot
let n = 0
let cid = 0
const sub = () => { const d = path.join(root, 't' + (++n)); fs.mkdirSync(d, { recursive: true }); return d }
const cases = []
const test = (name, fn) => cases.push({ name, fn })
const ctxNoUI = { get: () => undefined }
const ctxWith = uq => ({ get: name => (name === 'userQuestions' ? uq : undefined) })
const contractPath = d => path.join(d, '.cog', 'contract.json')
const mkdirCog = d => fs.mkdirSync(path.join(d, '.cog'), { recursive: true })
const machine = (nodes, author = 'human') => {
  const f = path.join(contractRoot, `c${++cid}.json`)
  fs.writeFileSync(f, JSON.stringify({ version: 1, author, nodes }))
  return f
}
const pointer = (d, nodes, author) => {
  mkdirCog(d)
  const f = machine(nodes, author)
  fs.writeFileSync(contractPath(d), JSON.stringify({ path: f, digest: _internal.digestOfNodes(nodes) }))
  return f
}
const inline = (d, nodes) => {
  mkdirCog(d)
  fs.writeFileSync(contractPath(d), JSON.stringify({ version: 1, nodes }))
}
const resolve = (d, nodes, ctx = ctxNoUI, exec = {}) => _internal.resolveAcceptance(ctx, exec, d, nodes)
const planFrom = async (d, nodes, budget, ctx = ctxNoUI, exec = {}) => {
  const meta = await resolve(d, nodes, ctx, exec)
  return cogPlan(d, meta.nodes, budget, meta)
}
const clearMode = () => { delete process.env.COG_ACCEPT_MODE }

// 1. lint 拒绝 trivially true
test('lint rejects trivially true verify', () => {
  const d = sub()
  assert.equal(_internal.lintVerify(d, 'true').ok, false)
  assert.equal(_internal.lintVerify(d, 'exit 0').ok, false)
  assert.equal(_internal.lintVerify(d, 'node -e "process.exit(0)"').ok, false)
})

// 2. lint 接受脚本型 verify（不要求此刻存在）
test('lint accepts script verify', () => {
  assert.equal(_internal.lintVerify(sub(), 'node verify/n1.mjs').ok, true)
})

// 3. lint 不再误杀短命令
test('lint accepts make and npm test', () => {
  const d = sub()
  assert.equal(_internal.lintVerify(d, 'make').ok, true)
  assert.equal(_internal.lintVerify(d, 'npm t').ok, true)
})

// 4. 契约提供 accept/verify（指针式）
test('contract supplies accept and verify', async () => {
  const d = sub()
  pointer(d, [{ id: 'n1', goal: 'g', accept: 'contract accept', verify: 'node v.mjs' }])
  const out = await planFrom(d, [{ id: 'n1' }])
  assert.match(out, /source=contract/)
  const st = JSON.parse(fs.readFileSync(path.join(d, '.cog/task.json'), 'utf8'))
  assert.equal(st.nodes[0].accept, 'contract accept')
  assert.equal(st.nodes[0].acceptSource, 'contract')
  assert.equal(st.nodes[0].unreviewed, false)
})

// 5. 契约外节点被拒
test('contract rejects unknown node', async () => {
  const d = sub()
  pointer(d, [{ id: 'n1', goal: 'g', accept: 'a', verify: '' }])
  await assert.rejects(() => planFrom(d, [{ id: 'n2' }]), /not in the contract/)
})

// 6. accept 与契约不一致被拒
test('contract rejects conflicting accept', async () => {
  const d = sub()
  pointer(d, [{ id: 'n1', goal: 'g', accept: 'a', verify: '' }])
  await assert.rejects(() => planFrom(d, [{ id: 'n1', accept: 'weaker' }]), /differs from the contract/)
})

// 7. verify 与契约不一致被拒
test('contract rejects conflicting verify', async () => {
  const d = sub()
  pointer(d, [{ id: 'n1', goal: 'g', accept: 'a', verify: 'node v.mjs' }])
  await assert.rejects(() => planFrom(d, [{ id: 'n1', verify: 'true' }]), /verify differs from the contract/)
})

// 8. 指针摘要校验
test('contract reference digest is checked', async () => {
  const d = sub()
  const nodes = [{ id: 'n1', goal: 'g', accept: 'a', verify: '' }]
  const f = machine(nodes)
  mkdirCog(d)
  fs.writeFileSync(contractPath(d), JSON.stringify({ path: f, digest: 'deadbeef' }))
  await assert.rejects(() => planFrom(d, [{ id: 'n1' }]), /digest mismatch/)
  fs.writeFileSync(contractPath(d), JSON.stringify({ path: f, digest: _internal.digestOfNodes(nodes) }))
  assert.match(await planFrom(d, [{ id: 'n1' }]), /source=contract/)
})

// 9. 契约必须在机器级目录
test('contract outside the contract dir is rejected', async () => {
  const d = sub()
  const outside = path.join(root, `outside-${++cid}.json`)
  const nodes = [{ id: 'n1', goal: 'g', accept: 'a', verify: '' }]
  fs.writeFileSync(outside, JSON.stringify({ version: 1, author: 'human', nodes }))
  mkdirCog(d)
  fs.writeFileSync(contractPath(d), JSON.stringify({ path: outside, digest: _internal.digestOfNodes(nodes) }))
  await assert.rejects(() => planFrom(d, [{ id: 'n1' }]), /must live in/)
})

// 10. 导出草稿不能直接当契约
test('export draft is not accepted as a contract', async () => {
  const d = sub()
  const nodes = [{ id: 'n1', goal: 'g', accept: 'a', verify: '' }]
  const f = machine(nodes, 'export')
  mkdirCog(d)
  fs.writeFileSync(contractPath(d), JSON.stringify({ path: f }))
  await assert.rejects(() => planFrom(d, [{ id: 'n1' }]), /exported drafts are not contracts/)
})

// 11. 内联契约被拒
test('inline contract nodes are rejected', async () => {
  const d = sub()
  inline(d, [{ id: 'n1', goal: 'g', accept: 'a', verify: '' }])
  await assert.rejects(() => planFrom(d, [{ id: 'n1' }]), /inline contracts are not accepted/)
})

// 12. strict 无契约 → 拒绝
test('strict without contract refuses', async () => {
  process.env.COG_ACCEPT_MODE = 'strict'
  await assert.rejects(() => planFrom(sub(), [{ id: 'n1', goal: 'g', accept: 'a' }]), /strict/)
  clearMode()
})

// 13. mixed 标记 unreviewed
test('mixed marks nodes unreviewed', async () => {
  process.env.COG_ACCEPT_MODE = 'mixed'
  const d = sub()
  await planFrom(d, [{ id: 'n1', goal: 'g', accept: 'a' }])
  const st = JSON.parse(fs.readFileSync(path.join(d, '.cog/task.json'), 'utf8'))
  assert.equal(st.nodes[0].acceptSource, 'agent')
  assert.equal(st.nodes[0].unreviewed, true)
  clearMode()
})

// 14. strict 下 unreviewed 不能完成
test('strict refuses unreviewed completion', async () => {
  process.env.COG_ACCEPT_MODE = 'mixed'
  const d = sub()
  await planFrom(d, [{ id: 'n1', goal: 'g', accept: 'a' }])
  fs.writeFileSync(path.join(d, 'out.txt'), 'x')
  process.env.COG_ACCEPT_MODE = 'strict'
  assert.throws(() => cogDone(d, 'n1', [{ type: 'file', ref: 'out.txt' }]), /unreviewed/)
  clearMode()
})

// 15. 改 accept → 拒绝并留痕
test('accept tampering is detected', async () => {
  const d = sub()
  pointer(d, [{ id: 'n1', goal: 'g', accept: 'strong accept', verify: '' }])
  await planFrom(d, [{ id: 'n1' }])
  const p = path.join(d, '.cog/task.json')
  const st = JSON.parse(fs.readFileSync(p, 'utf8'))
  st.nodes[0].accept = 'weaker accept'
  fs.writeFileSync(p, JSON.stringify(st, null, 2))
  fs.writeFileSync(path.join(d, 'out.txt'), 'x')
  assert.throws(() => cogDone(d, 'n1', [{ type: 'file', ref: 'out.txt' }]), /changed since approval/)
  assert.match(fs.readFileSync(path.join(d, '.cog/decisions.jsonl'), 'utf8'), /accept_tampered/)
})

// 16. 契约改动 → 拒绝并留痕
test('contract change is detected', async () => {
  const d = sub()
  const f = pointer(d, [{ id: 'n1', goal: 'g', accept: 'strong', verify: '' }])
  await planFrom(d, [{ id: 'n1' }])
  fs.writeFileSync(f, JSON.stringify({ version: 1, author: 'human', nodes: [{ id: 'n1', goal: 'g', accept: 'weaker', verify: '' }] }))
  fs.writeFileSync(path.join(d, 'out.txt'), 'x')
  assert.throws(() => cogDone(d, 'n1', [{ type: 'file', ref: 'out.txt' }]), /contract (changed|cannot be trusted)/)
  assert.match(fs.readFileSync(path.join(d, '.cog/decisions.jsonl'), 'utf8'), /contract_(changed|error)/)
})

// 17. 删掉契约指针 → 拒绝并留痕
test('missing contract is detected', async () => {
  const d = sub()
  pointer(d, [{ id: 'n1', goal: 'g', accept: 'a', verify: '' }])
  await planFrom(d, [{ id: 'n1' }])
  fs.rmSync(contractPath(d))
  fs.writeFileSync(path.join(d, 'out.txt'), 'x')
  assert.throws(() => cogDone(d, 'n1', [{ type: 'file', ref: 'out.txt' }]), /contract .*missing/)
  assert.match(fs.readFileSync(path.join(d, '.cog/decisions.jsonl'), 'utf8'), /contract_missing/)
  assert.match(cogStatus(d), /CONTRACT MISSING/)
})

// 18. 导出：写入且拒绝覆盖
test('export contract writes and refuses overwrite', async () => {
  process.env.COG_ACCEPT_MODE = 'mixed'
  const d = sub()
  await planFrom(d, [{ id: 'n1', goal: 'g', accept: 'a' }])
  assert.match(cogExportContract(d), /exported 1 node/)
  assert.ok(fs.existsSync(path.join(d, '.cog/contract.export.json')))
  assert.throws(() => cogExportContract(d), /refusing to overwrite/)
  clearMode()
})

// 19. status 展示来源与摘要
test('status shows source and digest', async () => {
  const d = sub()
  pointer(d, [{ id: 'n1', goal: 'g', accept: 'a', verify: '' }])
  await planFrom(d, [{ id: 'n1' }])
  const s = cogStatus(d)
  assert.match(s, /source=contract/)
  assert.match(s, /digest=[0-9a-f]{8}/)
})

// 20. 批准通过 → source=human
test('approval accept marks human source', async () => {
  const uq = { ask: async () => ({ answers: [{ selected: ['批准'] }] }) }
  const d = sub()
  const out = await planFrom(d, [{ id: 'n1', goal: 'g', accept: 'a' }], undefined, ctxWith(uq))
  assert.match(out, /source=human/)
})

// 21. 批准拒绝 → 不建图
test('approval reject refuses the plan', async () => {
  const uq = { ask: async () => ({ answers: [{ selected: ['拒绝'] }] }) }
  await assert.rejects(() => planFrom(sub(), [{ id: 'n1', goal: 'g', accept: 'a' }], undefined, ctxWith(uq)), /rejected/)
})

// 22. NO_PROVIDER（按 code）→ 降级到 mixed
test('NO_PROVIDER code degrades to mixed', async () => {
  const uq = { ask: async () => { const e = new Error('no user-questions answerer accepted the request'); e.code = 'NO_PROVIDER'; throw e } }
  const d = sub()
  const out = await planFrom(d, [{ id: 'n1', goal: 'g', accept: 'a' }], undefined, ctxWith(uq))
  assert.match(out, /source=agent/)
})

// 23. DELEGATED_CALLER（按 code）→ 降级
test('DELEGATED_CALLER code degrades to mixed', async () => {
  const uq = { ask: async () => { const e = new Error('human interaction is unavailable while the calling agent is owned by another live agent'); e.code = 'DELEGATED_CALLER'; throw e } }
  const d = sub()
  const out = await planFrom(d, [{ id: 'n1', goal: 'g', accept: 'a' }], undefined, ctxWith(uq))
  assert.match(out, /source=agent/)
})

// 24. ASK_ABORTED 不降级，原样抛
test('ASK_ABORTED is not degraded', async () => {
  const uq = { ask: async () => { const e = new Error('ask aborted'); e.code = 'ASK_ABORTED'; throw e } }
  await assert.rejects(() => planFrom(sub(), [{ id: 'n1', goal: 'g', accept: 'a' }], undefined, ctxWith(uq)), /aborted/)
})

// 25. 契约目录内 junction 指向外部 → 拒绝
test('junction inside the contract dir is rejected', async () => {
  const d = sub()
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cog-outside-'))
  fs.writeFileSync(path.join(outsideDir, 'c.json'), JSON.stringify({ version: 1, author: 'human', nodes: [{ id: 'n1', goal: 'g', accept: 'a', verify: '' }] }))
  const link = path.join(contractRoot, 'leak')
  try { fs.symlinkSync(outsideDir, link, 'junction') } catch { return } // 平台不支持则跳过
  mkdirCog(d)
  fs.writeFileSync(contractPath(d), JSON.stringify({ path: path.join(link, 'c.json') }))
  await assert.rejects(() => planFrom(d, [{ id: 'n1' }]), /must live in/)
  fs.rmSync(link, { recursive: true, force: true })
})

// 26. plan 输出与 status 都带契约路径（审计锚点）
test('plan output and status carry the contract path', async () => {
  const d = sub()
  const f = pointer(d, [{ id: 'n1', goal: 'g', accept: 'a', verify: '' }])
  const out = await planFrom(d, [{ id: 'n1' }])
  assert.match(out, /contract=.*\.json/)
  assert.match(cogStatus(d), /contract ok/)
  const st = JSON.parse(fs.readFileSync(path.join(d, '.cog', 'task.json'), 'utf8'))
  assert.equal(st.contractPath, fs.realpathSync.native(f))
})

// runner
let pass = 0, fail = 0
for (const c of cases) {
  try { await c.fn(); pass++; console.log('PASS', c.name) }
  catch (e) { fail++; console.log('FAIL', c.name, '—', e.message) }
}
clearMode()
fs.rmSync(root, { recursive: true, force: true })
fs.rmSync(contractRoot, { recursive: true, force: true })
console.log(`\n${pass}/${cases.length} passed`)
process.exit(fail ? 1 : 0)
