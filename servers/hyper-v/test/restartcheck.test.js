// MC-1602: before a setup rerun restarts the helper (or uninstall stops it), setup lists the helper's active leases
// and runs and asks "Continue? [y/N]". The helper's status gives the list (read-only: VM, project, connection, client
// pid, since, deadline, VM running, runs in progress), tested through helper.js against the stub Hyper-V; install.ps1's
// own block (cut from the script, not elevated) then runs against that real reply with the service, its pipe and the
// prompt faked: N or Enter changes nothing, Y and -Force go on, a non-interactive session without -Force is refused,
// no leases (or a stopped service) asks nothing, and leases that can't be read are said so and asked about.
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const path = require('path')
const { spawnSync } = require('child_process')
const { T, scratch, withPool, waitFor, psEngines } = require('./helpers')

const SETUP = path.join(__dirname, '..', 'setup')
const ENGINES = psEngines()

/** A pool of 2 with two leases: connection pid 10 started and running a run (command), pid 11 acquired only. */
async function busyHelper(name, command) {
  const sc = scratch(name)
  const { h, admin } = await withPool(sc, 2)
  const a = h.conn(10); const b = h.conn(11)
  const va = (await a.request('acquire', { minutes: 30 })).data.vm
  await a.request('start')
  const run = a.request('run', { command, timeoutSec: 60 })
  run.catch(() => {}) // a run still in flight when the helper stops never settles: nothing waits on it then
  const vb = (await b.request('acquire', { minutes: 30 })).data.vm
  await waitFor(async () => (await admin.request('status')).data.leases?.some(l => l.runs === 1), T.waitForMs, 'the run to be in progress')
  const busy = await admin.request('status')
  return { sc, h, admin, a, b, va, vb, run, busy }
}

test('status lists every active lease: its VM, project, connection, client pid, since, deadline, VM running and runs in progress (MC-1602)', { timeout: T.longTestMs }, async t => {
  const { h, admin, a, b, va, vb, run, busy } = await busyHelper('restartcheck-status', 'slow 5')
  t.after(() => h.stop())
  const byVm = Object.fromEntries(busy.data.leases.map(l => [l.vm, l]))
  assert.deepStrictEqual(Object.keys(byVm).sort(), [va, vb].sort())
  const la = byVm[va]; const lb = byVm[vb]
  assert.strictEqual(la.pid, 10); assert.strictEqual(lb.pid, 11)
  assert.strictEqual(la.project, 'other')
  assert.match(la.connection, /^\d+$/); assert.notStrictEqual(la.connection, lb.connection)
  assert.ok(Date.parse(la.since) <= Date.parse(lb.since) && Date.parse(la.since) < Date.parse(la.until))
  assert.deepStrictEqual([la.vmRunning, la.runs, lb.vmRunning, lb.runs], [true, 1, false, 0])
  await run
  const after = Object.fromEntries((await admin.request('status')).data.leases.map(l => [l.vm, l]))
  assert.strictEqual(after[va].runs, 0, 'the finished run is no longer counted')
  await a.request('release'); await b.request('release')
  assert.deepStrictEqual((await admin.request('status')).data.leases, [])
})

const BLOCK = (() => {
  const src = fs.readFileSync(path.join(SETUP, 'install.ps1'), 'utf8')
  return /^# MC-1602 leases begin\r?\n([\s\S]*?)^# MC-1602 leases end/m.exec(src)
})()

test('install.ps1 reads the leases and asks before it changes anything, and has -Force (MC-1602)', () => {
  const src = fs.readFileSync(path.join(SETUP, 'install.ps1'), 'utf8')
  assert.ok(BLOCK, 'the MC-1602 block in install.ps1')
  const at = src.indexOf('# MC-1602 leases begin')
  // Before every change setup makes: the kept-pool record, an earlier uninstall's copy, storage, the service's stop.
  for (const change of ["DeleteValue('KeptPool'", 'Remove-StaleProtectedCopies', '# 1b. Storage', 'Stop-Service $svc']) {
    assert.ok(src.indexOf(change) > at, `the check comes before ${change}`)
  }
  assert.match(src, /^\s*\[switch\]\$Force\b/m)
  // uninstall.ps1 lists them in its one confirmation, before its question.
  const un = fs.readFileSync(path.join(SETUP, 'uninstall.ps1'), 'utf8')
  const confirm = /^\s*Confirm = \{[\s\S]*?^\s*\}\r?\n\s*# MC-1583: the pool changed/m.exec(un)
  assert.ok(confirm, 'uninstall.ps1\'s Confirm')
  assert.ok(confirm[0].indexOf('Read-HelperLeases') >= 0 && confirm[0].indexOf('Read-HelperLeases') < confirm[0].indexOf('Read-Host'))
})

/** Runs install.ps1's block with the service, its pipe, the helper's reply and the prompt faked. */
function runBlock(E, sc, { reply = null, service = 'Running', pipe = true, answer = '', canAsk = true, force = false }) {
  const file = path.join(sc.dir, 'block.ps1')
  const replyFile = path.join(sc.dir, 'reply.json')
  if (reply) fs.writeFileSync(replyFile, JSON.stringify(reply))
  fs.writeFileSync(file, [
    'param([switch]$Force)',
    "$ErrorActionPreference = 'Stop'",
    `. '${path.join(SETUP, 'teardown.ps1')}'`,
    'function Step($m) { Write-Host "- $m" }',
    'function Get-Service($Name, $ErrorAction) { if ($env:HV_SERVICE) { [pscustomobject]@{ Status = $env:HV_SERVICE } } }',
    "function PipeOpen { $env:HV_PIPE -eq '1' }",
    `function Invoke-Helper($op) { Get-Content -Raw -LiteralPath '${replyFile}' | ConvertFrom-Json }`,
    'function Read-Host($q) { Write-Host "ASKED: $q"; [string]$env:HV_ANSWER }',
    "function Test-CanAsk { $env:HV_CANASK -eq '1' }",
    'function Get-ClientName($id) { "client-$id.exe, started by agent.exe" }',
    // A throw (a refusal) is printed whole on one line, so PowerShell 7's wrapping of errors doesn't split it.
    'try {',
    BLOCK[1],
    '} catch { Write-Host "REFUSED: $($_.Exception.Message)"; exit 9 }',
    "Write-Host 'PROCEEDED'"
  ].join('\n'))
  const env = { ...E.env, HV_SERVICE: service, HV_PIPE: pipe ? '1' : '0', HV_ANSWER: answer, HV_CANASK: canAsk ? '1' : '0' }
  const r = spawnSync(E.exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, ...(force ? ['-Force'] : [])], { encoding: 'utf8', env })
  const out = `${r.stdout}${r.stderr}`
  return { status: r.status, out, asked: (out.match(/ASKED: /g) || []).length, proceeded: /PROCEEDED/.test(r.stdout) }
}

for (const E of ENGINES) test(`setup rerun with active leases: listed; N or Enter changes nothing, Y or -Force goes on, non-interactive is refused (PowerShell ${E.name})`, { timeout: T.longTestMs }, async t => {
  const { sc, h, va, vb, run, busy } = await busyHelper(`restartcheck-block-${E.name}`, 'sleep')
  t.after(() => h.stop())
  const QUESTION = 'ASKED: Restarting the helper ends these leases and their runs. Continue? [y/N]'

  for (const answer of ['', 'n', 'N', 'no', 'x']) {
    const r = runBlock(E, sc, { reply: busy, answer })
    assert.strictEqual(r.status, 1, `answer "${answer}": ${r.out}`)
    assert.ok(!r.proceeded, `answer "${answer}" changed nothing`)
    assert.strictEqual(r.asked, 1)
    assert.ok(r.out.includes(QUESTION), r.out)
    assert.match(r.out, /Nothing was changed: the helper keeps running, with its leases/)
  }
  const r = runBlock(E, sc, { reply: busy, answer: '' })
  // Each lease: VM, who holds it (project, connection, client pid and name), since when, and its run.
  assert.match(r.out, /restarting it ends these leases and their runs/)
  assert.match(r.out, new RegExp(`- {3}${va}: project other, connection \\d+, client pid 10 \\(client-10\\.exe, started by agent\\.exe\\); since \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d; a run in progress; lease until `))
  assert.match(r.out, new RegExp(`- {3}${vb}: project other, connection \\d+, client pid 11 \\(client-11\\.exe, started by agent\\.exe\\); since [^;]+; VM not running; lease until `))
  assert.ok(r.out.indexOf(va) < r.out.indexOf(QUESTION), 'listed before the question')

  for (const answer of ['y', 'Y', 'yes', ' y ']) {
    const y = runBlock(E, sc, { reply: busy, answer })
    assert.strictEqual(y.status, 0, `answer "${answer}": ${y.out}`)
    assert.ok(y.proceeded && y.asked === 1)
  }
  const f = runBlock(E, sc, { reply: busy, force: true, canAsk: false })
  assert.strictEqual(f.status, 0, f.out)
  assert.ok(f.proceeded && f.asked === 0)
  assert.match(f.out, new RegExp(`${va}: .*a run in progress[\\s\\S]*-Force: going ahead without asking`))

  const n = runBlock(E, sc, { reply: busy, canAsk: false, answer: 'y' })
  assert.strictEqual(n.status, 9, n.out)
  assert.ok(!n.proceeded && n.asked === 0, n.out)
  assert.match(n.out, /REFUSED: This session can't answer a question \(non-interactive\), and the helper may be in use \(above\): nothing was changed\. Run setup in an admin terminal to be asked, or pass -Force/)

  // A helper from before MC-1602 (the one this rerun replaces) gives no list: its status lines still name the leased VMs.
  const older = { ...busy, data: { ...busy.data } }
  delete older.data.leases
  const o = runBlock(E, sc, { reply: older })
  assert.strictEqual(o.status, 1, o.out)
  assert.match(o.out, new RegExp(`${va}: holder not reported by this older helper; since: not reported; VM running \\(whether a run is in progress: not reported\\)`))
  assert.match(o.out, new RegExp(`${vb}: holder not reported by this older helper; since: not reported; VM not running`))
  assert.strictEqual(o.asked, 1)
})

for (const E of ENGINES) test(`setup rerun with no leases, or a stopped helper, asks nothing; leases that can't be read are said so and asked about (PowerShell ${E.name})`, { timeout: T.longTestMs }, async t => {
  const sc = scratch(`restartcheck-idle-${E.name}`)
  const { h, admin } = await withPool(sc, 1)
  t.after(() => h.stop())
  const idle = await admin.request('status')
  assert.deepStrictEqual(idle.data.leases, [])
  for (const opts of [{ reply: idle }, { reply: idle, canAsk: false }, { service: 'Stopped', pipe: false }, { service: '', pipe: false, canAsk: false }]) {
    const r = runBlock(E, sc, opts)
    assert.strictEqual(r.status, 0, `${JSON.stringify(Object.keys(opts))}: ${r.out}`)
    assert.ok(r.proceeded && r.asked === 0, r.out)
    assert.doesNotMatch(r.out, /leases/)
  }
  // An older helper with no lease: its status lines name none.
  const older = { ...idle, data: { ...idle.data } }
  delete older.data.leases
  const o = runBlock(E, sc, { reply: older })
  assert.ok(o.proceeded && o.asked === 0, o.out)

  // Running, but its pipe isn't open (starting, or stuck), or its reply has no data: unknown, never none.
  for (const opts of [{ pipe: false }, { reply: { text: 'x' } }]) {
    const r = runBlock(E, sc, opts)
    assert.strictEqual(r.status, 1, r.out)
    assert.ok(!r.proceeded && r.asked === 1, r.out)
    assert.match(r.out, /The helper's leases couldn't be read \((the service is running but its pipe isn't open|its status reply had no data).*?\): there may be leases and runs in progress that restarting it would end/)
    const y = runBlock(E, sc, { ...opts, answer: 'y' })
    assert.ok(y.proceeded, y.out)
    const n = runBlock(E, sc, { ...opts, canAsk: false })
    assert.ok(!n.proceeded && n.asked === 0 && n.status === 9 && /REFUSED: /.test(n.out), n.out)
  }
})
