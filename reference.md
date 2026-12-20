# Goal Ledger command reference

`goal-claim.mjs` arbitrates a shared `x-GOAL.md` using Node and Git only. Copy it into `scripts/` in a project. It reads the main checkout's ledger and archive and shares a claim store in the Git common directory, including across linked worktrees. It never reads findings-ledger files: Closes entries are opaque tokens, including legacy entries such as `x-TODO "thing"`.

## Formats and identity

A dated section has the form `## YYYY-MM-DD — Title`. Its goals have the form `### Goal N — Outstanding — Title`. A goal id is `YYYY-MM-DD#N`. `Goal N`, `#N` and `N` in a Depends on line refer to that section's date; full ids refer across dates. Sections on the same date continue numbering. Every goal should carry `**Depends on:** none` or a comma-separated list of prerequisite goals. A prerequisite clears only when Completed, including in the archive.

Recognised statuses are Outstanding, Outstanding with a HARD GATE, IN PROGRESS, Claimed, Completed and Declined, including bold forms. The legacy `Blocked (declined …)` form is Declined; other Blocked forms remain gated. In particular, an Outstanding HARD GATE containing an old DECLINED ruling stays blocked, preserving version 1 behaviour. Nested parentheses in a status work. Non-goal level-3 headings remain in the preceding goal body and revision. Other level-2 headings end a dated section.

Older G-number plus Status-line formats, `## Goal N:` format and prose-only files remain untouched and unclaimable. Version 2 does not convert them. Convert live goals separately before adopting the claim protocol. Fenced text is not a separate parser dialect; do not put goal-shaped headings inside code samples in a live ledger.

A bare command id (`2` or `#2`) resolves against the last section in file order holding an approved goal, including a finished goal, never against a proposal-only section. Use full ids for proposal actions. Session identity is `GOAL_SESSION_ID`, otherwise the current branch, otherwise the folder basename and process id. Set a unique stable slug for every worker. The host name is never written.

The revision is the first eight lowercase hexadecimal digits of SHA-256 over the goal heading and body exactly as parsed, including its status and whitespace up to the next goal or level-2 heading. `status --json` exposes it. Commands accepting ids also accept `id@revision`. A stale revision exits 4 and prints one current-goal JSON object on stderr. This check repeats on every retried transform. Bare full ids remain supported for existing workers; Clients must always send the revision shown to the owner.

## Proposals

A proposal uses this backward-compatible gate status:

```
Outstanding (HARD GATE: proposed, waiting for the owner's approval)
Outstanding (HARD GATE: proposed, waiting for the owner's approval; after approval: client confirms)
```

Version 1 sees a gate. Version 2 reports state `proposed`. A proposal is never claimable or finished. Claim, Complete, Release, Ungate and Decline refuse it and point to Approve or Withdraw. Verify warns when the section date is more than seven days old. Upgrade every worker to version 2 before using proposals.

Approve takes goal ids, never `--section`, because several sections can share a date. All selected goals must be proposals. Approving a goal while one of its prerequisites stays proposed refuses the whole operation. Approve restores plain Outstanding or the saved post-approval HARD GATE.

Withdraw takes proposals only. It refuses if any remaining live goal depends on the selection. It removes selected goal bodies, removes a whole section when nothing remains and appends a one-line archive tombstone naming the exact withdrawn numbers and Closes tokens. No declined goal or abandoned plan body is retained. Tombstones reserve ids permanently; sparse selections stay sparse. If interruption installed a tombstone while its live proposal remained, repeating Withdraw removes that proposal without duplicating the tombstone. Both `Goals 1, 3` and the older `Goals 1 to 3` tombstone forms reserve numbers.

## Commands

```
export GOAL_SESSION_ID=worker-1
node scripts/goal-claim.mjs version
node scripts/goal-claim.mjs status [--json]
node scripts/goal-claim.mjs next [--among YYYY-MM-DD#1,YYYY-MM-DD#2]
node scripts/goal-claim.mjs verify [--strict]
node scripts/goal-claim.mjs add - [--proposed] [--dry-run]
node scripts/goal-claim.mjs approve <id@rev>...
node scripts/goal-claim.mjs withdraw <id@rev>...
node scripts/goal-claim.mjs ungate <id@rev> --note "reason"
node scripts/goal-claim.mjs claim <id> [--note "reason"] [--force]
node scripts/goal-claim.mjs heartbeat <id> [--force]
node scripts/goal-claim.mjs precheck <id>
node scripts/goal-claim.mjs complete <id> [--force]
node scripts/goal-claim.mjs decline <id>... --note "owner ruling" [--force]
node scripts/goal-claim.mjs release <id> [--force] [--if-claim <fingerprint>]
node scripts/goal-claim.mjs archive [--section YYYY-MM-DD]...
```

Global sandbox overrides are `--ledger <path>`, `--archive <path>` and `--claims <path>`. Archive defaults to the ledger name with `-archive` before `.md`. A Git repository remains required. `--ttl <positive hours>` overrides the six-hour claim TTL. Unknown or missing flags and command arguments refuse with exit 1. `version` prints `2` without reading any repository.

Add reads exactly one dated section from stdin, dates it today, allocates numbers above all ids on that date in the ledger, archive and tombstones, and rewrites that section's Goal N, #N and full local-id references, plus bare numbers in Depends on lines. Cross-date full ids are preserved. New goals must start Outstanding, optionally gated or proposed. Add validates missing and unparseable dependencies, duplicate ids and cycles against the live ledger plus archive. It refuses without appending on errors. Duplicate Closes tokens warn, including duplicates inside the new section. Warnings do not by themselves refuse ordinary Add. It prints one `id@rev` per new goal on stdout. Dry-run prints final section text and diagnostics and creates no claim store or lock.

`GOAL_ADD_ONLY=M-0001,M-0002` restricts a Queue process. When the variable is present, even empty, every write except Add refuses before resolving the repository. Add forces proposals, rejects every Closes token outside the comma-separated selection and reports each selected token left out. An empty selection refuses. All Closes lines are checked. Path override flags are forbidden in this restricted mode, including on reads, so a Queue cannot redirect Add outside the canonical project files. Ordinary callers retain all sandbox overrides. Read commands still work. This environment variable is a capability boundary inside the script, not a sandbox against a process that can unset its own environment; Phase C's launcher must prevent that separately.

Ungate requires a gated Outstanding goal and a nonempty note. It restores Outstanding and inserts a dated Gate lifted line below the heading. It preserves dependencies.

Claim checks status, duplicate ids, dependency syntax, cycles, completed prerequisites and foreign or legacy claims under the lock. A claim directory is created with `mkdir`. The claim JSON and prior status are kept there. A successful Precheck checks ownership and prerequisites and refreshes activity; Heartbeat only refreshes activity. A successful Release restores the saved prior status and removes the claim. A foreign claim requires `--force`, including a leftover claim on an archived goal.

For an owner stale-claim release, send `release <id@rev> --force --if-claim <fingerprint>` using the displayed `claim.fingerprint` from `status --json`. The fingerprint is an opaque 64-character lowercase SHA-256 value over the exact claim record and filesystem identity/activity metadata. It changes when the claim is replaced or touched, even when the claimant and goal revision stay the same. Do not derive or persist it as an identity across upgrades; refresh it from Status for each action.

With `--if-claim`, Release requires both the same fingerprint and a still-stale claim under the existing TTL and dedicated-branch activity rules. It checks inside the shared writer lock, then repeats immediately before installing the change. A missing, replaced, refreshed or live claim exits 4 with current-goal JSON on stderr, including `claim` and `conflict: "claim_changed_or_live"`. No goal or claim mutation occurs. This includes missing or unreadable claim records and ledger-only claims. A stale goal revision retains its existing exit-4 response. The app must refresh after either refusal; never silently retry using a new fingerprint. This option does not relax ownership checks: releasing a foreign claim still requires `--force`. Without the option, legacy Release behavior is unchanged, including releasing a live claim owned by the current session. Heartbeat and Precheck use the same lock. Writers that ignore that lock remain outside the atomicity guarantee.

Complete marks the goal Completed, removes its claim and prints its Closes line and the goals it unblocked. Decline accepts several goals under one lock, requires a note, validates the entire selection before writing, marks Declined and warns about dependent goals. Parentheses and line breaks are removed from the stored decline note so status syntax remains valid. Complete and Decline automatically archive newly finished sections. They do not read or close findings-ledger rows themselves.

Archive moves a whole section only when all its goals are Completed or Declined. `--section` additionally permits goal-less sections on those dates, and never forces live work into the archive. Archive is written before the live file: interruption can leave duplicate finished sections, never lose both copies. A later Archive recognises byte-identical archived sections and removes only the redundant live copy. Do not hand-move sections.

Next returns the first claimable goal in file order. `--among` limits it to listed ids and respects their order. Exit 3 means none can start. With `--among`, exit 5 means none can start now but a selected goal or a transitive prerequisite has a live claim; the worker should wait. Stale claims require explicit takeover and are not automatically selected.

Status JSON retains all version 1 fields and adds `rev`, `closes`, `sectionTitle`, `claim.fingerprint` and the `proposed` state. It reports the ledger and archive paths, archive goal count, claim directory and session. Reads (`status`, `next`, `verify`, `version`) never create the claim store. Precheck is a write because it refreshes a claim timestamp.

Verify reports errors for missing dependencies, cycles, duplicate ids, resurrected tombstone ids, unknown statuses, orphan goal headings and claims whose dependencies are unfinished. Warnings include inferred dependencies, unparseable legacy references, unfinished cleanup, goal-less sections, declined prerequisites, stale and orphan claims, ledger-only claims and old proposals. Errors exit 1; warnings do so only with `--strict`.

## Writing and recovery

Every writer takes `.git/goal-claims/.ledger.lock`, loads current files inside it, validates and stages its transform. The lock records a token, pid and start time. A lock older than 120 seconds is reported as expired but is never automatically deleted, since a paused writer can still own it. A waiter times out after 15 seconds for a younger lock. Inspect owner metadata before independently recovering an abandoned lock. This deliberately tightens version 1's unsafe age-only removal. No process is signalled. Cleanup only removes a lock bearing the writer's own token.

Before installation, the script rereads both ledger and archive. When an input changed, it discards temporary output and reruns the transform against fresh text, up to three attempts. Every rename also checks both inputs immediately before installation. Temporary files are unique, created exclusively and cleaned on every normal error path. Claim changes are deferred until the checked text is installed. Add uses a single O_APPEND write under the lock. This preserves external appends rather than replacing the file.

The final instant between recheck and rename remains outside the protection of a writer that ignores the lock. If files change after an archive installation but before the ledger installation, the command refuses with a recovery message; a finished duplicate is repaired by Archive. A crash between a claimed heading and its claim JSON leaves a conservative ledger-only claim for owner review. Never use hand edits as a concurrent write protocol. Keep commentary in the append-only period log and use these commands for goal writes.

Claim freshness is the newest of its record modification time, start time and latest commit on a dedicated branch. Commits on main/master do not keep another worker's claim alive. Force takeover records the old claimant. It never signals that worker.

## Worker protocol and installation

Before each goal: Status, Claim, build, Heartbeat on long runs, Precheck immediately before merging, Complete, then close only confirmed Closes items in the shipping change. Do not claim from an earlier cached read. Run workers must honour exit 5 and must have unique session ids.

Copy the script into scripts/ and the test file into `scripts/__tests__/` inside your project. Back up any previous version and upgrade while workers are idle.

Run `node --test goal-claim.test.mjs`. Tests use temporary repositories beneath the test file's directory and clean them when done. They spawn at most two concurrent CLI children for race checks, with no native builds, owner processes or signal calls.
