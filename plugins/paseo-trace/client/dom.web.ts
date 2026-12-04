// Structural DOM types are local to the desktop adapter; no DOM library in native code.
export interface Element {
  parentElement: Element | null;
  children: ArrayLike<Element>;
  isConnected: boolean;
  textContent: string | null;
  className: string;
  title: string;
  value: string;
  type: string;
  style: { cssText: string; setProperty(name: string, value: string): void };
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  querySelector(selector: string): Element | null;
  querySelectorAll(selector: string): ArrayLike<Element>;
  closest(selector: string): Element | null;
  append(...nodes: Element[]): void;
  replaceChildren(...nodes: Element[]): void;
  remove(): void;
  focus(): void;
  showModal(): void;
  close(): void;
  getBoundingClientRect(): { left: number; width: number; height: number };
  setPointerCapture(id: number): void;
  hasPointerCapture(id: number): boolean;
  releasePointerCapture(id: number): void;
  addEventListener(name: string, listener: (event: Event) => void, options?: { passive?: boolean }): void;
  removeEventListener(name: string, listener: (event: Event) => void): void;
}
export interface Event {
  target: Element;
  key?: string;
  clientX: number;
  pointerId: number;
  button: number;
  deltaX: number;
  deltaY: number;
  deltaMode: number;
  preventDefault(): void;
  stopPropagation(): void;
}
export interface Browser {
  document: Element & { body: Element; head: Element; createElement(tag: string): Element; createElementNS(namespace: string, tag: string): Element };
  getComputedStyle(element: Element): { color: string; backgroundColor: string };
  requestAnimationFrame(callback: () => void): number;
  cancelAnimationFrame(id: number): void;
  MutationObserver: new (callback: () => void) => {
    observe(element: Element, options: Record<string, unknown>): void;
    disconnect(): void;
  };
}
export function browser(): Browser | null {
  const root = globalThis as unknown as Partial<Browser>;
  return root.document && root.MutationObserver ? root as Browser : null;
}
export function node(tag: string, text?: string, className?: string): Element {
  const element = browser()!.document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}
