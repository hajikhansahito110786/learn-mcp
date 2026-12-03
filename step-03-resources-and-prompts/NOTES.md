# Step 03 notes

Live server: https://learn-mcp-step-03.bootcamp-mcp-pk.workers.dev/mcp

## What I built
- Copied the step 02 notes server and renamed the Worker to learn-mcp-step-03.
- Added a resource template `note://{id}`: `resources/list` shows each note, `resources/read` returns its text.
- Added one prompt, `summarize_notes`, with an optional `tag` argument.
- The four tools (list_notes, get_note, create_note, delete_note) are unchanged.
- It uses the same KV namespace (binding NOTES) as step 02, so both servers see the same notes.

## Who chooses what
- Tool: the model chooses it.
- Resource: the app or user attaches it.
- Prompt: the user picks it from a menu.

## Tests
- tsc passed (exit code 0).
- The 6 old tests and 4 new tests in test/resources.spec.ts pass.
- A curl to the live URL showed the `note://{id}` template and the note in `resources/list`.

## Claude and ChatGPT
- Tools work in both. "List my notes" found "Karachi Foods call".
- Claude: the + menu and the / menu did not show the resource or the prompt.
- ChatGPT: the connector shows by name only. Its details page lists no resources or prompts.
- So the server works, but these two clients do not show resources or prompts in their menus. Client support varies.

## Lessons
- Check the Worker name in wrangler.jsonc before deploy. The same name would overwrite step 02.
- Check the cgroup line (run-....service) before any heavy command.
- The endpoint has no sign-in yet, so anyone with the URL can call the tools. Step 04 fixes that.

Screenshots: claude.png, chatgpt.png
