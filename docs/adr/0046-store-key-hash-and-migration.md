---
title: "ADR-0046: A fixed-length digest for the workspace store key"
type: decision
status: Accepted
date: 2026-12-07
issue: 456
supersedes: ""
---

# ADR-0046: A fixed-length digest for the workspace store key

## Context

Per-workspace editing state (anchor identity, served rows, undo history) lives in one
SQLite store at:

```text
$DSH_HOME/plugins/dsh-hashline-edittool/<projectKey>/hash-store.sqlite
```

`projectKey` encoded the cwd one character at a time: `/`, `\` and `:` became `-` (runs
collapsed), `[A-Za-z0-9._-]` stayed literal, and every other UTF-16 code unit became
`~XXXX` — a **five-fold** expansion — then the result was truncated to 251 characters
and wrapped in `--`. Key length therefore followed the user's directory name.

Windows' default limit is MAX_PATH = 260 including the terminating NUL (259 usable);
longer paths need `LongPathsEnabled` **and** an application manifest declaring
`longPathAware`, which is not the default.

Measured on the #456 report (Windows 11, `LongPathsEnabled=0`, 49-character plugin base,
70-character CJK workspace):

| Item | Length |
| --- | --- |
| Key | 209 |
| Key directory | 259 (`mkdir` succeeds, leaving an empty directory) |
| Database / `-wal` | 277 / 281 |

`new DatabaseSync()` throws `unable to open database file`. `PRAGMA journal_mode = WAL`
is not optional, so the real budget is the database path **+ 4**. Every tool that
resolves the store through `hashStorePath()` fails in that workspace, and the error
named neither the path nor its length nor the cause.

The same encoder had a second defect: `slice(0, 251)` made deep workspaces with the same
escaped prefix silently share one database.

`projectKey`'s only meaning is "where this workspace's database lives". It is not part
of the tool protocol, is never parsed back into a path, and has no second consumer — its
length had no reason to depend on the user's directory name.

The design was first proposed in #457 (Rosmeowtis). This record is the maintainer-side
implementation: same D1–D3, plus D4 and the diagnosable open failure the issue asked for.

## Decision

**D1 The key is a fixed-width digest of the resolved path.** `projectKey(cwd)` hashes
`resolvePath(cwd)` as UTF-8 with SHA-256 and encodes all 256 bits as base36, left-padded
with `0` to 50 digits (`36^49 < 2^256 <= 36^50`), inside `--…--`: a constant 54
characters. No truncation, no hex (40 hex digits carry 160 bits), no case folding — NTFS
can be made case-sensitive per directory, and folding would merge two real projects,
whereas a spelling difference costs at most one re-read. No `stat`, no `realpath`.

**D2 A legacy readable-key directory is migrated by renaming the whole directory,
before the store directory is created.** If the digest directory already holds
`hash-store.sqlite`, do nothing; otherwise `rename(legacyDir, digestDir)` moves
`-wal`, `-shm`, `hash-store.json` and `*.corrupt-*` with it. The hook must run before
`mkdir`: on Windows a rename onto an existing directory fails, and on POSIX it succeeds
only while the destination is empty. A destination that exists **without** a database
(an earlier open created the directory and then failed) is the one shape the rename
cannot handle on Windows — it warns and leaves the old store for a later attempt. Any
failure only warns, naming both paths; nothing is deleted and the two stores are never
merged. The old encoder is frozen as `legacyProjectKey`, read only by the migration and
pinned by golden tests.

**D3 `workspace.txt` beside the store records the SAME string the key hashes.** The
lexically resolved path, never a `realpath`: a directory's pointer must not name a path
whose key is a different directory. A session given the 8.3 short spelling on Windows
hashes the short form, and `realpath` would answer with the long form — a different key.
Rewritten only when the recorded path differs. Reading semantics are deliberately
unspecified; nothing consumes it yet.

**D4 The empty string is "no workspace", not "the current directory".** `configDir("")`
returns the plugin base directory, `withWorkspace(undefined | "")` runs the body outside
any scope, and `loadHashStore` normalizes both to the shared-home fallback. Before this,
`resolvePath("")` silently became `process.cwd()`, and seven call sites passed `?? ""`
expecting exactly that. Making `""` a key-encoding error (which an earlier draft of #457
did) turned a sentinel every tool relied on into a fatal error across the whole suite.
The sentinel is kept — but it now means what it says: there is no workspace.

**D5 A store that cannot be opened says so by name.** A failed `new DatabaseSync(...)`
is wrapped as `[E_STORE_OPEN]`, carrying the absolute path, its length, the Windows
budget (259, `-wal` adds 4) and the fix. The original message and the original `code` /
`errcode` are preserved, because `isBusyError` retries a lock and `isCorruptionError`
quarantines a NOTADB store — dropping them would turn a transient lock into a permanent
failure and a corrupt store into a hard error. The "shorten the path" advice is appended
only for SQLite's generic open failure, the shape an over-long path produces.

## Consequences

- The key is a constant instead of a function of the path. The reported workspace's
  database path drops from 277 to 122, and `-wal` from 281 to 126.
- The remaining budget is `DSH_HOME` **plus a fixed 107 characters** (the plugin
  directory segment, the 54-character key, `hash-store.sqlite`, and the `-wal` suffix),
  so `DSH_HOME` has 152 characters inside Windows' default 259. "However long
  `DSH_HOME` is" would be false wording.
- Readability moves to `workspace.txt`. Two spellings of the same workspace still
  produce two stores (unchanged); a re-read recovers, and nothing is written to the
  wrong file.
- A successful migration is invisible: undo, served rows, anchors and meta carry over.
  Without migration the old files are untouched but orphaned — undo and served start
  empty, old anchors answer `[E_STALE]`.
- Update together: both READMEs (Store section and the error-code table), the readable
  key assertions in `test/core/paths.test.ts`, and `CHANGELOG.md`.

## Alternatives

- **Keep the readable key and ask users to shorten `DSH_HOME` or enable long paths.**
  Pushes a system-configuration cost onto the user and leaves the key unbounded.
- **Truncated 40-hex (160 bits).** 44 characters, but discards half the entropy for ten
  characters; full base36 keeps all 256 bits.
- **Readable key when it fits, digest when it does not.** The key becomes a function of
  `DSH_HOME`'s length, two layouts coexist indefinitely, and the adaptation check can
  never be removed.
- **Fold case on win32.** Merges two real projects under per-directory case sensitivity.
- **Hash `realpath` instead of `resolvePath`.** Makes the key a function of the file
  system rather than of the string the host reported, and leaves D3's pointer
  inconsistency in place on Windows.

## Evidence

- Microsoft Learn, _Maximum Path Length Limitation_: MAX_PATH is 260 characters.
- The #456 report: key 209, directory 259, database 277, `-wal` 281; the same path opens
  with a `\\?\` prefix; a 209-character zero-file key directory exists on the reporter's
  machine.
- Local A/B on this tree: the six suites that failed under #457's draft (43 cases) pass
  with this change, and `test/core/paths.test.ts`,
  `test/core/store-key-migration.test.ts` and `test/core/issue-456-store-open.test.ts`
  pin the key width, the budget arithmetic, the migration round trip with real served
  rows, and the `[E_STORE_OPEN]` message.
