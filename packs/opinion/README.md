# Opinion packs

Choose style preferences for a build without making them the default for every project. For example, in Pi you can request functional JavaScript and small patches together.

```sh
modulator config set opinions functional-js,minimal-changes
modulator explain --adapter pi
pi --modulator-role build
```

The first command saves the choice in [your own config](../../docs/cli-and-configuration.md#your-own-config), for every project and harness. The second shows which rules would load. The third starts a build. If the first file read is a Markdown document, only the small-patch preference has appeared so far. When the agent successfully reads a JavaScript file, the functional JavaScript preference arrives with that result. Later file reads do not repeat it.

| Name | Preference | When it can appear in a build |
| --- | --- | --- |
| [functional-js](functional-js/pack.json) | Pure functions, explicit inputs and I/O at the edges | First successful native read, edit or write of a JS, MJS or CJS file |
| [class-typescript](class-typescript/pack.json) | Encapsulate related state and operations | Same, for TS, MTS or CTS |
| [functional-ui](functional-ui/pack.json) | Function components and separate effects | Same, for JSX or TSX |
| [minimal-changes](minimal-changes/pack.json) | Favor direct solutions with few dependencies | Session start |
| [test-first](test-first/pack.json) | Reproduce the failure with a test before implementation when feasible | Session start |
| [defensive-boundaries](defensive-boundaries/pack.json) | Validate inputs at trust boundaries | Session start |

All six choices are off by default. They use **Tell** at most once each per session under the normal prompt budgets. In Pi, Claude Code and OpenCode, one can repeat after a [compaction](../../docs/cli-and-configuration.md#reminders-after-a-compaction) removed it. They never block a call or completion. Paths use lowercase extension globs. A shell command alone does not trigger a file preference. Start in the build role to receive start guidance.

## Selection and precedence

- Every harness reads `opinions` from your own config. `modulator config unset opinions` removes them. Repeated names are deduplicated. `modulator config set` refuses an unknown name. A session with an unknown name in the config file warns and uses no opinions.
- The selection is separate from stack detection. Choosing functional JavaScript leaves automatic TypeScript checks intact. The loader uses the installed opinion packs even with a custom stack directory. Repository config cannot opt users into these packs.
- Each selected pack uses [stack precedence](../README.md#layering-and-precedence). A trusted team rule can override a matching ID. To suppress one preference, disable its rule ID, such as `prefer-test-first`.
- Programmatic callers can pass `opinions: ['functional-js']` to `discoverPacks`. Ambient choices do not affect offline replay or the experimental headless runner. For a replay, pass a chosen pack file with `--pack` and explicitly name any other required stacks.
