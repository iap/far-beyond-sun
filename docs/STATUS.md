# Status

Where the project stands. This page carries stage facts and links only: every
number lives in
[concepts/far-beyond-the-sun-report.md](concepts/far-beyond-the-sun-report.md), the runtime shape in
[architecture/MMORPG-RUNTIME.md](architecture/MMORPG-RUNTIME.md), and the gates
in [concepts/README.md](concepts/README.md). Edit it at a gate transition or
when a decision is accepted or blocked, nothing else.

## Where we are

```mermaid
flowchart LR
  concept[Concept gate] --> prototype[Prototype gate]
  prototype --> slice[Vertical slice]
  slice --> playtest[Playtest evidence]
  playtest --> decision{Promote / reshape / kill}
  decision -- promote --> production[Production]
  decision -- reshape --> concept
  decision -- kill --> stop[Stop]
  classDef here stroke:#e11d48,stroke-width:3px
  class slice,playtest here
```

The marked stages are the current ones: the slice is built, and its exit
evidence is still open.

## Gate position

| Stage | Gate | Position | Evidence |
|---|---|---|---|
| Concept | Concept gate | **PASS** | [Concept document](concepts/far-beyond-the-sun.md) |
| Prototype | Prototype gate | **not formally closed** | No `prototypes/` artifact; the slice build answered the prototype question in practice ([report](concepts/far-beyond-the-sun-report.md)) |
| Vertical slice | Slice gate | **CURRENT** | Build, rules tests and CI pass; performance on target hardware not recorded ([report](concepts/far-beyond-the-sun-report.md)) |
| Playtest evidence | Slice exit | **CURRENT, open** | 0 of 10 sessions logged ([report](concepts/far-beyond-the-sun-report.md)) |
| Decision | Promote / reshape / kill | **not started** | [Report decision](concepts/far-beyond-the-sun-report.md) |
| Production | Production gate | **not started** | [Concept](concepts/far-beyond-the-sun.md) |

## Open and blocked decisions

| Decision | Who decides | Tracked at | Status |
|---|---|---|---|
| Server hosting | Creator | [Runtime open decisions](architecture/MMORPG-RUNTIME.md) | **open** |
| Players per shard and concurrency | Creator | [Runtime open decisions](architecture/MMORPG-RUNTIME.md) | **open** |
| World shape: open world, instanced or both | Creator | [Runtime open decisions](architecture/MMORPG-RUNTIME.md) | **open** |
| Accounts vs OpenGame packaging rules | Creator | [Runtime open decisions](architecture/MMORPG-RUNTIME.md) | **open** |
| Prediction depth beyond the local player | Creator | [Runtime open decisions](architecture/MMORPG-RUNTIME.md) | **open** |
| Canon: what players are, tone, the chip metaphor | Creator | [Concept open questions](concepts/far-beyond-the-sun.md) | **pending canon** |
| Slice decision | Playtest evidence | [Report](concepts/far-beyond-the-sun-report.md) | **blocked on evidence** |

## Evidence map

- Idea, metrics, kill criteria: [concepts/far-beyond-the-sun.md](concepts/far-beyond-the-sun.md)
- Measured numbers and their method: [concepts/far-beyond-the-sun-report.md](concepts/far-beyond-the-sun-report.md)
- Runtime shape and session flow: [architecture/MMORPG-RUNTIME.md](architecture/MMORPG-RUNTIME.md)
- Accepted decisions: [decisions/README.md](decisions/README.md)
- Workspaces and commands: [../README.md](../README.md)

## Keeping this honest

This page may state a stage, a gate outcome word (PASS / not measured /
blocked), an accepted ADR, an owner and a link. It must never quote a test
count, PR number, commit SHA, date, percentage, HUD reading, session count or
performance number: those belong to the report, and a copy here would silently
disagree with it later. A diagram is not evidence -- the report is.
