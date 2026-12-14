# chat legacy vs compiled RTDB rules

Paired hand-written and DSL-compiled RTDB ruleset fixtures:

| fixture | source |
| --- | --- |
| `legacy-main.rules.json` | main database rules (hand-written, JSONC) |
| `legacy-shard.rules.json` | shard database rules (hand-written, JSONC) |
| `compiled-main.rules.json` | main database rules (compiled by the constraints DSL) |
| `compiled-shard.rules.json` | shard database rules (compiled by the constraints DSL) |

`packages/rules/test/rtdb/rules-diff.test.ts` uses them as the acceptance input for
`diffRtdbRules(legacy, compiled, { ignoreEquivalent: true })`.
