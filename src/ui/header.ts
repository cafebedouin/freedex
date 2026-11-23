// The header's explorer choice and the one-line status when the page is reading from a fallback backend.
import { EXPLORERS, storeExplorer, storedExplorer } from "../explorer";
import { $, option } from "./dom";
import type { Store } from "./store";

const host = (base: string) => base.replace(/^https:\/\//, "");

/**
 * The typed explorer as a bare https origin, or undefined. `https://known.host@other.host` and
 * `https://other.host#known.host` are URLs whose host is not the one they show first, so anything but scheme, host
 * and port is refused, and what is stored is the parsed origin, not the text.
 */
export function explorerOrigin(typed: string): string | undefined {
  let u: URL;
  try {
    u = new URL(typed.trim());
  } catch {
    return undefined;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash || u.pathname !== "/") return undefined;
  return /[@#?\s]/.test(typed.trim()) ? undefined : u.origin;
}

export function mountHeader(store: Store) {
  const explorer = store.explorer;
  const status = $<HTMLSpanElement>("explorer-status");
  const fallbackLine = () =>
    explorer.base === explorer.bases[0]
      ? ""
      : `reading from ${host(explorer.base)}: ${host(explorer.bases[0])} did not answer`;
  explorer.onBaseChange = () => {
    status.textContent = fallbackLine();
  };
  // while a request is being retried, or after every backend failed, say so on every tab (the header is shared)
  store.subscribe("explorer", () => {
    const s = store.explorerStatus;
    status.textContent = s && s.state !== "ok" ? store.explorerLabel() : fallbackLine();
  });

  const sel = $<HTMLSelectElement>("explorer-pick");
  for (const b of EXPLORERS) sel.append(option(host(b), b));
  const stored = storedExplorer();
  if (stored && !EXPLORERS.includes(stored)) sel.append(option(host(stored), stored));
  // a backend set at build time (VITE_EXPLORER) is neither: list it, so the select says what the page reads from
  if (explorer.base !== stored && !EXPLORERS.includes(explorer.base))
    sel.append(option(host(explorer.base), explorer.base));
  sel.append(option("other…", "__other__"));
  sel.value = explorer.base;
  sel.onchange = () => {
    let base = sel.value;
    if (base === "__other__") {
      const typed = window.prompt("Explorer API base URL (an Ergo explorer backend with /api/v1)", "https://");
      const origin = typed ? explorerOrigin(typed) : undefined;
      if (!origin) {
        sel.value = explorer.base;
        return;
      }
      base = origin;
    }
    storeExplorer(base === EXPLORERS[0] ? undefined : base);
    location.reload();
  };
}
