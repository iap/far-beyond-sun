# Concept backlog

Status: **proposals only.** None of these is approved, scheduled or prototyped.
Each exists to show what a concept entry looks like and to test the concept gate.
Any of them may be killed on paper, which is the point.

Ordering is not a roadmap.

## 1. Duel Protocol

One-liner: two heroes, one arena, first to three takedowns wins.

- Core loop: `approach → trade → dodge → punish → reset`.
- Win: three takedowns, or the opponent's Core shard destroyed.
- Lose: the reverse.
- Scope: one arena, ~3 minute matches, no minions.
- Primitives needed: movement, abilities, damage/shields, respawn, round state.
- Kill criteria: if a mirror match is decided by hero pick rather than play, or
  a round takes longer than 90 s on average, stop.

## 2. Wave Defense

One-liner: hold one lane against escalating waves with a small hero squad.

- Core loop: `position → spend → defend → upgrade → survive`.
- Win: survive N waves.
- Lose: the Core behind you falls.
- Scope: one lane, 10–15 minutes, 1–3 heroes.
- Primitives needed: wave spawning, structures, economy, abilities, scaling.
- Kill criteria: if wave 1 and wave 8 require the same decision, stop.

## 3. Lane Sprint

One-liner: a 10-minute single-lane push race, no hero deaths, pure tempo.

- Core loop: `push → trade → rotate → break → race`.
- Win: destroy the enemy Core first.
- Lose: the reverse.
- Scope: one lane, 10 minutes, 1v1 or 2v2.
- Primitives needed: lanes, minions, structures, movement, abilities.
- Kill criteria: if the match is decided in the first two minutes, stop.

## 4. Core Raid

One-liner: a co-op boss raid where the Overclock Core learns from the fight.

- Core loop: `scout → bait → burst → recover → repeat`.
- Win: kill the Core before the timer.
- Lose: the timer ends or the team wipes.
- Scope: one arena, 8–12 minutes, 1–4 players.
- Primitives needed: boss phases, aggro, area attacks, co-op abilities.
- Kill criteria: if the fight is a stat check rather than a pattern to learn,
  stop.

## How to add one

Copy the template from [README.md](README.md), fill every field honestly, and
bring it to review before writing any code. A concept that cannot state its kill
criteria is not ready.
