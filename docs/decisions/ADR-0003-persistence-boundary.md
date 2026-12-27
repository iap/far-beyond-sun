# ADR 0003: Persistence boundary for the world server

Status: **accepted** (creator direction, accepted on consolidation, 2026-12-16)
Date: 2026-12-14
Implementation: landed. `apps/server/src/store.ts` holds the `Store`
interface, an in-memory implementation (default) and a SQLite implementation
(`node:sqlite`, schema-versioned, no new dependency) selected by
`dataFile`/`DATA_FILE`. Sessions are keyed by SHA-256 token hash, characters
and monotonic counters persist, and `test/store.test.ts` plus the room
restart test cover reopen/resume. Without `DATA_FILE` the server still runs
fully in memory, as tests do.
Related: [0001](ADR-0001-authoritative-server.md),
[../architecture/MMORPG-RUNTIME.md](../architecture/MMORPG-RUNTIME.md),
[../concepts/far-beyond-the-sun.md](../concepts/far-beyond-the-sun.md)

Note (2026-12-16): the `Store` sketch below is the original decision, not the
current interface. `apps/server/src/store.ts` now also has `touchSession`,
`listSessions`, `deleteCharacter`, `characterState`, `transaction` and `close`.
Tick-side writes are deferred to a post-step flush (`deferredWrites`), but
reads still touch the store: the kill-award transaction reads and saves the
character, and hello reads the character and the session. The store uses the
built-in `node:sqlite`, so no dependency was added, and both implementations
run the same store tests, including reopen and restart/resume. `SqliteStore`
creates the `DATA_FILE` parent directory if missing, takes a `<path>.lock` pid
lock (one writer only, with a `.lock.takeover` mutex while replacing a stale
lock) and runs in WAL mode.

Note (2026-12-27): the current interface differs from the sketch below in a
few more places. `IdKind` is now `"player" | "character"` only: activity and
group ids are not store counters, and group ids are in-memory (groups are
ephemeral room state and are never persisted). `createSession` is
`createSession(tokenHash: string, session: Session, expiresAt: number,
createdAt?: number)` -- the optional `createdAt` defaults to `Date.now()` and
is stored so the absolute session lifetime (`MAX_SESSION_AGE_MS`) survives a
restart; `listSessions()` returns it alongside `expiresAt`. Stored sessions
also carry `expiresAt` and `createdAt`.

## Context

The authoritative server keeps sessions, characters, xp and every room's
command log in memory: a restart wipes them (`apps/server/README.md`). The first
slice was deliberately in-memory, but the prototype now levels characters, and
the client keeps a bearer token in `localStorage` that outlives the process. The
id counters (`p_1`, `c_1`, `act_1`) also restart from one, so ids would collide
the moment anything is written to disk. The boundary has to be decided before
the data structures harden.

## Decision

**Persist the world layer; keep rooms ephemeral.**

Durable, surviving a restart:

- Character records: id, owning player id, name, archetype, level, xp, items,
  stats.
- Sessions: the token stored as a hash (SHA-256), with player id, character id,
  room hint and expiry.
- Monotonic counters for player, character, activity and group ids.

Ephemeral, rebuilt on restart:

- Rooms, groups, invites, chat, activity scores and in-flight command logs. A
  finished room's log may be flushed to disk for audit, but no gameplay
  decision reads it back.

Rules:

- **One writer.** Only the authoritative server touches the store; clients
  never do.
- **One seam.** The store sits behind a small interface so the slice can ship
  with an in-memory implementation and switch to SQLite without touching the
  room code:

  ```ts
  interface Store {
    nextId(kind: "player" | "character" | "activity" | "group"): number;
    loadCharacter(id: CharacterId): Character | undefined;
    saveCharacter(character: Character): void;
    createSession(tokenHash: string, session: Session, expiresAt: number): void;
    findSession(tokenHash: string): { session: Session; expiresAt: number } | undefined;
    revokeSession(tokenHash: string): void;
  }
  ```

- **No regressions.** A restart must not lower a level, remove an owned item or
  invalidate a live token.
- **Secrets stay secrets.** Tokens are hashed at rest, never logged, never in a
  URL.
- **Write at boundaries, not per tick.** Sessions and characters are saved on
  hello, kill award, room move and disconnect, and the 60 Hz loop defers its
  writes to a post-step flush; reads at hello and in the kill-award transaction
  still touch the store until a character cache exists.

## Consequences

- Progress and login survive a deploy; rooms do not, which matches the concept
  (activities are instanced, the world persists).
- The server gains a schema version to migrate, not a dependency: it uses the
  built-in `node:sqlite`.
- Tests keep using the in-memory store; the durable one needs a restart test
  that kills and restarts the process.
- Durable counters mean ids never collide across restarts.
- Character writes are small and infrequent, so tick performance is unchanged.

## Alternatives

- **Stay in-memory:** rejected past the slice; every restart is data loss and
  every token a dead end.
- **Snapshot the whole process to a JSON file:** simple, but it rewrites
  everything per save, has no transaction or concurrent-writer story, and one
  corrupt file loses all state.
- **PostgreSQL now:** right for many shards, but one process and one slice do
  not earn it; SQLite behind the same interface is a later swap.
- **Persist rooms and match state too:** rejected; match state is derived,
  ephemeral and already reproducible from the command log.
