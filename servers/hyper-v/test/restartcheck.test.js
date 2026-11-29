// MC-1602: before a setup rerun restarts the helper (or uninstall stops it), setup lists the helper's active leases
// and runs and asks "Continue? [y/N]". The helper's status gives the list (read-only: VM, project, connection, client
// pid, since, deadline, VM running, runs in progress), tested through helper.js against the stub Hyper-V, with a run
// held in progress by a gate; install.ps1's own block (cut from the script, not elevated) then runs against that real
// reply with the service, its pipe and the prompt faked: N or Enter changes nothing, Y and -Force go on, a
// non-interactive session without -Force is refused, no leases (or no service) asks nothing, and leases that can't be
// read (a stopped service, a closed pipe, a reply without data, and through the real, bounded Read-HelperStatus a pipe
// that accepts and never answers, hangs up, or isn't there) are said so and asked about.
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const net = require('net')
const path = require('path')
const { spawn } = require('child_process')
const { T, scratch, withPool, waitFor, psEngines } = require('./helpers')

const SETUP = path.join(__dirname, '..', 'setup')
const ENGINES = psEngines()

/**
 * A pool of 2 with two leases: connection pid 10 started, with a run in progress held by a gate (the stub's "gate
 * <file>" finishes only once the file exists: open() makes it), pid 11 acquired only.
 */
async function busyHelper(name) {
  const sc = scratch(name)
  const gate = path.join(sc.dir, 'run-gate')
  const { h, admin } = await withPool(sc, 2)
  const a = h.conn(10); const b = h.conn(11)
  const va = (await a.request('acquire', { minutes: 30 })).data.vm
  await a.request('start')
  const run = a.request('run', { command: `gate ${gate}`, timeoutSec: 600 })
  run.catch(() => {}) // a run still in flight when the helper stops never settles: nothing waits on it then
  const vb = (await b.request('acquire', { minutes: 30 })).data.vm
  await waitFor(async () => (await admin.request('status')).data.leases?.some(l => l.runs === 1), T.waitForMs, 'the run to be in progress')
  const busy = await admin.request('status')
  return { sc, h, admin, a, b, va, vb, run, busy, open: () => fs.writeFileSync(gate, 'open') }
}

test('status lists every active lease: its VM, project, connection, client pid, since, deadline, VM running and runs in progress (MC-1602)', { timeout: T.longTestMs }, async t => {
  const { h, admin, a, b, va, vb, run, busy, open } = await busyHelper('restartcheck-status')
  t.after(() => h.stop())
  const byVm = Object.fromEntries(busy.data.leases.map(l => [l.vm, l]))
  assert.deepStrictEqual(Object.keys(byVm).sort(), [va, vb].sort())
  const la = byVm[va]; const lb = byVm[vb]
  assert.strictEqual(la.pid, 10); assert.strictEqual(lb.pid, 11)
  assert.strictEqual(la.project, 'other')
  assert.match(la.connection, /^\d+$/); assert.notStrictEqual(la.connection, lb.connection)
  assert.ok(Date.parse(la.since) <= Date.parse(lb.since) && Date.parse(la.since) < Date.parse(la.until))
  assert.deepStrictEqual([la.vmRunning, la.runs, lb.vmRunning, lb.runs], [true, 1, false, 0])
  const still = (await admin.request('status')).data.leases.find(l => l.vm === va)
  assert.strictEqual(still.runs, 1, 'held by its gate: still in progress')
  open()
  assert.match((await run).text, /^Exit code 0\.\n--- stdout ---\ngate done/)
  const after = Object.fromEntries((await admin.request('status')).data.leases.map(l => [l.vm, l]))
  assert.strictEqual(after[va].runs, 0, 'the finished run is no longer counted')
  await a.request('release'); await b.request('release')
  assert.deepStrictEqual((await admin.request('status')).data.leases, [])
})

const BLOCK = (() => {
  const src = fs.readFileSync(path.join(SETUP, 'install.ps1'), 'utf8')
  return /^# MC-1602 leases begin\r?\n([\s\S]*?)^# MC-1602 leases end/m.exec(src)
})()

test('install.ps1 reads the leases and asks before it changes anything, and has -Force; uninstall lists them first (MC-1602)', () => {
  const src = fs.readFileSync(path.join(SETUP, 'install.ps1'), 'utf8')
  assert.ok(BLOCK, 'the MC-1602 block in install.ps1')
  assert.match(BLOCK[1], /Read-HelperStatus/, 'the bounded status read')
  const at = src.indexOf('# MC-1602 leases begin')
  // Before every change setup makes: the kept-pool record, an earlier uninstall's copy, storage, the service's stop.
  for (const change of ["DeleteValue('KeptPool'", 'Remove-StaleProtectedCopies', '# 1b. Storage', 'Stop-Service $svc']) {
    assert.ok(src.indexOf(change) > at, `the check comes before ${change}`)
  }
  assert.match(src, /^\s*\[switch\]\$Force\b/m)
  // uninstall.ps1 lists them in its one confirmation, through the same bounded read, before its question.
  const un = fs.readFileSync(path.join(SETUP, 'uninstall.ps1'), 'utf8')
  const confirm = /^\s*Confirm = \{[\s\S]*?^\s*\}\r?\n\s*# MC-1583: the pool changed/m.exec(un)
  assert.ok(confirm, 'uninstall.ps1\'s Confirm')
  const c = confirm[0]
  assert.ok(c.indexOf('Read-HelperLeases') >= 0 && c.indexOf('Read-HelperLeases') < c.indexOf('Read-Host'))
  assert.ok(c.indexOf('Read-HelperStatus') > c.indexOf('Read-HelperLeases') && c.indexOf('Read-HelperStatus') < c.indexOf('Read-Host'))
  // Round 2: its earlier status read, before the question (HelperStatus), is bounded too (units.test.js runs it in
  // Invoke-Teardown's order against a pipe that never answers).
  const hs = /^\s*HelperStatus = \{[\s\S]*?^\s*\}\r?\n/m.exec(un)
  assert.ok(hs, 'uninstall.ps1\'s HelperStatus')
  assert.match(hs[0], /Get-HelperSummary \{ Read-HelperStatus \}/)
  assert.doesNotMatch(hs[0], /Invoke-Helper/)
})

/**
 * Runs install.ps1's block with the service, its pipe, the helper's reply and the prompt faked; pipeName: the real
 * Read-HelperStatus instead, against that pipe, bounded at 1 s. Async, so a pipe this process serves is served.
 */
async function runBlock(E, sc, { reply = null, service = 'Running', pipe = true, answer = '', canAsk = true, force = false, pipeName = '' }) {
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
    '$realRead = ${function:Read-HelperStatus}',
    `function Read-HelperStatus { if ($env:HV_PIPENAME) { & $realRead -TimeoutMs 1000 -PipeName $env:HV_PIPENAME } else { Get-Content -Raw -LiteralPath '${replyFile}' | ConvertFrom-Json } }`,
    'function Read-Host($q) { Write-Host "ASKED: $q"; [string]$env:HV_ANSWER }',
    "function Test-CanAsk { $env:HV_CANASK -eq '1' }",
    'function Get-ClientName($id) { "client-$id.exe, started by agent.exe" }',
    // A throw (a refusal) is printed whole on one line, so PowerShell 7's wrapping of errors doesn't split it.
    'try {',
    BLOCK[1],
    '} catch { Write-Host "REFUSED: $($_.Exception.Message)"; exit 9 }',
    "Write-Host 'PROCEEDED'"
  ].join('\n'))
  const env = { ...E.env, HV_SERVICE: service, HV_PIPE: pipe ? '1' : '0', HV_ANSWER: answer, HV_CANASK: canAsk ? '1' : '0', HV_PIPENAME: pipeName }
  const t0 = Date.now()
  const r = await new Promise((resolve, reject) => {
    const c = spawn(E.exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, ...(force ? ['-Force'] : [])], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''; let stderr = ''
    c.stdout.on('data', d => { stdout += d }); c.stderr.on('data', d => { stderr += d })
    const kill = setTimeout(() => c.kill(), 60_000) // never a hang: a block still running then fails the test
    c.on('error', reject)
    c.on('close', status => { clearTimeout(kill); resolve({ status, stdout, stderr }) })
  })
  const out = `${r.stdout}${r.stderr}`
  return { status: r.status, out, ms: Date.now() - t0, asked: (out.match(/ASKED: /g) || []).length, proceeded: /PROCEEDED/.test(r.stdout) }
}

for (const E of ENGINES) test(`setup rerun with active leases: listed; N or Enter changes nothing, Y or -Force goes on, non-interactive is refused (PowerShell ${E.name})`, { timeout: T.longTestMs }, async t => {
  const { sc, h, va, vb, busy } = await busyHelper(`restartcheck-block-${E.name}`)
  t.after(() => h.stop())
  const QUESTION = 'ASKED: Restarting the helper ends these leases and their runs. Continue? [y/N]'

  for (const answer of ['', 'n', 'N', 'no', 'x']) {
    const r = await runBlock(E, sc, { reply: busy, answer })
    assert.strictEqual(r.status, 1, `answer "${answer}": ${r.out}`)
    assert.ok(!r.proceeded, `answer "${answer}" changed nothing`)
    assert.strictEqual(r.asked, 1)
    assert.ok(r.out.includes(QUESTION), r.out)
    assert.match(r.out, /Nothing was changed: the helper keeps running, with its leases/)
  }
  const r = await runBlock(E, sc, { reply: busy, answer: '' })
  // Each lease: VM, who holds it (project, connection, client pid and name), since when, and its run.
  assert.match(r.out, /restarting it ends these leases and their runs/)
  assert.match(r.out, new RegExp(`- {3}${va}: project other, connection \\d+, client pid 10 \\(client-10\\.exe, started by agent\\.exe\\); since \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d; a run in progress; lease until `))
  assert.match(r.out, new RegExp(`- {3}${vb}: project other, connection \\d+, client pid 11 \\(client-11\\.exe, started by agent\\.exe\\); since [^;]+; VM not running; lease until `))
  assert.ok(r.out.indexOf(va) < r.out.indexOf(QUESTION), 'listed before the question')

  for (const answer of ['y', 'Y', 'yes', ' y ']) {
    const y = await runBlock(E, sc, { reply: busy, answer })
    assert.strictEqual(y.status, 0, `answer "${answer}": ${y.out}`)
    assert.ok(y.proceeded && y.asked === 1)
  }
  const f = await runBlock(E, sc, { reply: busy, force: true, canAsk: false })
  assert.strictEqual(f.status, 0, f.out)
  assert.ok(f.proceeded && f.asked === 0)
  assert.match(f.out, new RegExp(`${va}: .*a run in progress[\\s\\S]*-Force: going ahead without asking`))

  const n = await runBlock(E, sc, { reply: busy, canAsk: false, answer: 'y' })
  assert.strictEqual(n.status, 9, n.out)
  assert.ok(!n.proceeded && n.asked === 0, n.out)
  assert.match(n.out, /REFUSED: This session can't answer a question \(non-interactive\), and the helper may be in use \(above\): nothing was changed\. Run setup in an admin terminal to be asked, or pass -Force/)

  // A helper from before MC-1602 (the one this rerun replaces) gives no list: its status lines still name the leased VMs.
  const older = { ...busy, data: { ...busy.data } }
  delete older.data.leases
  const o = await runBlock(E, sc, { reply: older })
  assert.strictEqual(o.status, 1, o.out)
  assert.match(o.out, new RegExp(`${va}: holder not reported by this older helper; since: not reported; VM running \\(whether a run is in progress: not reported\\)`))
  assert.match(o.out, new RegExp(`${vb}: holder not reported by this older helper; since: not reported; VM not running`))
  assert.strictEqual(o.asked, 1)
})

for (const E of ENGINES) test(`setup rerun with no leases, or no service, asks nothing; leases that can't be read (a stopped service, a closed pipe, one that never answers) are said so and asked about (PowerShell ${E.name})`, { timeout: T.longTestMs }, async t => {
  const sc = scratch(`restartcheck-idle-${E.name}`)
  const { h, admin } = await withPool(sc, 1)
  t.after(() => h.stop())
  const idle = await admin.request('status')
  assert.deepStrictEqual(idle.data.leases, [])
  for (const opts of [{ reply: idle }, { reply: idle, canAsk: false }, { service: '', pipe: false, canAsk: false }]) {
    const r = await runBlock(E, sc, opts)
    assert.strictEqual(r.status, 0, `${JSON.stringify(opts).slice(0, 80)}: ${r.out}`)
    assert.ok(r.proceeded && r.asked === 0, r.out)
    assert.doesNotMatch(r.out, /leases/)
  }
  // An older helper with no lease: its status lines name none.
  const older = { ...idle, data: { ...idle.data } }
  delete older.data.leases
  const o = await runBlock(E, sc, { reply: older })
  assert.ok(o.proceeded && o.asked === 0, o.out)

  // Installed but stopped; running, but its pipe isn't open (starting, or stuck); a reply with no data; and through
  // the real Read-HelperStatus, a pipe that accepts and never answers, one that hangs up, one that isn't there:
  // unknown, never none, and bounded.
  const name = `hvmcp-test-${process.pid}-${Date.now()}`
  const held = []
  const silent = net.createServer(sock => { held.push(sock) }) // accepts and reads, never answers
  const rude = net.createServer(sock => sock.destroy()) // hangs up at once
  await new Promise(resolve => silent.listen(`\\\\.\\pipe\\${name}-silent`, resolve))
  await new Promise(resolve => rude.listen(`\\\\.\\pipe\\${name}-rude`, resolve))
  t.after(() => { for (const x of held) x.destroy(); silent.close(); rude.close() })
  const cases = {
    stopped: [{ service: 'Stopped', pipe: false }, /the helper's service is stopped, so it can't be asked/],
    closed: [{ pipe: false }, /the service is running but its pipe isn't open/],
    noData: [{ reply: { text: 'x' } }, /its status reply had no data/],
    silent: [{ pipeName: `${name}-silent` }, /it didn't answer within 1 s \(it may be busy or stuck\)/],
    rude: [{ pipeName: `${name}-rude` }, /couldn't be read \((it closed the connection without answering|the connection failed \([^\n]*pipe[^\n]*\))\)/i],
    absent: [{ pipeName: `${name}-absent` }, /its pipe didn't accept a connection within 1 s/]
  }
  for (const [k, [opts, re]] of Object.entries(cases)) {
    const r = await runBlock(E, sc, opts)
    assert.strictEqual(r.status, 1, `${k}: ${r.out}`)
    assert.ok(!r.proceeded && r.asked === 1, `${k}: ${r.out}`)
    assert.match(r.out, /The helper's leases couldn't be read \(.*?\): there may be leases and runs in progress that restarting it would end/, k)
    assert.match(r.out, re, k)
    assert.ok(r.ms < 30_000, `${k}: bounded (${r.ms} ms)`)
    const y = await runBlock(E, sc, { ...opts, answer: 'y' })
    assert.ok(y.proceeded, `${k}: ${y.out}`)
    const f = await runBlock(E, sc, { ...opts, force: true, canAsk: false })
    assert.ok(f.proceeded && f.asked === 0, `${k}: ${f.out}`)
    const n = await runBlock(E, sc, { ...opts, canAsk: false })
    assert.ok(!n.proceeded && n.asked === 0 && n.status === 9 && /REFUSED: /.test(n.out), `${k}: ${n.out}`)
  }
})
