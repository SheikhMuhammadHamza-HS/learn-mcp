import { useEffect } from "react";
import type { App } from "@modelcontextprotocol/ext-apps";
import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";

/**
 * Connects a widget to its host with the standard ext-apps API only (no
 * Claude-only or ChatGPT-only calls), and follows the host's look: its theme
 * and CSS variables (useHostStyles) and its safe-area insets. onAppCreated
 * runs before the connection is made, which is where listeners such as
 * "toolresult" must be added, or the first result is missed.
 */
export function useWidget(name: string, onAppCreated?: (app: App) => void) {
  const state = useApp({
    appInfo: { name, version: "0.1.0" },
    capabilities: {},
    autoResize: true,
    onAppCreated,
  });
  useHostStyles(state.app, state.app?.getHostContext());
  useSafeArea(state.app);
  return state;
}

/**
 * Copies the host's safe-area insets (a notch, or the chat's composer drawn
 * over the widget) into CSS variables that styles.css pads the page with.
 * addEventListener, not the onhostcontextchanged setter, so this does not
 * replace the listener useHostStyles adds for the theme.
 */
function useSafeArea(app: App | null): void {
  useEffect(() => {
    if (!app) return;
    const apply = () => {
      const insets = app.getHostContext()?.safeAreaInsets;
      const root = document.documentElement.style;
      root.setProperty("--safe-top", `${insets?.top ?? 0}px`);
      root.setProperty("--safe-right", `${insets?.right ?? 0}px`);
      root.setProperty("--safe-bottom", `${insets?.bottom ?? 0}px`);
      root.setProperty("--safe-left", `${insets?.left ?? 0}px`);
    };
    apply();
    app.addEventListener("hostcontextchanged", apply);
    return () => app.removeEventListener("hostcontextchanged", apply);
  }, [app]);
}
