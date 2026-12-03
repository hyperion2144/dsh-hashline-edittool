---
title: "ADR-0046: A fixed-length hash digest for projectKey"
type: decision
status: Accepted
date: 2026-12-03
issue: 456
supersedes: ""
---

# ADR-0046: A fixed-length hash digest for `projectKey`

## Context

The plugin stores per-workspace editing state (anchors, served rows, undo) in a SQLite database at:

```text
$DSH_HOME/plugins/dsh-hashline-edittool/<projectKey>/hash-store.sqlite
```

`projectKey` ([paths.ts:35](../../src/infra/paths.ts)) encodes the cwd one character at a time: `/`, `\`, and `:` become `-` (runs collapsed), `[A-Za-z0-9._-]` stay literal, and every other UTF-16 code unit becomes `~XXXX`; the result is truncated to 251 characters and wrapped in `--`. Key length therefore grows linearly with the path (at most 255), and the database path adds `hash-store.sqlite` (17) plus the WAL suffix `-wal` (4). With the default `DSH_HOME` the plugin base directory is about 49 characters.

Windows' default path limit is **MAX_PATH = 260 characters including the terminating NUL (259 usable)**; longer paths require the `LongPathsEnabled` registry value and an application manifest declaring `longPathAware`, which is not the default. See Microsoft Learn: [Maximum Path Length Limitation](https://learn.microsoft.com/en-us/windows/win32/fileio/maximum-file-path-limitation).

Measured (70-character Chinese workspace, 49-character base):

| Item | Length |
| --- | --- |
| Key | 209 |
| Key directory | 259 (`mkdir` succeeds, leaving an empty directory) |
| Database / WAL | 277 / 281 |

`new DatabaseSync()` throws `unable to open database file`. `PRAGMA journal_mode = WAL` is not optional, so the real budget is 281. Every tool that resolves the store through `hashStorePath()` fails in that workspace.

The unbounded encoding also amplifies a truncation collision: `slice(0, 251)` makes deep workspaces with the same escaped prefix silently share a database. Case is preserved as written, so two spellings of the same directory get two databases; this ADR does not fold case (see D1).

`projectKey`'s only meaning is "where this workspace's database lives". It is not part of the tool protocol, is never parsed back into a path, and has no second consumer; yet its length is decided entirely by the user's directory name and environment. The plugin has no reason to ask a user to shorten `DSH_HOME`, move the workspace, or change a system-wide long-path setting just to store editing state.

## Decision

**D1 The key is a pure function of the cwd string; hash all 256 bits of SHA-256.** `projectKey(cwd)` hashes `resolvePath(cwd)` (what `configDir` already does) as UTF-8, without case folding: NTFS can enable case sensitivity per directory (see Alternatives), and folding would merge two real projects into one database. No stat, no realpath, no environment. Encode the digest in `0-9a-z` (base36), left-padded with `0` to exactly 50 characters: `36^49 < 2^256 <= 36^50`, so 50 is the shortest fixed-width string that holds all 256 bits. The key is `--<50>--` (54 characters), flat, no sharding; with no cwd the fallback remains `<base>/hash-store.sqlite`. No hex truncation — 40 hex characters carry only 160 bits.

**D2 Migrate the old database by renaming the whole directory, before `mkdir`.** If the new key directory already holds a database, do nothing; otherwise, on a legacy key directory, `rename(oldDir, newDir)` the entire directory (including `-wal`, `-shm`, `hash-store.json`, `*.corrupt-*`). The hook must run before `mkdir`: renaming onto an existing directory fails. A failed migration (`EBUSY` / `EPERM`) only emits a warning naming both paths; it never deletes and never merges. Freeze the old encoder as a migration reader, pin its output with golden tests, and never reuse it as a fallback.

**D3 `workspace.txt` contains only the workspace's absolute path.** Write the absolute path after resolving symlinks and junctions (fall back to the lexical path if resolution fails); no newline, no other metadata. Make no assumption about whether the user or an editor modified the file; reading semantics are left until provenance is actually needed and are not specified here.

## Consequences

- The key becomes a constant instead of a function of the path: 54 characters, the 70-character workspace's database path drops from 277 to about 125, leaving about 134 characters of headroom; collision probability is SHA-256's, and the truncation collision disappears.
- The price is readability: identifying a directory depends on the adjacent `workspace.txt`.
- Different spellings of the same workspace still produce two databases (unchanged, see D1); a re-read recovers, and nothing is written to the wrong file.
- A successful migration is invisible: undo, served, anchors and meta carry over. Without migration the source files are untouched, but the old database is orphaned: undo is empty, served is empty (range edits report `[E_RANGE_UNVERIFIED]`), old anchors are `[E_STALE]`; a re-read recovers. The two databases are deliberately never merged.
- Update together: the README Store section, the readable-key assertions in `test/core/paths.test.ts`, `CHANGELOG.md`, and both READMEs.

## Alternatives

- **Keep the readable key and ask users for long paths or a shorter `DSH_HOME`.** The key remains unbounded, and the system-configuration cost is pushed onto the user; it does not address the root cause.
- **Truncated 40-hex (160 bits).** A shorter key (44 characters), but it needlessly discards half the entropy; the full base36 form costs 10 more characters and keeps all 256 bits.
- **Use the readable key when it fits, the digest when it does not.** The key becomes a function of `DSH_HOME` length, two layouts coexist indefinitely, and the adaptation check can never be removed.
- **Fold case on win32.** NTFS is case-insensitive by default but can be made case-sensitive per directory (`fsutil file setCaseSensitiveInfo`, WSL); folding merges two real projects, whereas a spelling difference costs at most one re-read.

## Evidence

- Microsoft Learn: "the maximum length for a path is **MAX_PATH**, which is defined as 260 characters" — <https://learn.microsoft.com/en-us/windows/win32/fileio/maximum-file-path-limitation>.
- Measured (49-character base, 70-character Chinese workspace): key 209, key directory 259, database 277, WAL 281; `mkdir` succeeds at 259 and leaves an empty directory; `new DatabaseSync()` throws `unable to open database file` at 277; the same path opens with a `\\?\` prefix.
- The plugin base directory on this machine already contains a 209-character, zero-file key directory — the empty-store shape the report describes does occur.
- NTFS case: Microsoft Learn says the file system "supports setting case sensitivity with attribute flags per directory" — <https://learn.microsoft.com/en-us/windows/wsl/case-sensitivity>.
