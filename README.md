# Goal Ledger

![Worker A holds the index task. Worker B waits. Search becomes available after the index completes.](docs/overview.svg)

Two agents can work in separate Git worktrees and still pick the same task. Goal Ledger gives them one Markdown queue and an atomic claim for each goal.

## Try a two-worker race

Use Node.js 22+ and a recent Git on a local filesystem. From this checkout, create a disposable repository.

```sh
tool="$PWD/goal-claim.mjs"
demo=$(mktemp -d)
git init -q "$demo"
cd "$demo"
cat > x-GOAL.md <<'END'
## 2026-01-01 — Search

### Goal 1 — Outstanding — Build the index

**Depends on:** none

### Goal 2 — Outstanding — Connect search

**Depends on:** 1
END
export GOAL_SESSION_ID=worker-a
node "$tool" status
node "$tool" claim 2026-01-01#1
GOAL_SESSION_ID=worker-b node "$tool" claim 2026-01-01#1
```

The last command should refuse the competing claim. Goal 2 waits for Goal 1. Simulate the first worker finishing in the same shell.

```sh
node "$tool" precheck 2026-01-01#1
node "$tool" complete 2026-01-01#1
GOAL_SESSION_ID=worker-b node "$tool" next
```

## In a working project

Copy `goal-claim.mjs` into `scripts/` and keep a single `x-GOAL.md` in the main checkout. Give every worker a unique stable `GOAL_SESSION_ID`. Use `heartbeat` during long jobs and `precheck` before integrating changes. Finished sections move to `x-GOAL-archive.md`. The [command reference](reference.md) covers proposals, revision checks, dependencies and guarded recovery.

All workers must share the same Git common directory. Independent clones do not coordinate. Use trusted repositories with a standard main checkout. Review ledger changes before committing, keep secrets out of notes and never force a takeover just because a worker looks quiet.

## Test

Run `node --test goal-claim.test.mjs` from this checkout. Tests exercise actual temporary repositories, interrupted writes and concurrent claims.
