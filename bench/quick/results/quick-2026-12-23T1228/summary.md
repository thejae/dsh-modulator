# DSH benchmark report

> Synthetic quick pilot; not a Spec Gym 2 replication and not statistically meaningful. Author columns are reference constants, not our measurements.

## Table 1 — Coding pass rate (quick synthetic pilot)

| Model | Our DSH baseline | Our DSH profiled | Δ DSH | Author baseline (ref) | Author profiled (ref) | Author caveat |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| DeepSeek V4.1 Flash | 100.0% (2/2) | 100.0% (2/2) | +0.0 pp | 77.4% (65/84) | 97.6% (82/84) | Author DeepSeek official row; different provider route. |
| GLM-5.3 Flash | 100.0% (2/2) | 100.0% (2/2) | +0.0 pp | — | — | Not a study route; only authored review patches. |
| Qwen4 35B | 100.0% (2/2) | 50.0% (1/2) | -50.0 pp | 38.1% (32/84) | 56.0% (47/84) | Author Qwen4 35B A3B via Morph; author's Qwen profile not released. |

## Table 2 — Review accuracy (quick synthetic pilot)

| Model | Our DSH baseline | Our DSH profiled | Δ DSH | Author baseline (ref) | Author profiled (ref) | Author caveat |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| DeepSeek V4.1 Flash | 100.0% (1/1) | 100.0% (1/1) | +0.0 pp | 50.0% (14/28) | 89.3% (25/28) | Author DeepSeek official row; different provider route. |
| GLM-5.3 Flash | 100.0% (1/1) | 100.0% (1/1) | +0.0 pp | — | — | Not a study route; only authored review patches. |
| Qwen4 35B | 100.0% (1/1) | 100.0% (1/1) | +0.0 pp | 50.0% (14/28) | 46.4% (13/28) | Author Qwen4 35B A3B via Morph; author's Qwen profile not released. |

### Review components

| Model | Arm | Target defects located | Clean patches accepted |
| --- | --- | ---: | ---: |
| DeepSeek V4.1 Flash | dsh-baseline | 1/1 | 0/0 |
| DeepSeek V4.1 Flash | dsh-profiled | 1/1 | 0/0 |
| GLM-5.3 Flash | dsh-baseline | 1/1 | 0/0 |
| GLM-5.3 Flash | dsh-profiled | 1/1 | 0/0 |
| Qwen4 35B | dsh-baseline | 1/1 | 0/0 |
| Qwen4 35B | dsh-profiled | 1/1 | 0/0 |

## Table 3 — Cost, time, and resource use (our runs)

| Model | Arm | Attempts (n) | Mean list-price cost/attempt | Median min | P90 min | Mean turns | Mean tool calls | Mean input / cache-read / output tokens | Notes |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| DeepSeek V4.1 Flash | dsh-baseline | 2 | $0.0017 | 0.19 | 0.21 | 1.0 | 5.0 | 3136 / 27264 / 1416 | cost coverage 2/2 |
| DeepSeek V4.1 Flash | dsh-profiled | 2 | $0.0062 | 0.58 | 0.82 | 1.5 | 16.0 | 11011 / 71104 / 5843 | cost coverage 2/2 |
| GLM-5.3 Flash | dsh-baseline | 2 | $0.0091 | 1.16 | 1.19 | 1.0 | 14.0 | 14743 / 96480 / 8058 | cost coverage 2/2 |
| GLM-5.3 Flash | dsh-profiled | 2 | $0.0171 | 1.85 | 2.67 | 1.5 | 20.0 | 28582 / 180416 / 14893 | cost coverage 2/2 |
| Qwen4 35B | dsh-baseline | 2 | $0.0053 | 1.11 | 1.46 | 1.0 | 13.5 | 13636 / 162016 / 10982 | cost coverage 2/2 |
| Qwen4 35B | dsh-profiled | 2 | $0.0114 | 2.47 | 4.37 | 1.0 | 19.5 | 25581 / 213344 / 25664 | cost coverage 2/2 |

## Task summary

| Task | Role | Attempts | Passed | Invalid |
| --- | --- | ---: | ---: | ---: |
| review-format-bytes | review | 6 | 6 | 0 |
| wrap-text | build | 6 | 5 | 0 |

## Data provenance

- Run id: quick-2026-12-23T1228
- Generated (UTC): 2026-12-23T04:36:50.902Z
- Run window: 2026-12-23T04:27:53.080Z → 2026-12-23T04:34:16.736Z
- Operator: dsh-modulator
- Task set: quick-pilot-2026-12-23 | tasks: 2 | attempts per task/arm: 1
- Task-set SHA-256: 23e1ab2aacd78ba3dda9f6e586445547aa07feba532d72d0ffa4de6cc0eb14c9
- Models: deepseek-v4.1-flash, glm-5.3-flash, qwen4-35b
- Reasoning efforts: max, high
- Plugin version: 0.2.0 | plugin commit: 80089b76857aad01c5ff6159b86412c2531152dc
- Profile (deepseek-v4.1-flash): /home/ubuntu/dev/dsh-modulator/bench/profiles/neuralwatt-deepseek-v4.1-flash.profile.json | SHA-256: fc0aaa55d9bc336cc82df1f9d02698744f9f179aaa1139e37b066cb219a0aef4
- Profile (glm-5.3-flash): /home/ubuntu/dev/dsh-modulator/bench/profiles/neuralwatt-glm-5.3-flash.profile.json | SHA-256: 5cfc4a20c5bfc6e728eb9e44a44d0ea17def1e313906f434d85d587fd1782225
- Profile (qwen4-35b): /home/ubuntu/dev/dsh-modulator/bench/profiles/neuralwatt-qwen4-35b.profile.json | SHA-256: f86431e7a943c9098309b463f0e10e4c934b6794e079ad5b46f4d54e7a83a51f
- Harness: DSH 0.3.0-rc.4 (9e7a0955611d0ce6ad198b8b750cbb90ee1d120b) | dsh-neuralwatt 0.5.0
- Pricing source: dsh-neuralwatt catalog /home/ubuntu/.dsh/cache/dsh-neuralwatt/catalog.json fetchedAt=2026-12-23T03:50:28.693Z
- Harness commits: 9e7a0955611d0ce6ad198b8b750cbb90ee1d120b
- DSH headless flags: --profile bench --patch bench/profiles/dsh-patch.yml --patch <overlay> --permission-mode workspace-write --add-dir <git-dir> --approval-policy never --json -
- Commands:
  - `node bench/ab-dsh.mjs --tasks bench/quick/tasks.json --model neuralwatt/deepseek-v4.1-flash --arm both --repeat 1 --review-repair --max-repairs 1 --timeout-ms 480000 --review-timeout-ms 180000 --out bench/quick/results/quick-2026-12-23T1228/deepseek-v4.1-flash --run-id quick-2026-12-23T1228 --operator dsh-modulator`
  - `node bench/ab-dsh.mjs --tasks bench/quick/tasks.json --model neuralwatt/glm-5.3-flash --arm both --repeat 1 --review-repair --max-repairs 1 --timeout-ms 480000 --review-timeout-ms 180000 --out bench/quick/results/quick-2026-12-23T1228/glm-5.3-flash --run-id quick-2026-12-23T1228 --operator dsh-modulator`
  - `node bench/ab-dsh.mjs --tasks bench/quick/tasks.json --model neuralwatt/qwen4-35b --arm both --repeat 1 --review-repair --max-repairs 1 --timeout-ms 480000 --review-timeout-ms 180000 --out bench/quick/results/quick-2026-12-23T1228/qwen4-35b --run-id quick-2026-12-23T1228 --operator dsh-modulator`

Selection: latest attempt per model/task/arm by start time (repeat 1 in the quick pilot). Infrastructure/invalid runs are listed and excluded; timeouts and ordinary failures count as failed attempts. Cost uses the Neuralwatt catalogue list-price formula and is not an invoice. The quick pilot has one attempt per task/arm/model, so intervals and significance are omitted.
