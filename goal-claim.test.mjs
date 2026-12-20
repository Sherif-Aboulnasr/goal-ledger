// Tests for goal-claim.mjs: the claim protocol plus the archive (finished sections move to
// x-GOAL-archive.md). Each test runs the real script against a throwaway git repository.
// Run: node --test goal-claim.test.mjs   (in a project: node --test scripts/__tests__/)
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const SCRIPT = [path.join(here, 'goal-claim.mjs'), path.join(here, '..', 'goal-claim.mjs')].find((p) => fs.existsSync(p))

const testRoot = fs.mkdtempSync(path.join(here, '.test-'))
after(() => fs.rmSync(testRoot, { recursive: true, force: true }))

const LEDGER = `# Test — Goal ledger

The live queue. Header text that must survive every archive run.

---

## 2026-01-01 — Finished batch (2 goals)

### Goal 1 — **Completed (2026-01-02)** — First thing

**Depends on:** none

Body of the first goal.

### Goal 2 — **Blocked (declined 2026-01-03 — not wanted)** — Second thing

**Depends on:** none

---


## 2026-01-02 — Another finished batch

### Goal 1 — **Completed (2026-01-02)** — Third thing

**Depends on:** 2026-01-01#1


---

## 2026-01-05 — Live batch

### Goal 1 — **Completed (2026-01-05)** — Done already

**Depends on:** 2026-01-01#1

### Goal 2 — Outstanding — Needs the archived goal

**Depends on:** 2026-01-01#1

**Closes:** M-0001, TODO "thing"

### Goal 3 — Outstanding — Depends on the declined goal

**Depends on:** 2026-01-01#2

---

## 2026-01-07 — Notes only

Prose with no goal headings.
`

function setup(text = LEDGER) {
  const dir = fs.mkdtempSync(path.join(testRoot, 'repo-'))
  execFileSync('git', ['init', '-q'], { cwd: dir })
  fs.writeFileSync(path.join(dir, 'x-GOAL.md'), text)
  return {
    dir,
    ledger: () => fs.readFileSync(path.join(dir, 'x-GOAL.md'), 'utf8'),
    archive: () => fs.readFileSync(path.join(dir, 'x-GOAL-archive.md'), 'utf8'),
    hasArchive: () => fs.existsSync(path.join(dir, 'x-GOAL-archive.md')),
    run: (...args) => {
      const r = spawnSync(process.execPath, [SCRIPT, ...args], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, GOAL_SESSION_ID: 'tester' },
      })
      return { code: r.status, out: r.stdout, err: r.stderr }
    },
  }
}

const sectionHeadings = (text) => text.split('\n').filter((l) => /^## \d{4}-\d{2}-\d{2} — /.test(l))

test('archive moves only finished sections, keeps the header and live work, and is idempotent', () => {
  const t = setup()
  const r = t.run('archive')
  assert.equal(r.code, 0, r.err)
  assert.match(r.out, /archived {2}2026-01-01 — Finished batch/)
  assert.match(r.out, /archived {2}2026-01-02 — Another finished batch/)

  const live = t.ledger()
  assert.deepEqual(sectionHeadings(live), ['## 2026-01-05 — Live batch', '## 2026-01-07 — Notes only'])
  assert.ok(live.startsWith('# Test — Goal ledger\n\nThe live queue.'), 'header kept')
  assert.ok(live.includes('---\n\n## 2026-01-05 — Live batch'), 'the live section follows the header separator')
  assert.ok(!/\n\n\n/.test(live), 'no runs of blank lines left behind')
  assert.ok(live.endsWith('Prose with no goal headings.\n'), 'trailing newline kept')

  const archive = t.archive()
  assert.deepEqual(sectionHeadings(archive), ['## 2026-01-01 — Finished batch (2 goals)', '## 2026-01-02 — Another finished batch'])
  assert.ok(archive.startsWith('# Goal archive'))
  assert.ok(archive.includes('Body of the first goal.'))

  const again = t.run('archive')
  assert.equal(again.code, 0)
  assert.match(again.out, /nothing to archive/)
  assert.equal(t.ledger(), live)
  assert.equal(t.archive(), archive)
})

test('old "Blocked (declined …)" headings read as declined', () => {
  const t = setup()
  const { goals } = JSON.parse(t.run('status', '--json').out)
  assert.equal(goals.find((g) => g.id === '2026-01-01#2').state, 'declined')
  assert.equal(goals.find((g) => g.id === '2026-01-01#1').state, 'completed')
})

test('a live goal can depend on an archived one', () => {
  const t = setup()
  t.run('archive')
  const s = JSON.parse(t.run('status', '--json').out)
  assert.equal(s.archive.goals, 3)
  const g2 = s.goals.find((g) => g.id === '2026-01-05#2')
  assert.deepEqual(g2.unmetDeps, [])
  assert.equal(g2.claimable, true)
  const claim = t.run('claim', '2026-01-05#2')
  assert.equal(claim.code, 0, claim.err)
  assert.match(t.ledger(), /### Goal 2 — IN PROGRESS \(claimed \d{4}-\d{2}-\d{2} by tester\) — Needs the archived goal/)
})

test('complete prints the Closes line and archives the section only once it is finished', () => {
  const t = setup()
  t.run('archive')
  t.run('claim', '2026-01-05#2')
  const done = t.run('complete', '2026-01-05#2')
  assert.equal(done.code, 0, done.err)
  assert.match(done.out, /closes {4}M-0001, TODO "thing"/)
  assert.doesNotMatch(done.out, /^ {2}archived {2}/m)
  assert.ok(t.ledger().includes('## 2026-01-05 — Live batch'), 'goal 3 is still live')

  const declined = t.run('decline', '2026-01-05#3', '--note', 'owner (2026-01-06): not this term')
  assert.equal(declined.code, 0, declined.err)
  assert.match(declined.out, /archived {2}2026-01-05 — Live batch \(3 goals\)/)
  assert.ok(!t.ledger().includes('## 2026-01-05'), 'section left the ledger')
  const archive = t.archive()
  assert.ok(archive.includes('### Goal 3 — **Declined (') && archive.includes(': owner 2026-01-06: not this term)** — Depends on the declined goal'))
  assert.ok(archive.includes('### Goal 2 — **Completed ('))
})

test('the last completion archives its section automatically', () => {
  const t = setup(`# L

## 2026-02-01 — Solo batch

### Goal 1 — Outstanding — Only goal

**Depends on:** none
`)
  t.run('claim', '#1')
  const r = t.run('complete', '#1')
  assert.equal(r.code, 0, r.err)
  assert.match(r.out, /archived {2}2026-02-01 — Solo batch \(1 goals\)/)
  assert.deepEqual(sectionHeadings(t.ledger()), [])
  assert.match(t.archive(), /### Goal 1 — \*\*Completed \(\d{4}-\d{2}-\d{2}\)\*\* — Only goal/)
})

test('verify flags finished sections, goal-less sections and dependencies on declined goals', () => {
  const t = setup()
  const r = t.run('verify')
  assert.equal(r.code, 0, 'warnings alone do not fail')
  assert.match(r.err, /section 2026-01-01 — Finished batch.*is finished but still in the ledger — run archive/)
  assert.match(r.err, /section 2026-01-07 — Notes only has no "### Goal N" headings/)
  assert.match(r.err, /2026-01-05#3: depends on declined 2026-01-01#2/)
  assert.equal(t.run('verify', '--strict').code, 1)
})

test('archive --section moves a goal-less section and refuses one with live work', () => {
  const t = setup()
  const notes = t.run('archive', '--section', '2026-01-07')
  assert.equal(notes.code, 0, notes.err)
  assert.match(notes.out, /archived {2}2026-01-07 — Notes only \(0 goals\)/)
  const live = t.run('archive', '--section', '2026-01-05')
  assert.match(live.err, /kept {6}2026-01-05 — Live batch: 2026-01-05#2 is open, 2026-01-05#3 is open/)
  assert.ok(t.ledger().includes('## 2026-01-05 — Live batch'))
  const unknown = t.run('archive', '--section', '2030-01-01')
  assert.equal(unknown.code, 1)
  assert.match(unknown.err, /no section dated 2030-01-01/)
})

test('a live goal reusing an archived id is an error and cannot be claimed', () => {
  const t = setup()
  t.run('archive')
  fs.appendFileSync(path.join(t.dir, 'x-GOAL.md'), '\n---\n\n## 2026-01-01 — Reused date\n\n### Goal 1 — Outstanding — Clash\n\n**Depends on:** none\n')
  const v = t.run('verify')
  assert.equal(v.code, 1)
  assert.match(v.err, /duplicate goal id 2026-01-01#1: the archive already has this id/)
  const c = t.run('claim', '2026-01-01#1')
  assert.equal(c.code, 1)
  assert.match(c.err, /duplicate id/)
})

test('archived goals cannot be claimed or completed, and a leftover claim can be released', () => {
  const t = setup()
  t.run('archive')
  assert.match(t.run('claim', '2026-01-01#1').err, /archived \(completed\)/)
  assert.match(t.run('complete', '2026-01-02#1').err, /archived \(completed\)/)
  const dir = path.join(t.dir, '.git', 'goal-claims', '2026-01-01_1')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'claim.json'), JSON.stringify({ goalId: '2026-01-01#1', session: 'tester', startedAt: new Date().toISOString() }))
  assert.match(t.run('verify').err, /leftover claim on archived goal 2026-01-01#1/)
  const rel = t.run('release', '2026-01-01#1')
  assert.equal(rel.code, 0, rel.err)
  assert.ok(!fs.existsSync(dir))
})

test('decline needs a note, and the claim protocol is unchanged', () => {
  const t = setup()
  assert.match(t.run('decline', '2026-01-05#2').err, /decline needs --note/)
  assert.equal(t.run('claim', '2026-01-05#3').code, 1, 'a goal behind a declined dependency is not claimable')
  assert.equal(t.run('claim', '2026-01-05#2').code, 0)
  assert.match(t.run('claim', '2026-01-05#2').err, /already claimed by this session/)
  assert.equal(t.run('precheck', '2026-01-05#2').code, 0)
  const rel = t.run('release', '2026-01-05#2')
  assert.equal(rel.code, 0, rel.err)
  assert.match(t.ledger(), /### Goal 2 — Outstanding — Needs the archived goal/)
})

// Version 2 tests use the same real CLI and scratch-only repositories.
function run(t, args, options = {}) {
  const r = spawnSync(process.execPath, [...(options.preload ? ['--import', options.preload] : []), SCRIPT, ...args], {
    cwd: t.dir, encoding: 'utf8', input: options.input,
    env: { ...process.env, GOAL_SESSION_ID: 'tester', ...options.env },
  })
  return { code: r.status, out: r.stdout, err: r.stderr }
}
function batch(goals, title = 'New batch') {
  return `## 2000-01-01 — ${title}\n\n${goals.map((g, i) => `### Goal ${g.num || i + 1} — ${g.status || 'Outstanding'} — ${g.title || `Item ${i + 1}`}\n\n**Depends on:** ${g.deps || 'none'}\n\n${g.closes ? `**Closes:** ${g.closes}\n\n` : ''}${g.body || ''}`).join('\n')}\n`
}
const rows = (t) => JSON.parse(t.run('status', '--json').out).goals
const versioned = (g) => `${g.id}@${g.rev}`
function add(t, goals, options = {}) { return run(t, ['add', '-', ...(options.flags || [])], { ...options, input: batch(goals) }) }

test('reads and dry-run never create the claim store or change file bytes', () => {
  const t = setup('# Queue\n')
  const before = t.ledger()
  assert.equal(t.run('status').code, 0)
  assert.equal(t.run('next').code, 3)
  assert.equal(t.run('verify').code, 0)
  const dry = add(t, [{ closes: 'M-1' }], { flags: ['--dry-run', '--proposed'] })
  assert.equal(dry.code, 0, dry.err)
  assert.match(dry.out, /HARD GATE: proposed/)
  assert.equal(t.ledger(), before)
  assert.equal(t.hasArchive(), false)
  assert.equal(fs.existsSync(path.join(t.dir, '.git', 'goal-claims')), false)
})

test('add dates, renumbers, rewrites references, appends and emits current revisions', () => {
  const t = setup('# Queue\n')
  const first = add(t, [{ num: 4, closes: 'M-1' }, { num: 8, deps: 'Goal 4', closes: 'M-2', body: 'Build after Goal 4; see #4.\n' }])
  assert.equal(first.code, 0, first.err)
  let gs = rows(t)
  assert.equal(gs.length, 2)
  assert.equal(gs[0].num, 1)
  assert.deepEqual(gs[1].deps, [gs[0].id])
  assert.match(t.ledger(), /Build after Goal 1; see #1/)
  assert.deepEqual(first.out.trim().split('\n'), gs.map(versioned))
  assert.deepEqual(gs[0].closes, ['M-1'])
  assert.equal(gs[0].sectionTitle, 'New batch')
  const second = add(t, [{ num: 1 }])
  assert.equal(second.code, 0, second.err)
  gs = rows(t)
  assert.deepEqual(gs.map((g) => g.num), [1, 2, 3])
  assert.equal(t.run('verify').code, 0)
})

test('proposals cannot be started, completed, released, ungated or declined', () => {
  const t = setup('# Queue\n')
  assert.equal(add(t, [{}], { flags: ['--proposed'] }).code, 0)
  const g = rows(t)[0]
  assert.equal(g.state, 'proposed')
  assert.equal(g.claimable, false)
  const before = t.ledger()
  for (const cmd of ['claim', 'complete', 'release', 'ungate', 'decline']) {
    const r = t.run(cmd, versioned(g), '--note', 'test')
    assert.equal(r.code, 1, cmd)
    assert.match(r.err, /proposed; use approve or withdraw/)
    assert.equal(t.ledger(), before)
  }
  assert.equal(t.run('verify').code, 0)
})

test('approve validates the whole selection and preserves a post-approval gate', () => {
  const t = setup('# Queue\n')
  assert.equal(add(t, [{}, { deps: 'Goal 1', status: 'Outstanding (HARD GATE: client (team) confirms)' }], { flags: ['--proposed'] }).code, 0)
  const gs = rows(t)
  const before = t.ledger()
  assert.equal(t.run('approve', versioned(gs[1])).code, 1)
  assert.equal(t.ledger(), before)
  assert.equal(t.run('approve', ...gs.map(versioned)).code, 0)
  const after = rows(t)
  assert.equal(after[0].state, 'open')
  assert.equal(after[1].state, 'blocked')
  assert.match(t.ledger(), /HARD GATE: client \(team\) confirms/)
  assert.equal(t.run('ungate', versioned(after[1]), '--note', 'client confirmed').code, 0)
  assert.match(t.ledger(), /\*\*Gate lifted \(\d{4}-\d{2}-\d{2}\):\*\* client confirmed/)
  assert.equal(rows(t)[1].state, 'open')
})

test('stale goal revisions exit 4 with current JSON and change no goal or claim', () => {
  const t = setup('# Queue\n')
  add(t, [{}], { flags: ['--proposed'] })
  const old = rows(t)[0]
  fs.appendFileSync(path.join(t.dir, 'x-GOAL.md'), '\nChanged body\n')
  const before = t.ledger()
  const r = t.run('approve', versioned(old))
  assert.equal(r.code, 4)
  const current = JSON.parse(r.err)
  assert.equal(current.id, old.id)
  assert.notEqual(current.rev, old.rev)
  assert.equal(t.ledger(), before)
  assert.equal(fs.existsSync(path.join(t.dir, '.git', 'goal-claims', old.id.replace('#', '_'))), false)
})

test('stale revisions still exit 4 after completion moves the goal to the archive', () => {
  const t = setup('# Queue\n')
  add(t, [{}])
  const old = rows(t)[0]
  assert.equal(t.run('complete', versioned(old)).code, 0)
  assert.equal(rows(t).length, 0)
  const before = { ledger: t.ledger(), archive: t.archive() }
  for (const cmd of ['complete', 'approve']) {
    const stale = t.run(cmd, versioned(old))
    assert.equal(stale.code, 4)
    const current = JSON.parse(stale.err)
    assert.equal(current.id, old.id)
    assert.equal(current.state, 'completed')
    assert.match(current.body, /Completed/)
    assert.notEqual(current.rev, old.rev)
    assert.equal(t.run(cmd, versioned(current)).code, 1)
    assert.deepEqual({ ledger: t.ledger(), archive: t.archive() }, before)
  }
})

test('bare ids ignore the latest proposal section and never select a proposal', () => {
  const t = setup('# Queue\n')
  add(t, [{}])
  const approved = rows(t)[0]
  add(t, [{}], { flags: ['--proposed'] })
  assert.equal(t.run('claim', '#1').code, 0)
  assert.equal(rows(t).find((g) => g.id === approved.id).state, 'claimed')
  assert.equal(t.run('claim', '#2').code, 1)
  assert.equal(rows(t)[1].state, 'proposed')
})

test('GOAL_ADD_ONLY forces proposals, reports omissions, rejects outside tokens and all other writes', () => {
  const t = setup('# Queue\n')
  const env = { GOAL_ADD_ONLY: 'M-1,M-2' }
  const good = add(t, [{ closes: 'M-1' }], { env })
  assert.equal(good.code, 0, good.err)
  assert.match(good.err, /selected id left out: M-2/)
  const g = rows(t)[0]
  assert.equal(g.state, 'proposed')
  const before = t.ledger()
  assert.equal(add(t, [{ closes: 'M-9' }], { env }).code, 1)
  assert.equal(add(t, [{ closes: 'M-1, x-TODO "outside"' }], { env }).code, 1)
  for (const cmd of ['approve', 'withdraw', 'ungate', 'claim', 'complete', 'decline', 'release', 'archive', 'precheck', 'heartbeat']) {
    const r = run(t, [cmd, versioned(g), '--note', 'test'], { env })
    assert.equal(r.code, 1, cmd)
    assert.match(r.err, /GOAL_ADD_ONLY permits only add/)
  }
  assert.equal(run(t, ['status', '--json'], { env }).code, 0)
  assert.equal(t.ledger(), before)
  assert.equal(t.hasArchive(), false)
})

test('withdraw protects dependencies and reserves partial and whole withdrawn ids', () => {
  const t = setup('# Queue\n')
  add(t, [{ closes: 'M-1' }, { closes: 'M-2', deps: 'Goal 1' }, { closes: 'M-3' }], { flags: ['--proposed'] })
  const gs = rows(t)
  assert.equal(t.run('withdraw', versioned(gs[0])).code, 1)
  assert.equal(t.run('withdraw', versioned(gs[1])).code, 0)
  assert.match(t.archive(), /Withdrawn before approval: Goals 2 \(M-2\)/)
  assert.equal(rows(t).length, 2)
  assert.equal(t.run('withdraw', ...rows(t).map(versioned)).code, 0)
  assert.equal(rows(t).length, 0)
  assert.doesNotMatch(t.archive(), /\*\*Declined|Item 1|Item 2|Item 3/)
  add(t, [{}])
  assert.equal(rows(t)[0].num, 4)
})

test('add rejects missing, unparseable and cyclic dependencies without changing bytes', () => {
  const t = setup('# Queue\n')
  for (const goals of [[{ deps: 'Goal 9' }], [{ deps: 'someday' }], [{ deps: 'Goal 1' }], [{ deps: 'Goal 2' }, { deps: 'Goal 1' }]]) {
    assert.equal(add(t, goals).code, 1)
    assert.equal(t.ledger(), '# Queue\n')
  }
  assert.equal(add(t, [{}], { env: { GOAL_ADD_ONLY: '' } }).code, 1)
})

test('duplicate Closes warns without introducing project-specific ledger reads', () => {
  const t = setup('# Queue\n')
  add(t, [{ closes: 'x-TODO "thing", M-4' }])
  const r = add(t, [{ closes: 'M-4' }])
  assert.equal(r.code, 0)
  assert.match(r.err, /Closes token already on another live goal: M-4/)
})

test('decline takes multiple ids atomically and stale revision prevents the whole operation', () => {
  const t = setup('# Queue\n')
  add(t, [{}, {}])
  let gs = rows(t)
  const before = t.ledger()
  assert.equal(t.run('decline', versioned(gs[0]), `${gs[1].id}@00000000`, '--note', 'no longer needed').code, 4)
  assert.equal(t.ledger(), before)
  assert.equal(t.run('decline', ...gs.map(versioned), '--note', 'owner (today): not needed').code, 0)
  assert.equal(rows(t).length, 0)
  assert.equal((t.archive().match(/\*\*Declined/g) || []).length, 2)
})

test('next --among respects order and reports live transitive claims with exit 5', () => {
  const t = setup('# Queue\n')
  add(t, [{}, { deps: 'Goal 1' }, { deps: 'Goal 2' }, {}])
  const gs = rows(t)
  assert.equal(t.run('next', '--among', `${gs[3].id},${gs[0].id}`).out.trim(), gs[3].id)
  assert.equal(t.run('claim', gs[0].id).code, 0)
  assert.equal(t.run('next', '--among', gs[2].id).code, 5)
  assert.equal(t.run('next', '--among', gs[0].id).code, 5)
  t.run('release', gs[0].id)
  assert.equal(t.run('next', '--among', gs[2].id).code, 3)
  assert.equal(t.run('next', '--among', gs[3].id).code, 0)
})

test('verify warns on old proposals and flags missing dependencies without claimability', () => {
  const t = setup(`## 2000-01-01 — Old\n\n### Goal 1 — Outstanding (HARD GATE: proposed, waiting for the owner's approval) — Old plan\n\n**Depends on:** none\n`)
  assert.match(t.run('verify').err, /proposal older than 7 days/)
  assert.equal(t.run('verify', '--strict').code, 1)
  const bad = setup(batch([{ deps: 'Goal 99' }]))
  assert.equal(rows(bad)[0].claimable, false)
  assert.equal(bad.run('claim', '1').code, 1)
})

test('argument errors do not start writes and revision syntax is strict', () => {
  const t = setup('# Queue\n')
  add(t, [{}])
  const before = t.ledger()
  for (const args of [['approve', '1', '--section', '2026-01-01'], ['ungate', '1', '--note'], ['claim', '1@bad'], ['decline'], ['claim', '1', '2'], ['status', '--ttl', '-1'], ['status', '--unknown']]) {
    assert.equal(t.run(...args).code, 1, args.join(' '))
    assert.equal(t.ledger(), before)
  }
})

function spawnRun(t, args, env = {}) {
  return import('node:child_process').then(({ spawn }) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { cwd: t.dir, env: { ...process.env, GOAL_SESSION_ID: 'tester', ...env } })
    let out = '', err = ''
    child.stdout.on('data', (part) => { out += part })
    child.stderr.on('data', (part) => { err += part })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, out, err }))
  }))
}

test('two concurrent add writers allocate distinct ids; two claimants have one winner', async () => {
  const t = setup('# Queue\n')
  // Copy input to controlled files so the bounded children can supply stdin themselves.
  const runner = path.join(t.dir, 'runner.mjs')
  fs.writeFileSync(runner, `import { spawnSync } from 'node:child_process'; const r=spawnSync(process.execPath,[${JSON.stringify(SCRIPT)},'add','-'],{input:${JSON.stringify(batch([{}]))},encoding:'utf8'}); process.stdout.write(r.stdout); process.stderr.write(r.stderr); process.exitCode=r.status;`)
  const { spawn } = await import('node:child_process')
  const child = () => new Promise((resolve, reject) => {
    const c = spawn(process.execPath, [runner], { cwd: t.dir }); let err = ''
    c.stderr.on('data', (v) => { err += v }); c.on('error', reject); c.on('close', (code) => resolve({ code, err }))
  })
  const added = await Promise.all([child(), child()])
  for (const r of added) assert.equal(r.code, 0, r.err)
  const gs = rows(t)
  assert.deepEqual(gs.map((g) => g.num), [1, 2])
  const claimed = await Promise.all([spawnRun(t, ['claim', gs[0].id], { GOAL_SESSION_ID: 'alpha' }), spawnRun(t, ['claim', gs[0].id], { GOAL_SESSION_ID: 'beta' })])
  assert.deepEqual(claimed.map((r) => r.code).sort(), [0, 1])
  assert.equal(rows(t)[0].state, 'claimed')
  assert.equal(t.run('verify').code, 0)
})

test('two approvals with the same revision yield one success and one stale refusal', async () => {
  const t = setup('# Queue\n')
  add(t, [{}], { flags: ['--proposed'] })
  const id = versioned(rows(t)[0])
  const rs = await Promise.all([spawnRun(t, ['approve', id]), spawnRun(t, ['approve', id])])
  assert.deepEqual(rs.map((r) => r.code).sort(), [0, 4])
})

test('checked transform preserves an external edit and retries on fresh text', () => {
  const t = setup('# Queue\n')
  add(t, [{}, {}])
  const preload = path.join(t.dir, 'edit-on-temp.mjs')
  fs.writeFileSync(preload, `import fs from 'node:fs'; import path from 'node:path'; const original=fs.writeFileSync; let once=false; fs.writeFileSync=function(file,...args){ const r=original.call(this,file,...args); if(!once && String(file).includes('.goalclaim.') && String(file).endsWith('.tmp')) {once=true; fs.appendFileSync(path.join(process.cwd(),'x-GOAL.md'),'\\nExternal editor note\\n');} return r;};`)
  const r = run(t, ['complete', rows(t)[0].id], { preload })
  assert.equal(r.code, 0, r.err)
  assert.match(t.ledger(), /External editor note/)
  assert.match(t.ledger(), /\*\*Completed/)
  assert.equal(fs.readdirSync(t.dir).some((name) => name.endsWith('.tmp')), false)
})

test('recheck refuses a now stale revision without installing its old transform', () => {
  const t = setup('# Queue\n')
  add(t, [{}], { flags: ['--proposed'] })
  const id = versioned(rows(t)[0])
  const preload = path.join(t.dir, 'edit-revision.mjs')
  fs.writeFileSync(preload, `import fs from 'node:fs'; import path from 'node:path'; const original=fs.writeFileSync; let once=false; fs.writeFileSync=function(file,...args){ const r=original.call(this,file,...args); if(!once && String(file).includes('.goalclaim.') && String(file).endsWith('.tmp')) {once=true; fs.appendFileSync(path.join(process.cwd(),'x-GOAL.md'),'\\nChanged proposal body\\n');} return r;};`)
  const r = run(t, ['approve', id], { preload })
  assert.equal(r.code, 4, r.err)
  assert.equal(rows(t)[0].state, 'proposed')
  assert.match(t.ledger(), /Changed proposal body/)
  assert.equal(fs.readdirSync(t.dir).some((name) => name.endsWith('.tmp')), false)
})

test('survey dialects keep legacy parse boundaries and bytes', () => {
  const dialects = [
    ['GL-A1', '## 2000-01-01 — Catalog\n\n### Goal 1 — Blocked (superseded by Goals 20 to 29) — Old work\n\n**Depends on:** none\n\n## Completed\n_None._\n', 1, 'blocked'],
    ['GL-A2', '## 2000-01-01 — Search\n\n### Goal 1 — Outstanding (HARD GATE: DECLINED by the owner; do not build unless reopened) — Trial\n\n**Depends on:** none\n\n### Standing constraints\nKeep this text.\n', 1, 'blocked'],
    ['GL-B', '## G11 — Release\n**Status:** Built today\n## G12 — Other\n**Status:** Drafted\n', 0],
    ['GL-B1', '## G1 — Paywall\n**Status:** COMPLETED 2000-01-01\n', 0],
    ['GL-C', '## Goal 1: Wave 0 scaffold (Completed 2000-01-01)\n', 0],
    ['GL-D', '# Goals\nNo outstanding goals.\n', 0],
  ]
  for (const [name, text, count, state] of dialects) {
    const t = setup(text)
    const gs = rows(t)
    assert.equal(gs.length, count, name)
    if (state) assert.equal(gs[0].state, state, name)
    assert.equal(t.ledger(), text, name)
  }
})

test('an expired lock is never stolen, even when owner metadata is missing', () => {
  const t = setup('# Queue\n')
  const lock = path.join(t.dir, '.git', 'goal-claims', '.ledger.lock')
  fs.mkdirSync(lock, { recursive: true })
  const stale = new Date(Date.now() - 121000)
  fs.utimesSync(lock, stale, stale)
  const r = add(t, [{}])
  assert.equal(r.code, 1)
  assert.match(r.err, /Refusing automatic removal/)
  assert.equal(fs.existsSync(lock), true)
  assert.equal(t.ledger(), '# Queue\n')
  assert.equal(t.run('status').code, 0, 'reads do not contend with the lock')
})

test('restricted Add refuses all path overrides while ordinary sandbox callers retain them', () => {
  const t = setup('# Queue\n')
  const env = { GOAL_ADD_ONLY: 'M-1' }
  for (const flag of ['--ledger', '--archive', '--claims']) {
    const target = path.join(t.dir, flag.slice(2))
    const r = add(t, [{ closes: 'M-1' }], { env, flags: [flag, target] })
    assert.equal(r.code, 1)
    assert.match(r.err, /GOAL_ADD_ONLY forbids path overrides/)
    assert.equal(fs.existsSync(target), false)
  }
  const ledger = path.join(t.dir, 'other.md')
  fs.writeFileSync(ledger, '# Other queue\n')
  const r = add(t, [{}], { flags: ['--ledger', ledger] })
  assert.equal(r.code, 0, r.err)
  assert.equal(t.ledger(), '# Queue\n')
  assert.match(fs.readFileSync(ledger, 'utf8'), /### Goal 1/)
})

test('every Closes line is checked and duplicate dependency declarations are refused', () => {
  const t = setup('# Queue\n')
  const hidden = add(t, [{ closes: 'M-1', body: '**Closes:** M-9\n' }], { env: { GOAL_ADD_ONLY: 'M-1' } })
  assert.equal(hidden.code, 1)
  assert.match(hidden.err, /outside GOAL_ADD_ONLY: M-9/)
  const duplicate = add(t, [{ body: '**Depends on:** Goal 9\n' }])
  assert.equal(duplicate.code, 1)
  assert.match(duplicate.err, /more than one Depends on line/)
  assert.equal(t.ledger(), '# Queue\n')
})

test('legacy tombstone ranges reserve ids and verify detects resurrected ids', () => {
  const t = setup('# Queue\n')
  const date = new Date()
  const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  fs.writeFileSync(path.join(t.dir, 'x-GOAL-archive.md'), `# Archive\n\n## ${day} — Withdrawn before approval: Goals 1 to 3 (M-1)\n`)
  assert.equal(add(t, [{}]).code, 0)
  assert.equal(rows(t)[0].num, 4)
  fs.appendFileSync(path.join(t.dir, 'x-GOAL.md'), `\n## ${day} — Resurrected\n\n### Goal 1 — Outstanding — Unsafe reuse\n\n**Depends on:** none\n`)
  assert.equal(t.run('verify').code, 1)
  assert.match(t.run('verify').err, /reserved by a withdrawn tombstone/)
  assert.equal(t.run('claim', `${day}#1`).code, 1)
})

test('all three external-edit attempts refuse without installing status or leaving temporary files', () => {
  const t = setup('# Queue\n')
  add(t, [{}, {}])
  const preload = path.join(t.dir, 'always-edit.mjs')
  fs.writeFileSync(preload, `import fs from 'node:fs'; import path from 'node:path'; const original=fs.writeFileSync; fs.writeFileSync=function(file,...args){ const r=original.call(this,file,...args); if(String(file).includes('.goalclaim.') && String(file).endsWith('.tmp')) fs.appendFileSync(path.join(process.cwd(),'x-GOAL.md'),'\\nExternal change\\n'); return r;};`)
  const r = run(t, ['complete', rows(t)[0].id], { preload })
  assert.equal(r.code, 1)
  assert.match(r.err, /all three write attempts/)
  assert.equal(rows(t)[0].state, 'open')
  assert.equal((t.ledger().match(/External change/g) || []).length, 3)
  assert.equal(fs.readdirSync(t.dir).some((name) => name.endsWith('.tmp')), false)
  assert.equal(fs.existsSync(path.join(t.dir, '.git', 'goal-claims', '.ledger.lock')), false)
})

test('withdraw recovers interruption after tombstone installation without adding history twice', () => {
  const t = setup('# Queue\n')
  add(t, [{}], { flags: ['--proposed'] })
  const id = versioned(rows(t)[0])
  const preload = path.join(t.dir, 'interrupt-withdraw.mjs')
  fs.writeFileSync(preload, `import fs from 'node:fs'; const rename=fs.renameSync; fs.renameSync=function(from,to){ const r=rename.call(this,from,to); if(String(to).endsWith('x-GOAL-archive.md')) throw new Error('simulated interruption after archive install'); return r;};`)
  const interrupted = run(t, ['withdraw', id], { preload })
  assert.equal(interrupted.code, 1)
  assert.equal(rows(t).length, 1)
  const archive = t.archive()
  assert.equal(t.run('verify').code, 1)
  assert.equal(t.run('withdraw', id).code, 0)
  assert.equal(rows(t).length, 0)
  assert.equal(t.archive(), archive)
})

test('bare numeric Depends on tokens renumber with their own batch rather than existing goals', () => {
  const t = setup('# Queue\n')
  add(t, [{}])
  const r = add(t, [{}, { deps: '1' }, { deps: '1, 2' }])
  assert.equal(r.code, 0, r.err)
  const gs = rows(t)
  assert.deepEqual(gs.map((g) => g.num), [1, 2, 3, 4])
  assert.deepEqual(gs[2].deps, [gs[1].id])
  assert.deepEqual(gs[3].deps, [gs[1].id, gs[2].id])
  const bad = add(t, [{ status: 'Outstandingly' }])
  assert.equal(bad.code, 1)
})

function releaseFixture() {
  const t = setup('# Queue\n')
  assert.equal(add(t, [{}]).code, 0)
  const id = rows(t)[0].id
  assert.equal(t.run('claim', id).code, 0)
  const claimDir = path.join(t.dir, '.git', 'goal-claims', id.replace(/[^\w.-]/g, '_'))
  const file = path.join(claimDir, 'claim.json')
  const makeStale = () => {
    const claim = JSON.parse(fs.readFileSync(file, 'utf8'))
    claim.startedAt = new Date(Date.now() - 8 * 3600_000).toISOString()
    claim.branch = 'main'
    fs.writeFileSync(file, JSON.stringify(claim))
    const old = new Date(Date.now() - 8 * 3600_000)
    fs.utimesSync(file, old, old)
    return rows(t)[0]
  }
  return { ...t, id, file, claimDir, makeStale }
}
const guardedRelease = (t, goal, extra = []) => t.run('release', versioned(goal), '--force', '--if-claim', goal.claim.fingerprint, ...extra)
function assertClaimConflict(t, goal, result, before) {
  assert.equal(result.code, 4, result.err)
  const conflict = JSON.parse(result.err)
  assert.equal(conflict.id, goal.id)
  assert.equal(conflict.conflict, 'claim_changed_or_live')
  assert.equal(t.ledger(), before)
  assert.equal(fs.existsSync(t.claimDir), true)
  assert.equal(fs.readdirSync(t.dir).some((name) => name.endsWith('.tmp')), false)
  return conflict
}

test('guarded release succeeds for the displayed stale claim and retains version 2', () => {
  const t = releaseFixture(), goal = t.makeStale()
  assert.equal(goal.claim.stale, true)
  assert.match(goal.claim.fingerprint, /^[0-9a-f]{64}$/)
  assert.equal(rows(t)[0].claim.fingerprint, goal.claim.fingerprint, 'read-only status keeps fingerprint stable')
  assert.equal(guardedRelease(t, goal).code, 0)
  assert.equal(rows(t)[0].state, 'open')
  assert.equal(rows(t)[0].claim, null)
  assert.equal(t.run('version').out.trim(), '2')
})

test('guarded release refuses a live same-session claim even with force; legacy release remains compatible', () => {
  const t = releaseFixture(), goal = rows(t)[0], before = t.ledger()
  const conflict = assertClaimConflict(t, goal, guardedRelease(t, goal), before)
  assert.equal(conflict.claim.stale, false)
  assert.equal(conflict.claim.fingerprint, goal.claim.fingerprint)
  assert.equal(t.run('release', versioned(goal)).code, 0)
})

for (const command of ['heartbeat', 'precheck']) {
  test(`guarded release refuses after ${command} without a goal revision change`, () => {
    const t = releaseFixture(), goal = t.makeStale(), before = t.ledger()
    assert.equal(t.run(command, goal.id).code, 0)
    const current = rows(t)[0]
    assert.equal(current.rev, goal.rev)
    assert.notEqual(current.claim.fingerprint, goal.claim.fingerprint)
    const conflict = assertClaimConflict(t, goal, guardedRelease(t, goal), before)
    assert.equal(conflict.claim.stale, false)
  })
}

test('guarded release refuses same-session same-day force reclaim with identical goal text', () => {
  const t = releaseFixture(), goal = t.makeStale(), before = t.ledger()
  assert.equal(t.run('claim', goal.id, '--force').code, 0)
  assert.equal(rows(t)[0].rev, goal.rev)
  assert.equal(rows(t)[0].claim.session, goal.claim.session)
  assertClaimConflict(t, goal, guardedRelease(t, goal), before)
  const current = t.makeStale()
  assert.notEqual(current.claim.fingerprint, goal.claim.fingerprint)
  assertClaimConflict(t, goal, guardedRelease(t, goal), before)
})

test('guarded release refuses byte-identical replacement even with the same modification time', () => {
  const t = releaseFixture(), goal = t.makeStale(), before = t.ledger()
  const bytes = fs.readFileSync(t.file), stat = fs.statSync(t.file)
  fs.renameSync(t.file, `${t.file}.old`)
  fs.writeFileSync(t.file, bytes)
  fs.utimesSync(t.file, stat.atime, stat.mtime)
  assert.equal(rows(t)[0].claim.stale, true)
  assertClaimConflict(t, goal, guardedRelease(t, goal), before)
})

test('guarded release refuses a missing or unreadable claim while preserving a ledger-only claim', () => {
  const t = releaseFixture(), goal = t.makeStale(), before = t.ledger()
  fs.unlinkSync(t.file)
  assert.equal(assertClaimConflict(t, goal, guardedRelease(t, goal), before).claim, null)
  fs.writeFileSync(t.file, '{invalid')
  assert.equal(assertClaimConflict(t, goal, guardedRelease(t, goal), before).claim, null)
})

test('guarded release still enforces ownership and strict option arguments', () => {
  const t = releaseFixture(), goal = t.makeStale(), before = t.ledger()
  const r = run(t, ['release', versioned(goal), '--if-claim', goal.claim.fingerprint], { env: { GOAL_SESSION_ID: 'another-worker' } })
  assert.equal(r.code, 1, r.err)
  assert.match(r.err, /not this session/)
  for (const args of [['release', goal.id, '--if-claim'], ['release', goal.id, '--if-claim', 'bad'], ['heartbeat', goal.id, '--if-claim', goal.claim.fingerprint]]) {
    assert.equal(t.run(...args).code, 1)
    assert.equal(t.ledger(), before)
  }
  assert.equal(t.run('status', '--json', '--ttl', '12').code, 0)
  assertClaimConflict(t, goal, guardedRelease(t, goal, ['--ttl', '12']), before)
})

test('guarded release rechecks branch activity even when the fingerprint has not changed', () => {
  const t = releaseFixture()
  const claim = JSON.parse(fs.readFileSync(t.file, 'utf8'))
  claim.startedAt = new Date(Date.now() - 8 * 3600_000).toISOString()
  claim.branch = 'worker-branch'
  fs.writeFileSync(t.file, JSON.stringify(claim))
  const old = new Date(Date.now() - 8 * 3600_000)
  fs.utimesSync(t.file, old, old)
  const goal = rows(t)[0], before = t.ledger()
  assert.equal(goal.claim.stale, true)
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'Fixture activity'], { cwd: t.dir })
  execFileSync('git', ['branch', 'worker-branch'], { cwd: t.dir })
  assert.equal(rows(t)[0].claim.fingerprint, goal.claim.fingerprint)
  assert.equal(assertClaimConflict(t, goal, guardedRelease(t, goal), before).claim.stale, false)
})

test('guarded release repeats claim validation after staging and before installation', () => {
  const t = releaseFixture(), goal = t.makeStale(), before = t.ledger()
  const preload = path.join(t.dir, 'heartbeat-on-temp.mjs')
  fs.writeFileSync(preload, `import fs from 'node:fs'; const original=fs.writeFileSync; let once=false; fs.writeFileSync=function(file,...args){ const r=original.call(this,file,...args); if(!once && String(file).includes('.goalclaim.') && String(file).endsWith('.tmp')) {once=true; fs.utimesSync(${JSON.stringify(t.file)},new Date(),new Date());} return r;};`)
  const r = run(t, ['release', versioned(goal), '--force', '--if-claim', goal.claim.fingerprint], { preload })
  assert.equal(assertClaimConflict(t, goal, r, before).claim.stale, false)
})

test('two guarded releases serialize and only one removes a displayed stale claim', async () => {
  const t = releaseFixture(), goal = t.makeStale()
  const args = ['release', versioned(goal), '--force', '--if-claim', goal.claim.fingerprint]
  const results = await Promise.all([spawnRun(t, args), spawnRun(t, args)])
  assert.deepEqual(results.map((r) => r.code).sort(), [0, 4])
  assert.equal(rows(t)[0].claim, null)
})

for (const command of ['heartbeat', 'claim']) {
  test(`guarded release waits for a concurrent ${command} writer and refuses its old claim`, async () => {
    const t = releaseFixture(), goal = t.makeStale(), before = t.ledger()
    const preload = path.join(t.dir, 'pause-claim-writer.mjs')
    const entered = path.join(t.dir, 'writer-entered'), proceed = path.join(t.dir, 'writer-proceed')
    const method = command === 'heartbeat' ? 'utimesSync' : 'writeFileSync'
    fs.writeFileSync(preload, `import fs from 'node:fs'; const original=fs.${method}; let once=false; fs.${method}=function(file,...args){ if(!once && String(file)===${JSON.stringify(t.file)}) { once=true; fs.writeFileSync(${JSON.stringify(entered)},'ready'); const until=Date.now()+5000; while(!fs.existsSync(${JSON.stringify(proceed)})) { if(Date.now()>until) throw new Error('fixture gate timed out'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10); } } return original.call(this,file,...args); };`)
    const writer = spawnRun(t, [command, goal.id, ...(command === 'claim' ? ['--force'] : [])], { NODE_OPTIONS: `--import=${preload}` })
    let release
    try {
      const until = Date.now() + 5000
      while (!fs.existsSync(entered) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 10))
      assert.equal(fs.existsSync(entered), true, 'writer reached its effect under the lock')
      release = spawnRun(t, ['release', versioned(goal), '--force', '--if-claim', goal.claim.fingerprint])
      await new Promise((resolve) => setTimeout(resolve, 100))
    } finally { fs.writeFileSync(proceed, 'continue') }
    const written = await writer
    assert.equal(written.code, 0, written.err)
    assertClaimConflict(t, goal, await release, before)
    assert.equal(rows(t)[0].claim.stale, false)
  })
}
