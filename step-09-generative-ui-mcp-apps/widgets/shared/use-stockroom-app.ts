// Connects a widget to its host with the standard MCP Apps runtime (@modelcontextprotocol/ext-apps),
// the same in Claude, ChatGPT and any other host that implements MCP Apps. Nothing host-specific.
//
// The widget never talks to the server itself: it has no URL and no token, and the host's CSP
// blocks the network. It receives tool input and results from the host, and every call it makes
// (app.callServerTool) is a message to the host, which calls the tool over its own signed-in
// connection. The server then checks that call as the signed-in user, like any other.
import { useState } from "react";
import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import type { ToolResultLike } from "../logic/result";

export function useStockroomApp(name: string) {
  const [toolInput, setToolInput] = useState<Record<string, unknown> | undefined>();
  const [toolResult, setToolResult] = useState<ToolResultLike | undefined>();
  const [cancelled, setCancelled] = useState(false);

  const { app, isConnected, error } = useApp({
    appInfo: { name, version: "1.0.0" },
    capabilities: {},
    // The iframe's height follows the content, so the host never shows a scrollbar around it.
    autoResize: true,
    // Handlers are set before the app connects, so the first result is never missed.
    onAppCreated: (created) => {
      created.ontoolinput = (params) => setToolInput(params.arguments);
      created.ontoolresult = (result) => setToolResult(result);
      created.ontoolcancelled = () => setCancelled(true);
    },
  });

  // The host's theme (light or dark), colours and fonts, as CSS variables. widget.css falls back
  // to its own values for any variable a host doesn't send.
  useHostStyles(app, app?.getHostContext());

  return { app, isConnected, error, toolInput, toolResult, cancelled };
}
