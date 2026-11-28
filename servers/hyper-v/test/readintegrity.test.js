// MC-1600: vm_read_out returned the wrong bytes under headers naming the right range. hv.ps1's guest-read dispatcher
// built the guest's arguments without offset, so every guest read was from the file's start: an offset read gave the
// file's first bytes, and a read past READ_PART_BYTES (the helper reads on in 2 MB calls, each from an offset) repeated
// them. Proved here three ways, each against SHA-256 hashes of the files' bytes:
// - hv.ps1 for real (Windows PowerShell 5.1): its $GuestReadArgs and $GuestRead, as the dispatcher runs them, driven by
//   the helper's own readParts across the 2 MB boundary, from offsets, and with several files in one call;
// - through server.js against the stub Hyper-V: each reply's header names exactly the bytes it carries;
// - a guest that reads from the wrong place, bytes changed on the way, or no hash: the read fails, never a success.
const test = require('node:test')
const assert = require('assert')
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const { spawnSync } = require('child_process')
const { T, scratch, withPool } = require('./helpers')
const { server } = require('../client')
const { Helper, READ_PART_BYTES, READ_TOTAL_MAX, checkedPiece } = require('../helper/core')
const { ps51Env } = require('../helper/hv')

const MB = 1024 * 1024
const sha = b => crypto.createHash('sha256').update(b).digest('hex')
const TITLE = /^--- (\S+)(?: \((?:bytes (\d+)-(\d+) of (\d+))?(?:; read on with offset: (\d+))?(?:; )?(base64)?\))? ---\n/
const HV = fs.readFileSync(path.join(__dirname, '..', 'helper', 'hv.ps1'), 'utf8')
const block = name => { const s = HV.indexOf(`\n$${name} = {`); const e = s < 0 ? -1 : HV.indexOf('\n}\n', s + 1); return e < 0 ? null : HV.slice(s + 1, e + 3) }

/** Deterministic bytes that differ at every offset a repeat could hide behind (no period of 2 MB or less). */
function bytesOf(n, seed) {
  const out = Buffer.alloc(n)
  let x = seed >>> 0 || 1
  for (let i = 0; i < n; i++) { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; out[i] = x & 0xff }
  return out
}

test('MC-1600: the guest-read dispatcher passes offset (through $GuestReadArgs, the block the next test runs)', () => {
  const at = HV.indexOf("'guest-read' {")
  assert.ok(at > 0)
  const body = HV.slice(at, HV.indexOf('\n    }\n', at))
  assert.match(body, /\$j = & \$GuestReadArgs \$a\n/, body)
  assert.match(body, /-ScriptBlock \$GuestRead -ArgumentList \$j/)
  assert.match(block('GuestReadArgs'), /offset = \[long\]\$a\.offset/)
})

test('MC-1600: hv.ps1 for real, driven by readParts: offsets, the 2 MB boundary and several files in one call match their hashes', { skip: process.platform !== 'win32' }, async () => {
  const sc = scratch('read-integrity-ps')
  const out = path.join(sc.dir, 'out')
  fs.mkdirSync(out, { recursive: true })
  const q = s => s.replace(/'/g, "''")
  const files = { 'five.bin': bytesOf(5_000_000, 1), 'p1.bin': bytesOf(2_000_000, 2), 'p2.bin': bytesOf(2_000_000, 3), 'p3.bin': bytesOf(2_000_000, 4), 'p4.bin': bytesOf(2_000_000, 5) }
  for (const [n, b] of Object.entries(files)) fs.writeFileSync(path.join(out, n), b)
  const read = block('GuestRead').replace("$root = 'C:\\out'", `$root = '${q(out)}'`)
  assert.ok(read.includes(q(out)))
  // One guest-read as hv.ps1 runs it: its arguments from ConvertFrom-Json (as $in.args), through $GuestReadArgs into
  // $GuestRead, the answer written as Answer writes it.
  const harness = path.join(sc.dir, 'h.ps1')
  fs.writeFileSync(harness, `$ErrorActionPreference = 'Stop'
${block('GuestReadArgs')}
${read}
$a = ([IO.File]::ReadAllText($args[0]) | ConvertFrom-Json).args
$j = & $GuestReadArgs $a
[Console]::Out.WriteLine('HVJSON:' + (ConvertTo-Json -InputObject (& $GuestRead $j) -Depth 8 -Compress))
`)
  const calls = []
  let n = 0
  const hv = async (op, args) => {
    assert.strictEqual(op, 'guest-read')
    const inFile = path.join(sc.dir, `in-${n++}.json`)
    fs.writeFileSync(inFile, JSON.stringify({ op, args }))
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', harness, inFile], { encoding: 'utf8', env: ps51Env(), timeout: T.spawnMs, windowsHide: true, maxBuffer: 64 * MB })
    const line = (r.stdout || '').split(/\r?\n/).reverse().find(l => l.startsWith('HVJSON:'))
    assert.ok(line, `no answer: ${r.stderr}`)
    const ans = JSON.parse(line.slice(7))
    const got = [].concat(ans.files || [])
    calls.push({ offset: args.offset, files: got.map(f => [f.path, f.offset, f.bytes]) })
    for (const f of got) assert.strictEqual(f.sha256, sha(Buffer.from(f.data, 'base64')), 'the guest hashes what it sends')
    return { files: got }
  }
  const h = { hv }
  const readParts = args => Helper.prototype.readParts.call(h, { paths: args.paths, offset: args.offset || 0, maxBytes: (args.offset || 0) + args.maxBytes, maxTotalBytes: args.maxTotalBytes })
  // Whole, across the 2 MB boundary: three guest calls, each from where the last stopped.
  const whole = await readParts({ paths: ['five.bin'], maxBytes: 6 * MB, maxTotalBytes: 6 * MB })
  assert.strictEqual(sha(Buffer.from(whole.files[0].data, 'base64')), sha(files['five.bin']), 'the whole 5,000,000 bytes match the file')
  assert.deepStrictEqual(calls.map(c => c.files[0][1]), [0, READ_PART_BYTES, 2 * READ_PART_BYTES], 'the guest read from each offset asked')
  // From offsets, as CL-423 read: each part is the file's bytes at that offset.
  calls.length = 0
  for (const at of [1_000_000, 2_097_151, 3_500_000]) {
    const r = await readParts({ paths: ['five.bin'], offset: at, maxBytes: 3 * MB, maxTotalBytes: 3 * MB })
    const buf = Buffer.from(r.files[0].data, 'base64')
    assert.strictEqual(r.files[0].offset, at)
    assert.strictEqual(sha(buf), sha(files['five.bin'].subarray(at, at + buf.length)), `the bytes from ${at}`)
    assert.strictEqual(buf.length, Math.min(3 * MB, files['five.bin'].length - at))
  }
  // Four 2,000,000-byte files in one call: each whole and its own.
  const four = await readParts({ paths: ['p1.bin', 'p2.bin', 'p3.bin', 'p4.bin'], maxBytes: 2_000_000, maxTotalBytes: 8_000_000 })
  assert.deepStrictEqual(four.files.map(f => [f.path, f.bytes, f.sha256]), ['p1.bin', 'p2.bin', 'p3.bin', 'p4.bin'].map(p => [p, 2_000_000, sha(files[p])]))
  for (const f of four.files) assert.strictEqual(sha(Buffer.from(f.data, 'base64')), sha(files[f.path]), f.path)
})

async function running(t, name) {
  const sc = scratch(name)
  const { h } = await withPool(sc, 1)
  await h.stop()
  const env = { ...sc.env, HYPERV_MCP_ENABLED: '1', HYPERV_MCP_MODE: 'direct', USERPROFILE: path.join(sc.dir, 'home') }
  const s = server(env, { roots: [sc.builds] })
  t.after(() => s.close())
  assert.match((await s.call('vm_acquire', { minutes: 30 })).text, /Leased hvmcp-/)
  let started = await s.call('vm_start', { build: path.join(sc.builds, 'app') })
  for (let i = 0; i < 60 && /still in progress/.test(started.text); i++) started = await s.call('vm_wait')
  assert.match(started.text, /build copied in/)
  const put = files => sc.patchStub(st => { const vm = Object.values(st.vms).find(v => v.state === 'Running'); for (const [p, b] of Object.entries(files)) vm.disk[`C:\\out\\${p}`] = b.toString('base64') })
  return { sc, s, put }
}

/** Each base64 part of a reply: its path, the range its header names, and its bytes. */
function parts(r) {
  return r.content.filter(c => c.type === 'text' && c.text.startsWith('--- ')).map(c => {
    const m = TITLE.exec(c.text)
    assert.ok(m && m[6] === 'base64', c.text.slice(0, 200))
    const buf = Buffer.from(c.text.slice(m[0].length), 'base64')
    const from = m[2] === undefined ? 0 : Number(m[2])
    const to = m[3] === undefined ? buf.length : Number(m[3])
    assert.strictEqual(to - from, buf.length, `${m[0]}: its header's range is the bytes it carries`)
    return { path: m[1], from, to, size: m[4] === undefined ? buf.length : Number(m[4]), next: m[5] === undefined ? null : Number(m[5]), buf }
  })
}

test('MC-1600: through the server, every base64 part is the guest file\'s bytes at the range its header names (offsets, past 2 MB, several files)', async t => {
  const { s, put } = await running(t, 'ri-server')
  const big = bytesOf(13_000_000, 7)
  const five = bytesOf(5_000_000, 8)
  const ps = [9, 10, 11, 12].map(seed => bytesOf(2_000_000, seed))
  put({ 'big.bin': big, 'five.bin': five, 'p1.bin': ps[0], 'p2.bin': ps[1], 'p3.bin': ps[2], 'p4.bin': ps[3] })
  // CL-423's reads, scaled: offsets every 6,000,000 bytes, maxBytes 6,000,000; the last one stops at the file's end.
  for (const at of [0, 6_000_000, 12_000_000]) {
    const r = await s.call('vm_read_out', { paths: ['big.bin'], base64: true, maxBytes: 6_000_000, maxTotalBytes: 6_000_000, ...(at ? { offset: at } : {}) })
    assert.strictEqual(r.isError, false, r.text.slice(0, 300))
    const [p] = parts(r)
    assert.strictEqual(p.from, at)
    assert.strictEqual(p.to, Math.min(at + 6_000_000, big.length))
    assert.strictEqual(sha(p.buf), sha(big.subarray(p.from, p.to)), `bytes ${p.from}-${p.to}`)
  }
  // A 5,000,000-byte file whole: past the first 2 MB too.
  const w = parts(await s.call('vm_read_out', { paths: ['five.bin'], base64: true, maxBytes: 6 * MB, maxTotalBytes: 6 * MB }))
  assert.strictEqual(w.length, 1)
  assert.strictEqual(sha(w[0].buf), sha(five))
  // Four 2,000,000-byte files in one call: each its own bytes, none missing.
  const r4 = await s.call('vm_read_out', { paths: ['p1.bin', 'p2.bin', 'p3.bin', 'p4.bin'], base64: true, maxBytes: 2_000_000, maxTotalBytes: 8_000_000 })
  const got = parts(r4)
  assert.deepStrictEqual(got.map(p => [p.path, p.buf.length, sha(p.buf)]), ['p1.bin', 'p2.bin', 'p3.bin', 'p4.bin'].map((n, i) => [n, 2_000_000, sha(ps[i])]))
  // The whole 13,000,000 bytes read on by each reply's own offset, at the most a reply takes: the parts are the file.
  const pieces = []
  let offset = 0
  for (let page = 0; page < 4 && offset !== null; page++) {
    const [p] = parts(await s.call('vm_read_out', { paths: ['big.bin'], base64: true, maxBytes: READ_TOTAL_MAX, maxTotalBytes: READ_TOTAL_MAX, ...(offset ? { offset } : {}) }))
    assert.strictEqual(p.from, offset)
    pieces.push(p.buf)
    offset = p.next
  }
  assert.strictEqual(offset, null)
  assert.strictEqual(sha(Buffer.concat(pieces)), sha(big), 'the pages put together are the file')
})

test('MC-1600: a guest that reads from the wrong place, bytes changed on the way, or no hash fail the read: never a success', async t => {
  const { sc, s, put } = await running(t, 'ri-faults')
  const five = bytesOf(5_000_000, 13)
  put({ 'five.bin': five, 'small.bin': bytesOf(1000, 14) })
  const knob = v => sc.patchStub(st => { delete st.readIgnoresOffset; delete st.readCorrupt; delete st.readNoHash; Object.assign(st, v) })
  // As hv.ps1 was: the offset dropped. A read past 2 MB and a read from an offset both fail, naming why.
  knob({ readIgnoresOffset: true })
  for (const args of [{ paths: ['five.bin'], maxBytes: 6 * MB, maxTotalBytes: 6 * MB }, { paths: ['five.bin'], offset: 1_000_000, maxBytes: MB }]) {
    const r = await s.call('vm_read_out', { ...args, base64: true })
    assert.strictEqual(r.isError, true, r.text.slice(0, 300))
    assert.match(r.text, /five\.bin couldn't be read reliably from the guest \(the guest read from byte 0, not \d+\): nothing of it was returned/)
    assert.ok(!r.text.includes('--- five.bin'), 'no part of it is sent')
  }
  knob({ readCorrupt: true })
  const bad = await s.call('vm_read_out', { paths: ['small.bin'], base64: true })
  assert.strictEqual(bad.isError, true)
  assert.match(bad.text, /small\.bin couldn't be read reliably from the guest \(the bytes that arrived don't match the SHA-256 of those the guest read\)/)
  knob({ readNoHash: true })
  assert.match((await s.call('vm_read_out', { paths: ['small.bin'], base64: true })).text, /the guest named no SHA-256 for the bytes it read/)
  knob({})
  // Round 2: an offset at or past the end is still an empty read, never an integrity failure.
  for (const at of [five.length, five.length + 1, five.length + 1_000_000]) {
    const r = await s.call('vm_read_out', { paths: ['five.bin'], base64: true, offset: at, maxBytes: MB })
    assert.strictEqual(r.isError, false, `offset ${at}: ${r.text.slice(0, 300)}`)
    assert.ok(!/couldn't be read reliably/.test(r.text), r.text.slice(0, 300))
    // Empty, so given as (empty) text: a title naming no bytes, and no offset to read on from.
    assert.strictEqual(r.content[0].text, `--- five.bin (bytes ${at}-${at} of ${five.length}) ---\n`, `offset ${at}: nothing`)
  }
  const ok = parts(await s.call('vm_read_out', { paths: ['five.bin'], base64: true, maxBytes: 6 * MB, maxTotalBytes: 6 * MB }))
  assert.strictEqual(sha(ok[0].buf), sha(five), 'and as the guest reads it, it is the file')
})

test('MC-1600: checkedPiece takes a piece only as the guest says it read it', () => {
  const b = Buffer.from('0123456789')
  const f = (o = {}) => ({ path: 'x', size: 10, offset: 2, bytes: 8, sha256: sha(b.subarray(2)), data: b.subarray(2).toString('base64'), ...o })
  assert.ok(checkedPiece(f(), 2, { hashed: true }).equals(b.subarray(2)))
  assert.throws(() => checkedPiece(f(), 0), /read from byte 2, not 0/)
  assert.throws(() => checkedPiece(f({ bytes: 7 }), 2), /read 7 bytes and 8 arrived/)
  assert.throws(() => checkedPiece(f({ sha256: sha(b) }), 2), /don't match the SHA-256/)
  assert.throws(() => checkedPiece(f({ sha256: undefined }), 2, { hashed: true }), /named no SHA-256/)
  assert.ok(checkedPiece(f({ sha256: undefined, bytes: undefined }), 2), 'a Linux dispatcher from before MC-1600: no hash to check')
  assert.throws(() => checkedPiece(f({ data: 'MjM0NTY3ODk' }), 2), /not valid base64/)
  assert.throws(() => checkedPiece(f({ size: 5 }), 2), /past its end \(5\)/)
  // Round 2: an empty piece at or past the end is an empty read (readOut's offset past the end, a file that shrank).
  for (const at of [10, 11, 50]) assert.strictEqual(checkedPiece({ path: 'x', size: 10, offset: at, data: '' }, at).length, 0, `empty at ${at}`)
  assert.strictEqual(checkedPiece({ path: 'x', size: 10, offset: 12, bytes: 0, sha256: sha(Buffer.alloc(0)), data: '' }, 12, { hashed: true }).length, 0)
  assert.throws(() => checkedPiece(f({ offset: undefined }), 2), /read from byte undefined, not 2/)
})
