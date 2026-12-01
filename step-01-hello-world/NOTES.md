Live MCP URL: https://learn-mcp-step-01.bootcamp-mcp-pk.workers.dev/mcp

# Step 01 notes: hello world MCP server on Cloudflare

## What it is

A remote MCP server with two tools, greet and get_time, written in TypeScript and deployed as the Worker learn-mcp-step-01 on Cloudflare Workers. It has no sign-in yet.

## How to run it locally

    npm install
    npx wrangler dev --ip 127.0.0.1 --port 8787

Then POST JSON-RPC requests to http://127.0.0.1:8787/mcp.

## How to deploy

    npx wrangler deploy

Wrangler reads CLOUDFLARE_API_TOKEN from the environment. The token is never stored in the repo.

## Results

- Tested locally with curl: tools/list, greet, get_time, and a bad timezone that returns isError.
- Tested live on Cloudflare with curl.
- Works in claude.ai: see claude.png.

## Stateless test

`npm test` runs two Vitest tests inside Cloudflare's local Workers runtime. One sends 20 concurrent greet calls with different names and checks that every reply contains only its own name and request id. A new McpServer is built for every request, so nothing is kept between requests. The test timeout is 30 seconds because the capped VPS shell is slow to start the runtime.

## What Vitest is (in my own words)

Vitest is a test runner. I write small checks in files under test/, and Vitest runs all of them with npm test and tells me which passed and which failed. It is like an inspector with a checklist. In this project the Cloudflare plugin makes Vitest run my server code inside a local copy of the Workers runtime, so a test behaves like the real server. Each it(...) block is one test, and each expect(...) is one check inside it. If any check fails, that test fails. By default a test gets 5 seconds, and I raised that to 30 in vitest.config.ts because my capped VPS shell is slow.

## ChatGPT

Added as a custom MCP server in ChatGPT with the same /mcp URL. In a chat I asked it to greet Haji and get the time, and it called both tools: see chatgpt.png.

## Tools that helped

I used Claude (free plan) and ChatGPT for help, and ran and checked every command myself.
