# Documentation

| Path | What |
|---|---|
| `world/STORY.md` | The story bible: spine, proposal and alternate (proposal) |
| `world/OVERVIEW.md` | Early world draft, kept as an alternate -- not canon |
| `world/GLOSSARY.md` | Shared vocabulary (draft) |
| `world/TIMELINE.md` | Generated story timeline (from `world/timeline.json`) |
| `world/characters/` | Character records and their rendered sheets |
| `concepts/README.md` | Concept-first lifecycle, gates and template |
| `concepts/far-beyond-the-sun.md` | The core MMORPG concept (slice in progress) |
| `concepts/far-beyond-the-sun-report.md` | The slice's measurement report (what is measured, what is open) |
| `concepts/backlog.md` | Candidate concepts, proposals only |
| `architecture/MMORPG-RUNTIME.md` | Server-authoritative runtime for the MMORPG (implemented in part) |
| `decisions/` | Architecture decision records (one page per decision) |

## Rules

- World docs describe the **setting**. They do not describe code.
- Concept docs describe an **idea** and its evidence gates. They do not
  prescribe implementation details.
- Game docs describe **implementation** and live with the game under
  `games/<slug>/docs/`.
- Do not duplicate a document across levels; link instead.
