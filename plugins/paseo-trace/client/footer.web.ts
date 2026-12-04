import { browser, node, type Element } from "./dom.web";
import { openTraceDialog, traceStyles } from "./trace-dialog.web";
import { readFooter, readRunning } from "./host-context.web";
export { readFooter } from "./host-context.web";

const KEY = Symbol.for("paseo-trace.footer.v1");
type Adapter = { owners: Set<symbol>; dispose(): void };
type Host = { [KEY]?: Adapter };

export function installTurnTrace(): () => void {
  const env = browser();
  if (!env) return () => {};
  const host = globalThis as unknown as Host;
  const owner = Symbol();
  if (!host[KEY]) {
    const buttons = new Map<Element, { button: Element; anchor: Element }>();
    const style = node("style", traceStyles);
    env.document.head.append(style);
    let frame = 0;
    let disposed = false;
    let closeDialog = () => {};
    const read = (anchor: Element) => anchor.getAttribute("data-testid") === "turn-working-indicator"
      ? readRunning(anchor) : readFooter(anchor);
    const scan = () => {
      frame = 0;
      if (disposed) return;
      for (const [row, { button, anchor }] of buttons) {
        if (!row.isConnected || !button.isConnected || !anchor.isConnected || !read(anchor)) {
          button.remove(); buttons.delete(row);
        }
      }
      // The native copy button identifies the action row; validated footer props
      // bind the new button to that response even in split panes and remote hosts.
      for (const anchor of Array.from(env.document.querySelectorAll('[data-testid="agent-chat-scroll"] [role="button"][aria-label], [data-testid="agent-chat-scroll"] [data-testid="turn-working-indicator"]'))) {
        const running = anchor.getAttribute("data-testid") === "turn-working-indicator";
        const label = anchor.getAttribute("aria-label") ?? "";
        if (!running && !/^(Copy turn|Copied|复制回合|复制本轮|复制回复|已复制)$/i.test(label)) continue;
        const row = running ? anchor.children[0] : anchor.parentElement;
        if (!row || buttons.has(row) || !read(anchor)) continue;
        const button = node("button", undefined, "pt-trigger");
        const svg = (tag: string, attributes: Record<string, string>) => {
          const element = env.document.createElementNS("http://www.w3.org/2000/svg", tag);
          for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
          return element;
        };
        const icon = svg("svg", { width: "14", height: "14", viewBox: "0 0 24 24", fill: "none",
          stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round",
          "aria-hidden": "true", focusable: "false" });
        icon.append(svg("circle", { cx: "12", cy: "12", r: "10" }), svg("path", { d: "M12 6v6l4 2" }));
        button.append(icon);
        button.type = "button";
        button.title = "View turn timeline";
        button.setAttribute("aria-label", "View turn timeline");
        button.setAttribute("data-testid", "paseo-trace-trigger");
        button.setAttribute("aria-haspopup", "dialog");
        button.addEventListener("click", event => {
          event.stopPropagation();
          const current = read(anchor);
          if (!current) return;
          closeDialog();
          closeDialog = openTraceDialog(current, button);
        });
        row.append(button);
        buttons.set(row, { button, anchor });
      }
    };
    const observer = new env.MutationObserver(() => {
      if (!disposed && !frame) frame = env.requestAnimationFrame(scan);
    });
    observer.observe(env.document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-label"] });
    host[KEY] = { owners: new Set(), dispose() {
      disposed = true; observer.disconnect(); env.cancelAnimationFrame(frame);
      closeDialog(); for (const { button } of buttons.values()) button.remove();
      buttons.clear(); style.remove();
    } };
    scan();
  }
  const adapter = host[KEY]!;
  adapter.owners.add(owner);
  return () => {
    adapter.owners.delete(owner);
    if (!adapter.owners.size && host[KEY] === adapter) { adapter.dispose(); delete host[KEY]; }
  };
}
