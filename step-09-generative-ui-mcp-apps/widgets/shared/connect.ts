import type { App } from "@modelcontextprotocol/ext-apps";
import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";

/**
 * Connects a widget to its host with the standard ext-apps API only (no
 * Claude-only or ChatGPT-only calls), and applies the host's theme and CSS
 * variables. onAppCreated runs before the connection is made, which is where
 * handlers such as ontoolresult must be set, or the first result is missed.
 */
export function useWidget(name: string, onAppCreated?: (app: App) => void) {
  const state = useApp({
    appInfo: { name, version: "0.1.0" },
    capabilities: {},
    autoResize: true,
    onAppCreated,
  });
  useHostStyles(state.app);
  return state;
}
