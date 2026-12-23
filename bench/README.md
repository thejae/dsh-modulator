# Benchmark harness

This directory contains the DSH headless A/B harness for the Workhorses
benchmark notes in `docs/workhorses-benchmark-*.md`, plus a small synthetic
quick-pilot suite. The quick pilot is **not** a Spec Gym 2 replication and is
not statistically meaningful.

## Quick pilot

Tasks live in `quick/tasks.json` with their fixture repos and hidden external
graders under `quick/`. Hidden grading material is outside the agent-visible
repo checkout; the runner copies only the task repo into an isolated worktree.

Run one model worker (the three workers are run in parallel with at most three
concurrent Neuralwatt requests in total):

```sh
node bench/ab-dsh.mjs \
  --tasks bench/quick/tasks.json \
  --model neuralwatt/deepseek-v4.1-flash \
  --arm both --repeat 1 --review-repair --max-repairs 1 \
  --timeout-ms 480000 --review-timeout-ms 180000 \
  --out bench/quick/results/<run-id>/deepseek-v4.1-flash \
  --run-id <run-id> --operator <name>
```

Use `glm-5.3-flash` and `qwen4-35b` for the other two models, with a hard
35-minute wall-clock cap per model worker. Both arms run per task in
interleaved order, and `--review-repair` applies only to the profiled arm; the
baseline coding arm runs one build phase with the plugin disabled.

Neuralwatt headless runs disable the managed credential store, so the
`DSH_NEURALWATT_ACCOUNT_90A2A736` credential ref must be present in the worker
launch environment (or a launch `.env` file). Do not commit credentials.

Generate the report from `result.json` files:

```sh
node bench/report.mjs bench/quick/results/<run-id> \
  --run-id <run-id> --operator <name>
```

Raw event/stdout logs and candidate patches stay in `bench/quick/results/` but
are gitignored; committed run artifacts are `summary.md`, `summary.json`,
per-model `run-summary.json`, and lightweight `result.json`/check metadata.

## Tests

```sh
node --test bench/test/core.test.mjs
```
