# Tailwind CLI stylesheet guidance

These are build-role reminders. Each rule can speak once per session after a successful file operation. No rule runs the CLI, edits files or gates completion.

## Decisions

| Rule | Evidence | Preventable cost and exception |
| --- | --- | --- |
| `tailwind-v3-entry` | Read the v3 input with the three standard `@tailwind` layers in order. | Replacing a palette can remove utilities used by existing templates. Check the active config and [extend the theme](https://v3.tailwindcss.com/docs/theme) when adding values. A restricted palette can justify replacement. |
| `tailwind-v4-entry` | Read the v4 input with a single `@import "tailwindcss";` and no explicit config. | A plain custom property or an unreferenced JS config can leave a requested utility missing. Choose the matching [theme variable namespace](https://tailwindcss.com/docs/theme) for utility generation. A private CSS variable can stay in `:root`. |
| `tailwind-v4-compat` | Read the v4 input with a literal `@config`, including entries that also use `@theme`. | Changing a shared JS token can leave a CSS override untouched or change another app. Check both definitions and which consumers should change. [Tailwind merges these sources and gives CSS precedence](https://tailwindcss.com/docs/functions-and-directives). |
| `tailwind-config-removed` | A reconstructible edit kept the v4 import and removed the single explicit `@config`. | Config-only values and plugins may disappear even if the build passes. Check representative output against the migration scope before deciding whether to restore the directive. [v4 requires an explicit reference](https://tailwindcss.com/docs/upgrade-guide). |

## Evidence and limits

Startup looks for a package declaring `tailwindcss` and a single distinct CSS input across recognized scripts. The supported script names are `build`, `dev` or `watch`, optionally suffixed with `:css`, `:styles` or `:tailwind`. These are examples of recognized commands in `package.json`.

```json
{
  "devDependencies": { "tailwindcss": "^4.1", "@tailwindcss/cli": "^4.1" },
  "scripts": {
    "build:css": "tailwindcss -i ./src/input.css -o public/app.css --minify",
    "dev:css": "npx @tailwindcss/cli -i ./src/input.css -o public/app.css --watch"
  }
}
```

The [v3 CLI](https://v3.tailwindcss.com/docs/installation) uses `tailwindcss` or `npx tailwindcss`. The [v4 CLI](https://tailwindcss.com/docs/installation/tailwind-cli) needs the separate `@tailwindcss/cli` package. A script identifies intended input. It cannot prove which build a deployment actually runs.

At file time the nearest package must own this exact input. Each required package must have a direct simple major declaration (a numeric version with optional `^` or `~`) and an installed release of the same major inside the checkout. Hoisted installs can count. This checks majors only. The adapter reads bounded local files and never executes scripts or resolves a config path.

Only literal relative CSS paths with `-i` or `--input` are recognized. Output, watch and minify flags are supported. Shell pipelines, variables, quoted paths, framework import graphs, PostCSS and Vite discovery are outside scope. The scanner accepts at most 128 Ki characters, skips comments and strings, and declines additional imports, unsupported top-level statements and ambiguous directives. This is a syntax check, with no proof that the referenced config exists or loads successfully.

The removal check needs unique nonempty replacement text in the current file. A deletion with an empty replacement, a full write or a read alone supplies too little history. From the project root, use `modulator explain --file src/input.css` to inspect read evidence. Adding `--operation edit` cannot establish a removal without the real edit.

## Checking usefulness

From the Modulator repository root, run `node --test test/tailwind-signals.test.mjs`. The offline screen replays eight decisions in [four contrasting pairs](../../../src/eval/tailwind-scenarios.mjs), each with the same file evidence and a different intended outcome. Tests cover delivery and silence. Actual model improvements and the cost of unwanted reminders remain unmeasured.
