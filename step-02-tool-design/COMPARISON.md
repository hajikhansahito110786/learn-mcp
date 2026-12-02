# Bad tool vs good tool

Both versions store and read notes in Workers KV. Only the design differs.

| | Bad: `do_it` (src/bad-tool-example.ts) | Good: `create_note` / `get_note` (src/index.ts) |
|---|---|---|
| Name | Says nothing about the job | Verb and noun: says what it does |
| Description | None | Says when to use it and what it returns |
| Inputs | `a` and `b`, both `z.any()` | `title` and `body`, with length limits and helpful messages |
| Jobs per tool | Reads or writes, depending on a guess | One job per tool |
| Output | Plain text such as "ok" | Short text plus structured content |
| Annotations | None possible (it reads and writes) | `readOnlyHint` on reads, `destructiveHint` on delete |
| Errors | None, so a missing key returns the word "null" | Says what went wrong and what to do next |
| Safety | Can overwrite any KV key | Notes live under `note:` keys only |

## Why the good version is called correctly more often

The model never sees the code. It sees only the name, the description and the
schema. With `do_it`, a request like "save a note about Karachi Foods" matches
nothing, and the model has to guess what `a` and `b` mean. With `create_note`,
the description matches the request and the schema says exactly what to send.

When a call does go wrong, the good tools return an error that names the
problem and the next step, so the model can fix its own call instead of giving up.
