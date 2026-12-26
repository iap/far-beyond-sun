# Reports

A report is the evidence for one concept gate: what was measured, how, on what
machine, and what it means for the decision to promote, reshape or kill. It is
not a diary of the work and not a place to restate the concept.

## Naming

One file per slice, named `slice-N.md` (for example `slice-1.md`). A re-run of
the same slice appends a dated section with the new numbers; it does not replace
the earlier run, so the history of the evidence stays readable.

The first slice's report currently lives with its concept at
`docs/concepts/far-beyond-the-sun-report.md` (the measured field-line
report); there is no separate `slice-1.md`. When a second slice starts,
its report takes the `slice-N.md` name here.

## The honesty rule

Every number in a report is either:

- **measured** -- with the method, the environment and the commit recorded next
  to it, or
- **not measured** -- written as exactly that, with the procedure to measure it.

Never a guess, never an estimate presented as a measurement, and never a number
copied from another machine, run or document.

Two consequences worth spelling out:

- An automated test that asserts a budget (for example `p99 < 8 ms`) is evidence
  that the budget holds. It is not a measurement of the actual value. Quote the
  actual value only if you read it from a run.
- If a metric needs human testers, record who tested, in which browser, and how
  many sessions. A single session is an anecdote, not a result.
