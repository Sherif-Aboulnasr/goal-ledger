#!/usr/bin/env node
/**
 * goal-claim.mjs — cross-session claim + dependency arbitration for `x-GOAL.md`.
 *
 * Parallel `/goal` sessions share ONE ledger. Two things go wrong without arbitration:
 * two sessions build the same goal, or a session starts a goal whose prerequisite is
 * still in flight. This script is the mutex for both.
 *
 * Claim store lives in the git COMMON dir (`.git/goal-claims/`), not in any worktree —
 * every linked worktree resolves to the same directory, so a session inside
 * `.claude/worktrees/foo` and one in the main checkout contend for the same lock.
 * The ledger of record is likewise always the MAIN worktree's `x-GOAL.md`, never a
 * per-branch copy.
 *
 * A claim is a directory created with mkdir(): creation fails when it already exists,
 * and that failure IS the mutex — no read-then-write window for a peer to slip through.
 * The `IN PROGRESS` heading in the ledger is a human-readable mirror of the claim, not
 * the authority.
 *
 * The ledger holds live work only. When every goal in a dated section is Completed or
 * Declined, the whole section moves to the archive (`x-GOAL-archive.md` beside the
 * ledger): `complete` and `decline` do it for the goal's own section, `archive` sweeps
 * the rest. Dependencies resolve against the ledger and the archive together, so a live
 * goal may still depend on an archived one.
 *
 * Usage:
 *   node scripts/goal-claim.mjs status [--json]
 *   node scripts/goal-claim.mjs next
 *   node scripts/goal-claim.mjs claim <id> [--note "..."] [--force]
 *   node scripts/goal-claim.mjs precheck <id>
 *   node scripts/goal-claim.mjs heartbeat <id>
 *   node scripts/goal-claim.mjs complete <id> [--note "..."]
 *   node scripts/goal-claim.mjs decline <id> --note "<the ruling>"
 *   node scripts/goal-claim.mjs release <id> [--force] [--if-claim <fingerprint>]
 *   node scripts/goal-claim.mjs archive [--section <date>]...
 *   node scripts/goal-claim.mjs verify [--strict]
 *
 * Goal ids are `<section-date>#<n>` (e.g. `2026-07-27#2`). A bare `#2` or `2` resolves
 * against the newest section. Session identity comes from $GOAL_SESSION_ID, else the
 * current branch, else folder name and pid.
 */

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

const DEFAULT_TTL_HOURS = 6
const LEDGER_LOCK_STALE_MS = 120_000
const LEDGER_LOCK_TIMEOUT_MS = 15_000

// A section is finished, and moves to the archive, once every goal in it is in one of these.
const FINISHED = new Set(['completed', 'declined'])

// ---------------------------------------------------------------- infrastructure

function git(args, cwd = process.cwd()) {
  // stderr piped, not inherited: a probe for a branch that no longer exists is expected
  // and must not spray git's error text over the command's own output.
  return execFileSync('git', ['--no-optional-locks', ...args], { cwd, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function archivePathFor(ledger) {
  return ledger.endsWith('.md') ? `${ledger.slice(0, -3)}-archive.md` : `${ledger}-archive.md`
}

function resolveRoots(argv) {
  let mainRoot, claimsDir
  try {
    const commonDir = git(['rev-parse', '--path-format=absolute', '--git-common-dir'])
    mainRoot = path.dirname(commonDir)
    claimsDir = argv.claims || path.join(commonDir, 'goal-claims')
  } catch {
    die('not inside a git repository — goal claims need one shared git dir')
  }
  const ledger = argv.ledger || path.join(mainRoot, 'x-GOAL.md')
  if (!fs.existsSync(ledger)) die(`ledger not found: ${ledger}`)
  const archive = argv.archive || archivePathFor(ledger)
  return { mainRoot, claimsDir, ledger, archive }
}

function sessionId() {
  if (process.env.GOAL_SESSION_ID) return process.env.GOAL_SESSION_ID
  try {
    const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'])
    if (branch && branch !== 'HEAD') return branch
  } catch {}
  return `${path.basename(process.cwd())}-${process.pid}`
}

function today() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function die(msg, code = 1) {
  const error = new Error(msg)
  error.exitCode = code
  throw error
}

function ago(ms) {
  const m = Math.round(ms / 60000)
  if (m < 60) return `${m}m ago`
  const h = m / 60
  return h < 48 ? `${h.toFixed(1)}h ago` : `${Math.round(h / 24)}d ago`
}

// A transform stages text and claim effects. Nothing is installed until every input
// is checked again. Retrying loads current text and repeats validation, including revs.
let transaction = null
function readText(file) {
  if (transaction?.writes.has(file)) return transaction.writes.get(file)
  return fs.readFileSync(file, 'utf8')
}
function atomicWrite(file, text) {
  if (!transaction) throw new Error('write outside checked transaction')
  transaction.writes.set(file, text)
}
function effect(fn) { transaction.effects.push(fn) }
function snapshot(file) { return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null }
function writeChecked(argv, roots, transform) {
  return withLedgerLock(roots.claimsDir, () => {
    attempts: for (let attempt = 0; attempt < 3; attempt++) {
      const expected = new Map([roots.ledger, roots.archive].map((f) => [f, snapshot(f)]))
      transaction = { writes: new Map(), effects: [], guards: [], append: null }
      try {
        const result = transform(loadState(argv))
        const pending = transaction
        // Temporary files exist only after validation; clean them on every path.
        const temps = new Map()
        try {
          for (const [file, text] of pending.writes) {
            const temp = `${file}.goalclaim.${process.pid}.${randomUUID()}.tmp`
            temps.set(file, temp)
            fs.writeFileSync(temp, text, { flag: 'wx' })
          }
          if ([...expected].some(([f, text]) => snapshot(f) !== text)) continue
          // Guards run under the writer lock immediately before any installation.
          for (const guard of pending.guards) guard()
          // Archive first: interruption leaves both copies, never neither.
          let installed = 0
          for (const file of [roots.archive, roots.ledger]) {
            if (!temps.has(file)) continue
            if ([...expected].some(([f, text]) => snapshot(f) !== text)) {
              if (installed === 0) continue attempts
              die('files changed during install; retry the operation (archive can repair duplicate finished sections)')
            }
            fs.renameSync(temps.get(file), file)
            expected.set(file, pending.writes.get(file))
            installed++
          }
          if (pending.append !== null) {
            if ([...expected].some(([f, text]) => snapshot(f) !== text)) continue
            fs.appendFileSync(roots.ledger, pending.append, { flag: 'a' })
          }
          for (const fn of pending.effects) fn()
          return result
        } finally {
          for (const temp of temps.values()) fs.rmSync(temp, { force: true })
        }
      } finally { transaction = null }
    }
    die('files changed during all three write attempts; nothing installed, retry shortly')
  })
}

// ------------------------------------------------------------------ ledger parse

const STATUS_WORDS = ['Completed', 'IN PROGRESS', 'Outstanding', 'Blocked', 'Claimed', 'Declined']

/**
 * Split `**Completed (2026-07-27)** — Title` / `Outstanding (HARD GATE: …) — Title` /
 * `IN PROGRESS (claimed … — see §59a) — Title` into {status, title}.
 * Parentheticals are consumed with a depth scan because they legitimately contain the
 * ` — ` separator, which a naive split would cut in the wrong place.
 */
function splitStatus(remainder) {
  let i = 0
  let bold = false
  if (remainder.startsWith('**')) {
    bold = true
    i = 2
  }
  const word = STATUS_WORDS.find((w) => remainder.slice(i).toUpperCase().startsWith(w.toUpperCase()) && !/[A-Za-z]/.test(remainder[i + w.length] || ''))
  if (!word) return { status: null, title: remainder.trim() }
  i += word.length
  while (remainder[i] === ' ') i++
  if (remainder[i] === '(') {
    let depth = 0
    for (; i < remainder.length; i++) {
      if (remainder[i] === '(') depth++
      else if (remainder[i] === ')') {
        depth--
        if (depth === 0) {
          i++
          break
        }
      }
    }
  }
  if (bold && remainder.slice(i).startsWith('**')) i += 2
  const status = remainder.slice(0, i).trim()
  let rest = remainder.slice(i)
  rest = rest.replace(/^\s*—\s*/, '')
  return { status, title: rest.trim() }
}

function classify(status) {
  if (!status) return 'unknown'
  // Any status word may arrive bolded (`**Blocked (…)**`), matching the Completed convention.
  const s = status.toUpperCase().replace(/^\*\*/, '')
  if (s.startsWith('COMPLETED')) return 'completed'
  // `Blocked (declined …)` is how owner rulings were written before `decline` existed.
  if (s.startsWith('DECLINED') || /^BLOCKED\s*\(\s*DECLINED/.test(s)) return 'declined'
  if (s.startsWith('IN PROGRESS') || s.startsWith('CLAIMED')) return 'claimed'
  if (/^OUTSTANDING\s*\(HARD GATE:\s*proposed, waiting for the owner's approval(?:; after approval:|\))/i.test(status.replace(/^\*\*/, ''))) return 'proposed'
  if (s.includes('HARD GATE') || s.startsWith('BLOCKED')) return 'blocked'
  if (s.startsWith('OUTSTANDING')) return 'open'
  return 'unknown'
}

const PROSE_DEP_PATTERNS = [
  /STRICTLY\s+after\s+Goal\s+(\d+)/gi,
  /(?:do\s+not|don't)\s+(?:start|begin|build|ship)\s+(?:this\s+)?until\s+Goal\s+(\d+)/gi,
  /only\s+after\s+Goal\s+(\d+)/gi,
  /requires\s+Goal\s+(\d+)/gi,
  /after\s+Goal\s+(\d+)\s+(?:is|has|lands|merges)/gi,
]

/**
 * Sections, goals and their body spans. Dependencies are resolved separately (in
 * loadState), because they have to see the archive as well as this file.
 */
function parseLedger(text) {
  const lines = text.split('\n')
  const sections = []
  const goals = []
  let section = null

  lines.forEach((line, idx) => {
    const sec = line.match(/^##\s+(\d{4}-\d{2}-\d{2})\s+—\s*(.*)$/)
    if (sec) {
      section = {
        date: sec[1],
        title: sec[2].trim(),
        ordered: /execute\s+in\s+(?:this\s+)?order/i.test(sec[2]),
        line: idx,
        goals: [],
      }
      sections.push(section)
      return
    }
    // Any other level-2 heading ends the current section.
    if (/^##\s/.test(line)) {
      section = null
      return
    }
    const g = line.match(/^###\s+Goal\s+(\d+)\s+—\s*(.*)$/)
    if (!g) return
    if (!section) {
      goals.push({ orphan: true, line: idx, raw: line })
      return
    }
    const { status, title } = splitStatus(g[2])
    const goal = {
      num: Number(g[1]),
      id: `${section.date}#${g[1]}`,
      section,
      title,
      statusRaw: status,
      state: classify(status),
      line: idx,
    }
    section.goals.push(goal)
    goals.push(goal)
  })

  // A section runs from its heading to the next level-2 heading (or the end of the file).
  sections.forEach((sec) => {
    let end = lines.length
    for (let j = sec.line + 1; j < lines.length; j++) {
      if (/^##\s/.test(lines[j])) {
        end = j
        break
      }
    }
    sec.end = end
  })

  // Body span of each goal = up to the next goal/section heading.
  goals.forEach((goal) => {
    if (goal.orphan) return
    let end = lines.length
    for (let j = goal.line + 1; j < lines.length; j++) {
      if (/^##\s|^###\s+Goal\s+\d+\s+—/.test(lines[j])) {
        end = j
        break
      }
    }
    goal.bodyEnd = end
    goal.body = lines.slice(goal.line, end).join('\n')
    goal.rev = createHash('sha256').update(goal.body).digest('hex').slice(0, 8)
  })

  return { lines, sections, goals }
}

function refToId(ref, section) {
  const raw = ref.trim().replace(/[*`_]/g, '')
  if (/^none$/i.test(raw)) return null
  let m = raw.match(/^(\d{4}-\d{2}-\d{2})\s*#?\s*(?:Goal\s*)?(\d+)$/i)
  if (m) return `${m[1]}#${m[2]}`
  m = raw.match(/^#?\s*(?:Goal\s*)?(\d+)$/i)
  if (m) return `${section.date}#${m[1]}`
  return { unresolved: raw }
}

/**
 * Resolve each live goal's dependencies. A dependency may name a live goal or an archived
 * one; cycles can only form among live goals, because an archived goal is finished.
 */
function resolveDeps(goals, archivedById) {
  for (const goal of goals) {
    if (goal.orphan) continue
    goal.warnings = []
    goal.deps = []

    const explicit = goal.body.match(/^\s*(?:[-*]\s*)?\*\*Depends on:\*\*\s*(.+)$/im)
    const prose = new Set()
    for (const re of PROSE_DEP_PATTERNS) {
      re.lastIndex = 0
      let m
      while ((m = re.exec(goal.body))) prose.add(`${goal.section.date}#${m[1]}`)
    }
    prose.delete(goal.id)

    if (explicit) {
      goal.depSource = 'declared'
      const declared = new Set()
      if (!/^\s*(none|n\/a)\s*\.?\s*$/i.test(explicit[1])) {
        for (const part of explicit[1].split(/[,;]| and /)) {
          if (!part.trim()) continue
          const id = refToId(part, goal.section)
          if (id === null) continue
          if (typeof id === 'object') {
            goal.warnings.push(`unparseable dependency reference "${id.unresolved}"`)
            continue
          }
          declared.add(id)
        }
      }
      goal.deps = [...declared]
      for (const p of prose) {
        if (!declared.has(p)) {
          goal.warnings.push(
            `prose implies a dependency on ${p} that the "Depends on:" line omits — ` +
              `the declared line wins; fix one of them`
          )
        }
      }
    } else {
      // Fail closed: with no declared line, infer from section ordering + prose.
      const inferred = new Set(prose)
      if (goal.section.ordered && goal.num > 1) inferred.add(`${goal.section.date}#${goal.num - 1}`)
      goal.deps = [...inferred]
      goal.depSource = inferred.size ? 'inferred' : 'none'
      if (inferred.size) {
        goal.warnings.push(
          `dependencies inferred (${goal.deps.join(', ')}) — add an explicit ` +
            `"**Depends on:**" line so this isn't guessed`
        )
      }
    }
  }

  const live = goals.filter((g) => !g.orphan)
  const byId = new Map()
  const seen = new Map()
  for (const g of live) seen.set(g.id, (seen.get(g.id) ?? 0) + 1)
  for (const g of live) {
    // Two sections on one date must continue the goal numbering, or their ids collide.
    if (seen.get(g.id) > 1) g.warnings.push(`duplicate goal id ${g.id}: another live section uses the same date and number`)
    if (archivedById.has(g.id)) g.warnings.push(`duplicate goal id ${g.id}: the archive already has this id; renumber the live goal`)
    g.duplicate = seen.get(g.id) > 1 || archivedById.has(g.id)
    byId.set(g.id, g)
  }
  for (const goal of byId.values()) {
    goal.deps = goal.deps.filter((d) => {
      if (byId.has(d) || archivedById.has(d)) return true
      goal.warnings.push(`dependency ${d} does not exist in the ledger or its archive`)
      return false
    })
  }

  // Cycle detection (white/grey/black DFS) over live goals; archived goals are leaves.
  const colour = new Map()
  const walk = (id, trail) => {
    if (!byId.has(id)) return
    if (colour.get(id) === 'black') return
    if (colour.get(id) === 'grey') {
      const cyc = [...trail.slice(trail.indexOf(id)), id].join(' → ')
      for (const n of trail) byId.get(n)?.warnings.push(`dependency cycle: ${cyc}`)
      return
    }
    colour.set(id, 'grey')
    for (const d of byId.get(id).deps) walk(d, [...trail, id])
    colour.set(id, 'black')
  }
  for (const id of byId.keys()) walk(id, [])
  for (const g of byId.values()) g.hasCycle = g.warnings.some((w) => w.startsWith('dependency cycle'))
  return byId
}

// ------------------------------------------------------------------ claim store

function claimPath(claimsDir, id) {
  return path.join(claimsDir, id.replace(/[^\w.-]/g, '_'))
}

function readClaims(claimsDir) {
  const out = new Map()
  if (!fs.existsSync(claimsDir)) return out
  for (const entry of fs.readdirSync(claimsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const file = path.join(claimsDir, entry.name, 'claim.json')
    if (!fs.existsSync(file)) continue
    try {
      // Include exact bytes and filesystem generation/activity metadata. A same-session
      // reclaim can leave the goal body unchanged; a heartbeat changes only times.
      const bytes = fs.readFileSync(file)
      const metadata = fs.statSync(file, { bigint: true })
      const claim = JSON.parse(bytes.toString('utf8'))
      claim._fingerprint = createHash('sha256').update(bytes).update(JSON.stringify(
        ['dev', 'ino', 'birthtimeNs', 'mtimeNs', 'ctimeNs', 'size'].map((key) => String(metadata[key]))
      )).digest('hex')
      claim._dir = path.join(claimsDir, entry.name)
      claim._file = file
      claim._mtime = Number(metadata.mtimeNs) / 1e6
      out.set(claim.goalId, claim)
    } catch {
      /* unreadable claim dir — verify() reports it */
    }
  }
  return out
}

/**
 * A claim is stale when nothing has touched it for the TTL. Commits on the claim's
 * branch count as activity, so a session that commits without heartbeating is still
 * considered alive.
 */
function claimActivityMs(claim, mainRoot) {
  let latest = Math.max(claim._mtime, Date.parse(claim.startedAt) || 0)
  // Only a dedicated worktree branch proves *this* session is alive; commits on
  // main/master arrive from every other session's merges and would mask a dead claim.
  if (claim.branch && !['main', 'master', 'HEAD'].includes(claim.branch)) {
    try {
      const ts = Number(git(['log', '-1', '--format=%ct', claim.branch], mainRoot)) * 1000
      if (ts > latest) latest = ts
    } catch {}
  }
  return latest
}

function isStale(claim, mainRoot, ttlMs) {
  return Date.now() - claimActivityMs(claim, mainRoot) > ttlMs
}

// -------------------------------------------------------------- ledger mutation

function withLedgerLock(claimsDir, fn) {
  fs.mkdirSync(claimsDir, { recursive: true })
  const lock = path.join(claimsDir, '.ledger.lock')
  const token = randomUUID()
  const started = Date.now()
  // Thrown refusals unwind finally. An exit handler also cleans up this owner's lock.
  // An aged lock is never stolen: a paused writer can still own it.
  const onExit = () => {
    try {
      const owner = JSON.parse(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8'))
      if (owner.token === token) fs.rmSync(lock, { recursive: true, force: true })
    } catch {}
  }
  for (;;) {
    try {
      fs.mkdirSync(lock)
      fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ token, pid: process.pid, startedAt: new Date().toISOString() }))
      break
    } catch (err) {
      if (err.code !== 'EEXIST') throw err
      let age
      try { age = Date.now() - fs.statSync(lock).mtimeMs } catch (error) {
        if (error.code === 'ENOENT') continue
        die('cannot inspect ledger lock; refusing to remove an uncertain lock')
      }
      let owner = 'owner metadata unavailable'
      try {
        const record = JSON.parse(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8'))
        owner = `pid ${record.pid}, started ${record.startedAt}`
      } catch {}
      if (age > LEDGER_LOCK_STALE_MS) {
        die(`ledger lock is older than 120 seconds (${owner}); it may belong to a paused writer. Refusing automatic removal; inspect its owner before independent recovery`)
      }
      if (Date.now() - started > LEDGER_LOCK_TIMEOUT_MS) {
        die(`timed out waiting for the ledger lock (${owner}); retry shortly`)
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250) // synchronous backoff
    }
  }
  process.on('exit', onExit)
  try {
    return fn()
  } finally {
    process.removeListener('exit', onExit)
    onExit()
  }
}

/**
 * Rewrite one goal's status segment. Re-reads the ledger under the lock so the
 * read-modify-write window is as small as possible, and swaps via rename() so a
 * concurrent reader never observes a torn file.
 */
function rewriteStatus(ledger, goalId, newStatus) {
  const text = readText(ledger)
  const parsed = parseLedger(text)
  const goal = parsed.goals.find((g) => g.id === goalId)
  if (!goal) die(`goal ${goalId} vanished from the ledger mid-operation — aborting`)
  const line = parsed.lines[goal.line]
  parsed.lines[goal.line] = `### Goal ${goal.num} — ${newStatus} — ${goal.title}`
  atomicWrite(ledger, parsed.lines.join('\n'))
  return { before: line, after: parsed.lines[goal.line], goal }
}

function archiveHeader(ledger) {
  return [
    '# Goal archive',
    '',
    `Finished goal sections, moved here from \`${path.basename(ledger)}\` by \`scripts/goal-claim.mjs\`. A whole`,
    'section moves once every goal in it is Completed or Declined. Append-only history: never edit or',
    'delete an entry. The script reads this file to resolve dependencies, so a live goal may still',
    'declare `**Depends on:**` an archived id.',
    '',
    '---',
    '',
  ].join('\n')
}

/**
 * Move finished sections from the ledger to the archive. Must run under the ledger lock.
 * A section is finished when it has at least one goal and every goal is Completed or
 * Declined. `onlyDates` limits the sweep to those section dates; `forceDates` also moves a
 * section with no goal headings at all (legacy prose briefs), which the script cannot judge
 * on its own. A section that still holds a live goal never moves.
 *
 * The archive is written first, so a crash between the two writes leaves the section in
 * both files (which the next run tidies) rather than in neither.
 */
function archiveSections(roots, { onlyDates = null, forceDates = [] } = {}) {
  const parsed = parseLedger(readText(roots.ledger))
  const { lines } = parsed
  const picks = []
  const refused = []
  for (const sec of parsed.sections) {
    if (onlyDates && !onlyDates.includes(sec.date) && !forceDates.includes(sec.date)) continue
    const live = sec.goals.filter((g) => !FINISHED.has(g.state))
    if (live.length) {
      if (forceDates.includes(sec.date)) refused.push({ sec, live })
      continue
    }
    if (sec.goals.length === 0 && !forceDates.includes(sec.date)) continue
    picks.push(sec)
  }
  if (!picks.length) return { archived: [], refused }

  let archiveText = (transaction?.writes.has(roots.archive) || fs.existsSync(roots.archive)) ? readText(roots.archive) : archiveHeader(roots.ledger)
  const chunks = []
  for (const sec of picks) {
    const span = lines.slice(sec.line, sec.end)
    while (span.length && /^\s*(?:---)?\s*$/.test(span[span.length - 1])) span.pop()
    const body = span.join('\n')
    // Already archived word for word: a crash between the two writes left it in both files.
    if (!archiveText.includes(body)) chunks.push(`${body}\n\n---`)
  }
  if (chunks.length) {
    archiveText = `${archiveText.replace(/\s*$/, '')}\n\n${chunks.join('\n\n')}\n`
    atomicWrite(roots.archive, archiveText)
  }

  // Rebuild the ledger in one pass without the archived spans, leaving at most one blank
  // line where a section used to be. Marking lines first keeps every index valid.
  const drop = new Array(lines.length).fill(false)
  for (const sec of picks) for (let i = sec.line; i < sec.end; i++) drop[i] = true
  const keep = []
  let atJunction = false
  for (let i = 0; i < lines.length; i++) {
    if (drop[i]) {
      atJunction = true
      continue
    }
    if (atJunction) {
      atJunction = false
      while (keep.length >= 2 && keep[keep.length - 1] === '' && keep[keep.length - 2] === '') keep.pop()
      if (lines[i] === '' && keep[keep.length - 1] === '') continue
    }
    keep.push(lines[i])
  }
  let out = keep.join('\n')
  if (lines[lines.length - 1] === '' && !out.endsWith('\n')) out += '\n'
  atomicWrite(roots.ledger, out)
  return { archived: picks, refused }
}

function describeArchived(archived, archivePath) {
  return archived
    .map((s) => `  archived  ${s.date} — ${s.title.slice(0, 70)} (${s.goals.length} goals) → ${path.basename(archivePath)}\n`)
    .join('')
}

// ---------------------------------------------------------------------- helpers

function loadState(argv) {
  const roots = resolveRoots(argv)
  const parsed = parseLedger(readText(roots.ledger))
  const archived = (transaction?.writes.has(roots.archive) || fs.existsSync(roots.archive)) ? parseLedger(readText(roots.archive)) : { goals: [], sections: [] }
  const archivedById = new Map(archived.goals.filter((g) => !g.orphan).map((g) => [g.id, g]))
  const withdrawn = tombstoneIds(fs.existsSync(roots.archive) ? readText(roots.archive) : '')
  const byId = resolveDeps(parsed.goals, archivedById)
  for (const g of byId.values()) {
    if (withdrawn.has(g.id)) { g.withdrawn = true; g.duplicate = true; g.warnings.push(`duplicate goal id ${g.id}: reserved by a withdrawn tombstone`) }
  }
  const lookup = (id) => byId.get(id) ?? archivedById.get(id)
  const claims = readClaims(roots.claimsDir)
  const ttlMs = (Number(argv.ttl) || DEFAULT_TTL_HOURS) * 3600_000
  for (const goal of byId.values()) {
    const claim = claims.get(goal.id)
    goal.claim = claim || null
    goal.claimStale = claim ? isStale(claim, roots.mainRoot, ttlMs) : false
    // Ledger says in-progress but no claim record: a legacy/manual claim. Honour it —
    // refusing is the safe direction — but flag it so it can be regularised.
    goal.ghostClaim = goal.state === 'claimed' && !claim
  }
  for (const goal of byId.values()) {
    goal.unmetDeps = goal.deps.filter((d) => lookup(d)?.state !== 'completed')
    goal.claimable =
      goal.state === 'open' &&
      !goal.hasCycle &&
      !goal.warnings.some((w) => /does not exist|unparseable dependency/.test(w)) &&
      !goal.duplicate &&
      goal.unmetDeps.length === 0 &&
      (!goal.claim || goal.claimStale)
  }
  return { ...roots, parsed, archivedById, withdrawn, claims, byId, lookup, ttlMs }
}

function resolveId(state, raw, { allowArchived = false, allowWithdrawn = false } = {}) {
  if (!raw) die('a goal id is required (e.g. 2026-07-27#2, or #2 for the newest section)')
  const revision = raw.match(/@([0-9a-f]{8})$/i)?.[1]
  if (raw.includes('@') && !revision) die(`invalid revision in goal id \"${raw}\"`)
  raw = raw.replace(/@[0-9a-f]{8}$/i, '')
  const newest = [...state.parsed.sections].reverse().find((s) => s.goals.some((g) => g.state !== 'proposed'))
  const ref = refToId(raw, newest || { date: '' })
  if (!ref || typeof ref === 'object') die(`cannot parse goal id "${raw}"`)
  if (state.byId.has(ref)) {
    if (state.byId.get(ref).duplicate && !(allowWithdrawn && state.byId.get(ref).withdrawn && state.byId.get(ref).warnings.filter((w) => w.startsWith('duplicate goal id')).length === 1)) die(`${ref} is a duplicate id — renumber it in the ledger (run verify) before using it`)
    if (revision && revision.toLowerCase() !== state.byId.get(ref).rev) die(JSON.stringify(goalJSON(state.byId.get(ref))), 4)
    return ref
  }
  const archived = state.archivedById.get(ref)
  if (archived && revision && revision.toLowerCase() !== archived.rev) die(JSON.stringify(goalJSON(archived)), 4)
  if (archived && allowArchived) {
    return ref
  }
  if (archived) die(`${ref} is archived (${archived.state}) in ${path.basename(state.archive)} — nothing to do`)
  die(`no goal ${ref} in the ledger`)
}

/** The goal's `**Closes:**` line: the ledger rows and backlog items it finishes, if any. */
function closesLine(goal) {
  const lines = [...goal.body.matchAll(/^\s*(?:[-*]\s*)?\*\*Closes:\*\*[^\S\n]*(.+)$/gim)].map((m) => m[1].trim())
  return lines.length ? lines.join(', ') : null
}

const ICON = { completed: '[done]', declined: '[declined]', claimed: '[held]', blocked: '[gate]', proposed: '[proposal]', open: '[open]', unknown: '[?]' }

// --------------------------------------------------------------------- commands

function cmdStatus(argv, state) {
  if (argv.json) {
    const rows = [...state.byId.values()].map((g) => ({
      id: g.id,
      rev: g.rev,
      closes: closesTokens(g),
      sectionTitle: g.section.title,
      num: g.num,
      section: g.section.date,
      title: g.title,
      state: g.state,
      deps: g.deps,
      depSource: g.depSource,
      unmetDeps: g.unmetDeps,
      claimable: g.claimable,
      claim: claimJSON(g.claim, g.claimStale),
      warnings: g.warnings,
    }))
    process.stdout.write(
      JSON.stringify(
        {
          ledger: state.ledger,
          archive: { path: state.archive, goals: state.archivedById.size },
          claimsDir: state.claimsDir,
          session: sessionId(),
          goals: rows,
        },
        null,
        2
      ) + '\n'
    )
    return
  }

  process.stdout.write(`ledger  ${state.ledger}\nclaims  ${state.claimsDir}\nsession ${sessionId()}\n\n`)
  let section = null
  for (const g of state.byId.values()) {
    if (g.section !== section) {
      section = g.section
      process.stdout.write(`\n${section.date} — ${section.title}${section.ordered ? '  [ordered]' : ''}\n`)
    }
    const title = g.title.length > 58 ? `${g.title.slice(0, 57)}…` : g.title
    const bits = []
    if (g.deps.length) {
      bits.push(
        `deps ${g.deps
          .map((d) => `${d.startsWith(`${g.section.date}#`) ? d.split('#')[1] : d}${state.lookup(d)?.state === 'completed' ? '✓' : '✗'}`)
          .join(',')}` + (g.depSource === 'inferred' ? '~' : '')
      )
    }
    if (g.claim) {
      bits.push(`held by ${g.claim.session} ${ago(Date.now() - claimActivityMs(g.claim, state.mainRoot))}${g.claimStale ? ' STALE' : ''}`)
    }
    if (g.ghostClaim) bits.push('ledger-only claim (no record)')
    if (g.claimable) bits.push('→ CLAIMABLE')
    else if (g.state === 'open' && g.unmetDeps.length) bits.push(`blocked by ${g.unmetDeps.join(', ')}`)
    process.stdout.write(
      `  ${ICON[g.state]} ${g.id.padEnd(13)} ${g.state.padEnd(10)} ${title.padEnd(59)}${bits.join('  |  ')}\n`
    )
  }
  const warnings = [...state.byId.values()].flatMap((g) => g.warnings.map((w) => `  ${g.id}: ${w}`))
  if (warnings.length) process.stdout.write(`\nwarnings:\n${warnings.join('\n')}\n`)
  process.stdout.write(`\narchive ${state.archivedById.size} finished goals in ${path.basename(state.archive)}\n\n`)
}

function cmdNext(argv, state) {
  const candidates = argv.among ? argv.among.split(',').map((id) => state.byId.get(resolveId(state, id))) : [...state.byId.values()]
  const next = candidates.find((g) => g.claimable && !g.claim)
  if (next) { process.stdout.write(`${next.id}\n`); return }
  const seen = new Set()
  const held = (g) => {
    if (!g || seen.has(g.id)) return false
    seen.add(g.id)
    return Boolean((g.claim && !g.claimStale) || g.ghostClaim || g.unmetDeps.some((d) => held(state.lookup(d))))
  }
  process.stdout.write('none\n')
  process.exit(argv.among && candidates.some(held) ? 5 : 3)
}

function goalJSON(g) {
  return { id: g.id, rev: g.rev, title: g.title, state: g.state, sectionTitle: g.section.title, closes: closesTokens(g), body: g.body }
}
function closesTokens(g) { return (closesLine(g) || '').split(/[,;]\s*/).map((s) => s.trim()).filter(Boolean) }
function mutableGoal(state, raw, command, options) {
  const id = resolveId(state, raw, options)
  const g = state.byId.get(id)
  if (g?.state === 'proposed') die(`${id} is proposed; use approve or withdraw, not ${command}`)
  return { id, g }
}
function ownClaim(argv, g) {
  if (g?.claim && g.claim.session !== sessionId() && !argv.force) die(`${g.id} is held by ${g.claim.session}, not this session; use --force only if certain`)
}
function dropClaim(state, id) { effect(() => fs.rmSync(claimPath(state.claimsDir, id), { recursive: true, force: true })) }
function cmdClaim(argv, state, raw) {
  const { id, g } = mutableGoal(state, raw, 'claim')
  if (g.claim && !argv.force) die(g.claim.session === sessionId() ? `${id} is already claimed by this session` : `${id} is claimed by ${g.claim.session}${g.claimStale ? ' (STALE; --force to take over)' : ''}`)
  if (!['open', 'claimed'].includes(g.state)) die(`${id} is ${g.state} (${g.statusRaw}); not claimable`)
  if (g.hasCycle || g.warnings.some((w) => w.includes('does not exist') || w.startsWith('unparseable dependency'))) die(`${id} has invalid dependencies; run verify`)
  if (g.unmetDeps.length) die(`${id} depends on ${g.unmetDeps.join(', ')}; not claimable yet`)
  if (g.ghostClaim && !argv.force) die(`${id} is IN PROGRESS with no claim record; recheck before --force`)
  const dir = claimPath(state.claimsDir, id)
  if (fs.existsSync(dir) && !g.claim && !argv.force) die(`${id} has an incomplete claim record; recheck before --force`)
  let branch = null
  try { branch = git(['rev-parse', '--abbrev-ref', 'HEAD']) } catch {}
  const priorFile = path.join(dir, 'prior-status.txt')
  const prior = g.state === 'claimed' && fs.existsSync(priorFile) ? fs.readFileSync(priorFile, 'utf8').trim() : (g.state === 'claimed' ? 'Outstanding' : g.statusRaw)
  const record = { goalId: id, title: g.title, session: sessionId(), pid: process.pid, branch, worktree: process.cwd(), startedAt: new Date().toISOString(), deps: g.deps, note: argv.note ?? null, takeover: argv.force && (g.claim || g.ghostClaim) ? { from: g.claim?.session ?? 'unknown', startedAt: g.claim?.startedAt, stale: g.claimStale } : null }
  rewriteStatus(state.ledger, id, `IN PROGRESS (claimed ${today()} by ${sessionId()})`)
  effect(() => {
    if (argv.force) fs.rmSync(dir, { recursive: true, force: true })
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(dir, 'claim.json'), JSON.stringify(record, null, 2) + '\n')
    fs.writeFileSync(priorFile, prior + '\n')
  })
  return `claimed ${id} — ${g.title}\nBefore merging: node scripts/goal-claim.mjs precheck ${id}\nWhen done: node scripts/goal-claim.mjs complete ${id}\n`
}
function cmdTouch(argv, state, raw, precheck = false) {
  const { id, g } = mutableGoal(state, raw, precheck ? 'precheck' : 'heartbeat')
  if (!g.claim) die(`no claim record for ${id}`)
  if (precheck || !argv.force) {
    if (g.claim.session !== sessionId()) die(`${id} is held by ${g.claim.session}, not this session`)
  }
  if (precheck && (FINISHED.has(g.state) || g.unmetDeps.length)) die(`PRECHECK FAILED for ${id}: finished or dependencies unmet`)
  effect(() => fs.utimesSync(g.claim._file, new Date(), new Date()))
  return precheck ? `precheck OK — ${id} still yours, dependencies still satisfied. Safe to merge.\n` : `heartbeat ${id}\n`
}
function cmdFinish(argv, state, raws, decline = false) {
  if (decline && !argv.note?.trim()) die('decline needs --note "<the ruling>"')
  const goals = raws.map((raw) => mutableGoal(state, raw, decline ? 'decline' : 'complete'))
  if (new Set(goals.map(({ id }) => id)).size !== goals.length) die('repeated goal id')
  for (const { id, g } of goals) {
    if (FINISHED.has(g.state)) die(`${id} is already ${g.state}`)
    ownClaim(argv, g)
  }
  const note = argv.note?.replace(/[()]/g, '').replace(/\s+/g, ' ').trim()
  let out = ''
  for (const { id, g } of goals) {
    rewriteStatus(state.ledger, id, decline ? `**Declined (${today()}: ${note})**` : `**Completed (${today()})**`)
    dropClaim(state, id)
    out += `${decline ? 'declined' : 'completed'} ${id} — ${g.title}\n`
    const unblocked = [...state.byId.values()].filter((v) => v.state === 'open' && v.unmetDeps.length === 1 && v.unmetDeps[0] === id)
    if (!decline && unblocked.length) out += `  now unblocked: ${unblocked.map((v) => v.id).join(', ')}\n`
    const stranded = [...state.byId.values()].filter((v) => !FINISHED.has(v.state) && v.deps.includes(id))
    if (decline && stranded.length) out += `  WARNING   ${stranded.map((v) => v.id).join(', ')} depend on it and can never be claimed; rewrite or decline them\n`
    if (!decline && closesLine(g)) out += `  closes    ${closesLine(g)}\n            close each confirmed item in the change that ships the goal\n`
  }
  const { archived } = archiveSections(state, { onlyDates: [...new Set(goals.map(({ g }) => g.section.date))] })
  return out + describeArchived(archived, state.archive)
}
function claimJSON(claim, stale) {
  return claim ? { session: claim.session, startedAt: claim.startedAt, branch: claim.branch, stale, fingerprint: claim._fingerprint } : null
}
function guardReleaseClaim(argv, state, id) {
  const claim = readClaims(state.claimsDir).get(id)
  const stale = claim ? isStale(claim, state.mainRoot, state.ttlMs) : false
  if (!claim || claim._fingerprint !== argv['if-claim'] || !stale) {
    die(JSON.stringify({ ...goalJSON(state.lookup(id)), claim: claimJSON(claim, stale), conflict: 'claim_changed_or_live' }), 4)
  }
}
function cmdRelease(argv, state, raw) {
  const { id, g } = mutableGoal(state, raw, 'release', { allowArchived: true })
  if (argv['if-claim'] !== undefined) {
    guardReleaseClaim(argv, state, id)
    transaction.guards.push(() => guardReleaseClaim(argv, state, id))
  }
  const dir = claimPath(state.claimsDir, id)
  if (!g) {
    if (!fs.existsSync(dir)) die(`${id} is archived and holds no claim`)
    const claim = state.claims.get(id)
    if (claim && claim.session !== sessionId() && !argv.force) die(`${id} is held by ${claim.session}; use --force`)
    dropClaim(state, id)
    return `released the leftover claim on archived goal ${id}\n`
  }
  if (!g.claim && !g.ghostClaim) die(`${id} is not claimed`)
  ownClaim(argv, g)
  const priorFile = path.join(dir, 'prior-status.txt')
  const prior = fs.existsSync(priorFile) ? fs.readFileSync(priorFile, 'utf8').trim() : 'Outstanding'
  if (classify(prior) !== 'open' && classify(prior) !== 'blocked') die(`${id} has an invalid saved prior status; no release written`)
  if (g.state === 'claimed') rewriteStatus(state.ledger, id, prior)
  dropClaim(state, id)
  return `released ${id} — status restored to "${prior}"\n`
}

function cmdArchive(argv, state) {
  const forceDates = argv.sections ?? []
  for (const date of forceDates) {
    if (!state.parsed.sections.some((s) => s.date === date)) die(`no section dated ${date} in the ledger`)
  }
  const { archived, refused } = archiveSections(state, { forceDates })
  for (const { sec, live } of refused) {
    process.stderr.write(`kept      ${sec.date} — ${sec.title.slice(0, 60)}: ${live.map((g) => `${g.id} is ${g.state}`).join(', ')}\n`)
  }
  if (!archived.length) {
    return 'nothing to archive — every section in the ledger still holds live work\n'
  }
  return describeArchived(archived, state.archive)
}

function cmdVerify(argv, state) {
  const errors = []
  const warnings = []
  for (const g of state.parsed.goals) {
    if (g.orphan) {
      errors.push(`goal heading outside any dated section (line ${g.line + 1}): ${g.raw}`)
      continue
    }
    if (g.state === 'proposed' && Date.now() - Date.parse(g.section.date) > 7 * 86400_000) warnings.push(`${g.id}: proposal older than 7 days; approve or withdraw`)
    if (g.state === 'unknown') errors.push(`${g.id}: unrecognised status "${g.statusRaw ?? ''}" — use Outstanding / IN PROGRESS / **Completed (date)** / **Declined (date: ruling)**`)
    for (const w of g.warnings) {
      const fatal = w.startsWith('dependency cycle') || w.includes('does not exist') || w.startsWith('duplicate goal id')
      ;(fatal ? errors : warnings).push(`${g.id}: ${w}`)
    }
    if (g.state === 'claimed' && g.unmetDeps.length) {
      errors.push(`${g.id}: claimed while ${g.unmetDeps.join(', ')} ${g.unmetDeps.length > 1 ? 'are' : 'is'} not Completed — dependency violated`)
    }
    if (!FINISHED.has(g.state)) {
      const declinedDeps = g.deps.filter((d) => state.lookup(d)?.state === 'declined')
      if (declinedDeps.length) warnings.push(`${g.id}: depends on declined ${declinedDeps.join(', ')} — it can never be claimed; rewrite or decline it`)
    }
    if (FINISHED.has(g.state) && g.claim) warnings.push(`${g.id}: ${g.state} but a claim record is still open — run release`)
    if (g.ghostClaim) warnings.push(`${g.id}: IN PROGRESS in the ledger with no claim record`)
    if (g.claim && g.claimStale) warnings.push(`${g.id}: claim by ${g.claim.session} is stale (${ago(Date.now() - claimActivityMs(g.claim, state.mainRoot))})`)
  }
  for (const sec of state.parsed.sections) {
    if (!sec.goals.length) {
      warnings.push(`section ${sec.date} — ${sec.title.slice(0, 50)} has no "### Goal N" headings, so the script cannot track it; once its work is done, run archive --section ${sec.date}`)
    } else if (sec.goals.every((g) => FINISHED.has(g.state))) {
      warnings.push(`section ${sec.date} — ${sec.title.slice(0, 50)} is finished but still in the ledger — run archive`)
    }
  }
  for (const [goalId] of state.claims) {
    if (state.byId.has(goalId)) continue
    if (state.archivedById.has(goalId)) warnings.push(`leftover claim on archived goal ${goalId} — run release ${goalId}`)
    else warnings.push(`orphan claim for ${goalId} — no such goal in the ledger or its archive`)
  }
  for (const line of errors) process.stderr.write(`ERROR  ${line}\n`)
  for (const line of warnings) process.stderr.write(`WARN   ${line}\n`)
  if (!errors.length && !warnings.length) process.stdout.write('verify: ledger clean\n')
  if (errors.length || (argv.strict && warnings.length)) process.exit(1)
}

// ---------------------------------------------------------------- proposal lifecycle
const PROPOSAL = "Outstanding (HARD GATE: proposed, waiting for the owner's approval"
function proposalStatus(status) {
  const gate = status.replace(/^\*\*|\*\*$/g, '').match(/^Outstanding\s*\(HARD GATE:\s*([\s\S]*)\)$/i)?.[1]
  if (classify(status) === 'proposed') return status
  return `${PROPOSAL}${gate ? `; after approval: ${gate}` : ''})`
}
function approvedStatus(g) {
  const gate = g.statusRaw.match(/; after approval:\s*([\s\S]*)\)\s*(?:\*\*)?$/i)?.[1]
  return gate ? `Outstanding (HARD GATE: ${gate})` : 'Outstanding'
}
function tombstoneIds(text) {
  const ids = new Set()
  for (const line of text.split('\n')) {
    const m = line.match(/^##\s+(\d{4}-\d{2}-\d{2})\s+—\s+Withdrawn before approval:\s+Goals?\s+([\d\s,to-]+)/i)
    if (!m) continue
    for (const token of m[2].split(',')) {
      const range = token.trim().match(/^(\d+)(?:\s+(?:to|-)\s*(\d+))?$/)
      if (!range) continue
      const start = Number(range[1]), end = Number(range[2] || range[1])
      if (end - start > 100000) die('invalid tombstone range')
      for (let n = start; n <= end; n++) ids.add(`${m[1]}#${n}`)
    }
  }
  return ids
}
function validateGoals(parsed, archivedById) {
  resolveDeps(parsed.goals, archivedById)
  const errors = []
  for (const g of parsed.goals) {
    if (g.orphan) { errors.push(`orphan goal heading on line ${g.line + 1}`); continue }
    if (g.state === 'unknown') errors.push(`${g.id}: unknown status`)
    for (const warning of g.warnings) {
      if (/dependency cycle|does not exist|duplicate goal id|unparseable dependency/.test(warning)) errors.push(`${g.id}: ${warning}`)
    }
  }
  return errors
}
function cmdAdd(argv, state, input) {
  if (argv._[1] !== '-' || argv._.length !== 2) die('add requires one section on stdin: add -')
  const source = parseLedger(input.replace(/\r\n/g, '\n').trim() + '\n')
  if (source.sections.length !== 1 || !source.goals.length || source.goals.some((g) => g.orphan)) die('add requires exactly one dated section with at least one goal')
  if (source.sections[0].line !== 0 || source.sections[0].end < source.lines.length - 1) die('add accepts only a dated section, with no outside headings or preamble')
  const numbers = source.goals.map((g) => g.num)
  if (new Set(numbers).size !== numbers.length || numbers.some((n) => n < 1 || !Number.isSafeInteger(n))) die('input goal numbers must be unique positive integers')
  if (source.goals.some((g) => !['open', 'blocked', 'proposed'].includes(g.state) || !/^Outstanding\b/i.test((g.statusRaw || '').replace(/^\*\*|\*\*$/g, '')))) die('new goals must start Outstanding (an optional HARD GATE is allowed)')
  const date = today()
  const reserved = new Set([...state.byId.keys(), ...state.archivedById.keys(), ...tombstoneIds(fs.existsSync(state.archive) ? readText(state.archive) : '')])
  let next = Math.max(0, ...[...reserved].filter((id) => id.startsWith(`${date}#`)).map((id) => Number(id.split('#')[1])))
  const mapping = new Map(numbers.map((n) => [n, ++next]))
  const oldDate = source.sections[0].date
  const renumber = (text) => text.replace(/\b(\d{4}-\d{2}-\d{2})#(\d+)\b|\bGoal\s+(\d+)\b|(?<![\w-])#(\d+)\b/gi, (all, refDate, fullN, goalN, hashN) => {
    const n = Number(fullN || goalN || hashN)
    if (!mapping.has(n) || (refDate && refDate !== oldDate)) return all
    return refDate ? `${date}#${mapping.get(n)}` : goalN ? `Goal ${mapping.get(n)}` : `#${mapping.get(n)}`
  })
  const lines = source.lines.map((line) => {
    const rewritten = renumber(line)
    if (!/^\s*(?:[-*]\s*)?\*\*Depends on:\*\*/i.test(line)) return rewritten
    return rewritten.replace(/(\*\*Depends on:\*\*\s*)(.*)$/i, (_, label, refs) => label + refs.split(/([,;]| and )/i).map((ref) => {
      const bare = ref.trim().replace(/[*`_]/g, '')
      return /^\d+$/.test(bare) && mapping.has(Number(bare)) ? ref.replace(bare, String(mapping.get(Number(bare)))) : ref
    }).join(''))
  })
  lines[0] = `## ${date} — ${renumber(source.sections[0].title)}`
  const restricted = Object.hasOwn(process.env, 'GOAL_ADD_ONLY')
  for (const g of source.goals) {
    const proposed = restricted || argv.proposed || g.state === 'proposed'
    lines[g.line] = `### Goal ${mapping.get(g.num)} — ${proposed ? proposalStatus(g.statusRaw) : g.statusRaw} — ${renumber(g.title)}`
  }
  const section = lines.join('\n').replace(/\s*$/, '') + '\n'
  const before = readText(state.ledger)
  const addition = `${before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n'}${section}`
  const combined = parseLedger(before + addition)
  const errors = validateGoals(combined, state.archivedById)
  for (const g of combined.goals) {
    if (state.withdrawn.has(g.id)) errors.push(`${g.id}: reserved by a withdrawn tombstone`)
    if ((g.body?.match(/^\s*(?:[-*]\s*)?\*\*Depends on:\*\*/gim) || []).length > 1) errors.push(`${g.id}: more than one Depends on line`)
  }
  const added = combined.goals.filter((g) => !g.orphan && g.section.line >= before.split('\n').length - 1)
  const warnings = []
  const used = new Set()
  const existing = new Set([...state.byId.values()].filter((g) => !FINISHED.has(g.state)).flatMap(closesTokens))
  const allowed = new Set((process.env.GOAL_ADD_ONLY || '').split(',').map((id) => id.trim()).filter(Boolean))
  if (restricted && !allowed.size) errors.push('GOAL_ADD_ONLY must list at least one Closes token')
  for (const g of added) {
    for (const token of closesTokens(g)) {
      if (restricted && !allowed.has(token)) errors.push(`${g.id}: Closes token outside GOAL_ADD_ONLY: ${token}`)
      if (existing.has(token) || used.has(token)) warnings.push(`${g.id}: Closes token already on another live goal: ${token}`)
      used.add(token)
    }
    warnings.push(...g.warnings.filter((w) => !/dependency cycle|does not exist|duplicate goal id|unparseable dependency/.test(w)).map((w) => `${g.id}: ${w}`))
  }
  for (const id of allowed) if (!used.has(id)) warnings.push(`selected id left out: ${id}`)
  for (const warning of warnings) process.stderr.write(`WARN   ${warning}\n`)
  if (argv.dryRun) {
    process.stdout.write(section)
    for (const error of errors) process.stderr.write(`ERROR  ${error}\n`)
    if (errors.length) die('section refused; no files changed')
    return ''
  }
  if (errors.length) die(errors.join('\n'))
  transaction.append = addition
  return added.map((g) => `${g.id}@${g.rev}\n`).join('')
}
function selectGoals(state, raws, command) {
  if (!raws.length) die(`${command} requires goal ids`)
  const goals = raws.map((raw) => state.byId.get(resolveId(state, raw, { allowWithdrawn: command === 'withdraw' })))
  if (new Set(goals.map((g) => g.id)).size !== goals.length) die('repeated goal id')
  return goals
}
function cmdApprove(argv, state, raws) {
  const goals = selectGoals(state, raws, 'approve')
  const selected = new Set(goals.map((g) => g.id))
  for (const g of goals) {
    if (g.state !== 'proposed') die(`${g.id} is not a proposal`)
    if (g.warnings.some((w) => /does not exist|dependency cycle|unparseable dependency/.test(w))) die(`${g.id} has invalid dependencies`)
    for (const id of g.deps) if (state.lookup(id)?.state === 'proposed' && !selected.has(id)) die(`${g.id} depends on ${id}, which would stay proposed`)
  }
  for (const g of goals) rewriteStatus(state.ledger, g.id, approvedStatus(g))
  return goals.map((g) => `approved ${g.id}\n`).join('')
}
function cmdWithdraw(argv, state, raws) {
  const goals = selectGoals(state, raws, 'withdraw')
  const selected = new Set(goals.map((g) => g.id))
  for (const g of goals) if (g.state !== 'proposed') die(`${g.id} is not a proposal`)
  for (const g of state.byId.values()) if (!selected.has(g.id) && g.deps.some((d) => selected.has(d))) die(`${g.id} depends on a goal selected for withdrawal`)
  const drop = new Set()
  for (const sec of state.parsed.sections) {
    if (sec.goals.length && sec.goals.every((g) => selected.has(g.id))) {
      for (let i = sec.line; i < sec.end; i++) drop.add(i)
    } else {
      for (const g of sec.goals) if (selected.has(g.id)) for (let i = g.line; i < g.bodyEnd; i++) drop.add(i)
    }
  }
  const byDate = new Map()
  for (const g of goals.filter((v) => !state.withdrawn.has(v.id))) (byDate.get(g.section.date) || byDate.set(g.section.date, []).get(g.section.date)).push(g)
  let archive = fs.existsSync(state.archive) ? readText(state.archive) : archiveHeader(state.ledger)
  for (const [date, group] of byDate) {
    const nums = group.map((g) => g.num).sort((a, b) => a - b)
    const closes = [...new Set(group.flatMap(closesTokens))]
    archive = `${archive.replace(/\s*$/, '')}\n\n## ${date} — Withdrawn before approval: Goals ${nums.join(', ')}${closes.length ? ` (${closes.join(', ')})` : ''}\n`
  }
  if (byDate.size) atomicWrite(state.archive, archive)
  atomicWrite(state.ledger, state.parsed.lines.filter((_, i) => !drop.has(i)).join('\n'))
  return goals.map((g) => `withdrawn ${g.id}\n`).join('')
}
function cmdUngate(argv, state, raw) {
  const { id, g } = mutableGoal(state, raw, 'ungate')
  if (g.state !== 'blocked' || !/^Outstanding\s*\(HARD GATE:/i.test(g.statusRaw.replace(/^\*\*|\*\*$/g, ''))) die(`${id} is not a gated Outstanding goal`)
  if (!argv.note?.trim()) die('ungate requires --note "<why>"')
  rewriteStatus(state.ledger, id, 'Outstanding')
  const parsed = parseLedger(readText(state.ledger))
  const changed = parsed.goals.find((v) => v.id === id)
  parsed.lines.splice(changed.line + 1, 0, '', `**Gate lifted (${today()}):** ${argv.note.replace(/\s+/g, ' ').trim()}`)
  atomicWrite(state.ledger, parsed.lines.join('\n'))
  return `ungated ${id}\n`
}

// ------------------------------------------------------------------------- main
function parseArgv(raw) {
  const argv = { _: [] }
  const values = new Set(['note', 'ttl', 'ledger', 'archive', 'claims', 'section', 'among', 'if-claim'])
  for (let i = 0; i < raw.length; i++) {
    const a = raw[i]
    if (['--force', '-f', '--json', '--strict', '--proposed', '--dry-run'].includes(a)) argv[a === '-f' ? 'force' : a.slice(2).replace('dry-run', 'dryRun')] = true
    else if (values.has(a.slice(2)) && a.startsWith('--')) {
      const value = raw[++i]
      if (!value || value.startsWith('--')) die(`${a} requires a value`)
      const key = a.slice(2)
      if (key === 'section') (argv.sections ??= []).push(value)
      else argv[key] = ['ledger', 'archive', 'claims'].includes(key) ? path.resolve(value) : value
    } else if (a.startsWith('--')) die(`unknown flag ${a}`)
    else argv._.push(a)
  }
  if (argv.ttl !== undefined && (!Number.isFinite(Number(argv.ttl)) || Number(argv.ttl) <= 0)) die('--ttl must be positive hours')
  return argv
}
function main() {
  const argv = parseArgv(process.argv.slice(2))
  const cmd = argv._[0] ?? 'status'
  const reads = new Set(['status', 'next', 'verify', 'version'])
  const writes = new Set(['add', 'approve', 'withdraw', 'ungate', 'claim', 'precheck', 'heartbeat', 'complete', 'decline', 'release', 'archive'])
  if (!reads.has(cmd) && !writes.has(cmd)) die(`unknown command "${cmd}"`)
  if (Object.hasOwn(process.env, 'GOAL_ADD_ONLY') && (argv.ledger || argv.archive || argv.claims)) die('GOAL_ADD_ONLY forbids path overrides; use the canonical project ledger and claim store')
  if (Object.hasOwn(process.env, 'GOAL_ADD_ONLY') && writes.has(cmd) && cmd !== 'add') die(`GOAL_ADD_ONLY permits only add; ${cmd} refused`)
  if (argv.sections && cmd !== 'archive') die('--section is supported only by archive; name goals by id')
  if (argv.among && cmd !== 'next') die('--among is supported only by next')
  if ((argv.proposed || argv.dryRun) && cmd !== 'add') die('--proposed and --dry-run are supported only by add')
  if (argv['if-claim'] !== undefined) {
    if (cmd !== 'release') die('--if-claim is supported only by release')
    if (!/^[0-9a-f]{64}$/.test(argv['if-claim'])) die('--if-claim requires the fingerprint from status --json')
  }
  if (cmd === 'version') { process.stdout.write('2\n'); return }
  const roots = resolveRoots(argv)
  if (path.resolve(roots.ledger) === path.resolve(roots.archive)) die('ledger and archive must be different paths')
  const input = cmd === 'add' ? fs.readFileSync(0, 'utf8') : null
  if (reads.has(cmd)) {
    const state = loadState(argv)
    if (cmd === 'status') cmdStatus(argv, state)
    else if (cmd === 'next') cmdNext(argv, state)
    else cmdVerify(argv, state)
    return
  }
  const raws = argv._.slice(1)
  if (!['add', 'archive'].includes(cmd) && !raws.length) die(`${cmd} requires goal ids`)
  if (!['add', 'archive', 'approve', 'withdraw', 'decline'].includes(cmd) && raws.length !== 1) die(`${cmd} requires exactly one goal id`)
  const transform = (state) => {
    if (cmd === 'add') return cmdAdd(argv, state, input)
    if (cmd === 'approve') return cmdApprove(argv, state, raws)
    if (cmd === 'withdraw') return cmdWithdraw(argv, state, raws)
    if (cmd === 'ungate') return cmdUngate(argv, state, raws[0])
    if (cmd === 'claim') return cmdClaim(argv, state, raws[0])
    if (cmd === 'precheck' || cmd === 'heartbeat') return cmdTouch(argv, state, raws[0], cmd === 'precheck')
    if (cmd === 'complete' || cmd === 'decline') return cmdFinish(argv, state, raws, cmd === 'decline')
    if (cmd === 'release') return cmdRelease(argv, state, raws[0])
    return cmdArchive(argv, state)
  }
  if (argv.dryRun) { transform(loadState(argv)); return }
  const output = writeChecked(argv, roots, transform)
  if (output) process.stdout.write(output)
}
try { main() } catch (error) {
  process.stderr.write(error.exitCode === 4 ? `${error.message}\n` : `goal-claim: ${error.message}\n`)
  process.exitCode = error.exitCode || 1
}
