# Run manifest — quick-2026-12-23T1228

Synthetic quick pilot of the DSH plugin on three Neuralwatt routes. Not a Spec
Gym 2 replication and not statistically meaningful.

## Tracked artifacts

- `summary.md`, `summary.json` — generated report and provenance.
- `<model>/run-summary.json` — per-model worker summary.
- `<model>/<task>/<arm>-1/result.json`, `check-report.json`, `review.json` —
  lightweight per-attempt result and grader evidence.
- `<model>/<task>/<arm>-1/overlay-*.yml` — DSH test overlay files.

## Local raw artifacts (gitignored, retained in the working tree)

For each attempt directory, the following large raw files remain under
`bench/quick/results/quick-2026-12-23T1228/` and are not committed:

- `events.jsonl` — full harness event stream.
- `build-stdout.jsonl`, `review-stdout.jsonl` — raw DSH headless JSON streams.
- `candidate.patch` — submitted patch (review task).
- `logs/` at run root — per-model worker stdout/stderr and exit codes.

Planned failed runs `quick-2026-12-23T1226-invalid-add-dir` and
`quick-2026-12-23T1227-invalid-missing-credential` are likewise retained
locally only (gitignored) for debugging; they are not part of the pilot
results.
