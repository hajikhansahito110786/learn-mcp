# Step 00 notes: readiness check

## Tool versions (on my VPS, user mcpdev)

- node v24.22.3 (installed with nvm for this user only)
- npm 11.19.1
- git 2.43.0
- wrangler 4.168.0

## The seven checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Done with this commit: committed, tagged step-00-done and pushed from the VPS command line | Fork, clone, sync, .gitignore and git check-ignore |
| 2. The terminal | Passed | Ran the four version commands and the environment variable test (a new window does not inherit it) |
| 3. Reading TypeScript | Passed after one correction | Walked through checkStock line by line; the empty sku fails the min(1) rule |
| 4. HTTP, JSON and APIs | Passed | curl against the GitHub API: status 200, content-type JSON, default_branch main; 404 for a missing repo |
| 5. SQL basics | Passed | JOIN, WHERE and GROUP BY; WHERE filters rows before they are grouped |
| 6. Keeping secrets safe | Passed | Secrets go in .dev.vars locally and wrangler secret put in production; after a leak, rotate the key first |
| 7. Working with Claude in a project | Adapted | Free web Claude, no Claude project; I run every command myself and only I commit |

## What I would do differently next time

Pull the latest changes before starting, and read each command before running it.


A new file, NOTES.md, was added to the Step 00 folder, recording my tool versions and my seven check results.
