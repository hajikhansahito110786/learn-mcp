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
