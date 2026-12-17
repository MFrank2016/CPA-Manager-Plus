import { describe, expect, it, vi } from 'vitest';
import {
  PLUGIN_HOST_THEME_MESSAGE,
  PLUGIN_HOST_THEME_PROTOCOL_VERSION,
  buildPluginHostStyle,
  buildPluginThemeMessage,
  createPluginHostStyleBridge,
} from './pluginHostStyle';

const createStyleDom = () => {
  const attrs = new Map<string, string>();
  const classes = new Set<string>();
  const headChildren: Array<{ id?: string; textContent?: string; parentNode?: unknown }> = [];
  let styleEl: { id: string; textContent: string; parentNode: unknown } | null = null;

  const head = {
    get firstElementChild() {
      return headChildren[0] ?? null;
    },
    insertBefore: (el: { id?: string; textContent?: string; parentNode?: unknown }, ref: unknown) => {
      const existingIdx = headChildren.indexOf(el);
      if (existingIdx >= 0) headChildren.splice(existingIdx, 1);
      const refIdx = ref ? headChildren.indexOf(ref as typeof el) : -1;
      if (refIdx >= 0) {
        headChildren.splice(refIdx, 0, el);
      } else {
        headChildren.push(el);
      }
      el.parentNode = head;
      return el;
    },
  };

  const doc = {
    head,
    documentElement: {
      setAttribute: (name: string, value: string) => attrs.set(name, value),
      getAttribute: (name: string) => attrs.get(name) ?? null,
      classList: {
        add: (cls: string) => classes.add(cls),
        toggle: (cls: string, force?: boolean) => {
          if (force === undefined) {
            if (classes.has(cls)) classes.delete(cls);
            else classes.add(cls);
          } else if (force) {
            classes.add(cls);
          } else {
            classes.delete(cls);
          }
        },
        contains: (cls: string) => classes.has(cls),
      },
      insertBefore: vi.fn(),
    },
    createElement: (tag: string) => {
      if (tag === 'style') {
        styleEl = { id: '', textContent: '', parentNode: null };
        return styleEl;
      }
      return {};
    },
    getElementById: (id: string) => (styleEl && styleEl.id === id ? styleEl : null),
  };

  return { doc, attrs, classes, headChildren, getStyleEl: () => styleEl };
};

const createFrame = (origin = 'http://localhost:5173') => {
  const postMessage = vi.fn();
  const dom = createStyleDom();
  const iframe = {
    contentDocument: dom.doc,
    contentWindow: { postMessage, document: dom.doc },
    parentElement: null,
  } as unknown as HTMLIFrameElement;
  return { iframe, postMessage, dom, origin };
};

describe('plugin host theme synchronization', () => {
  it('injects host CSS variables and theme attributes into the same-origin plugin document and posts theme message', () => {
    const originalWindow = globalThis.window;
    vi.stubGlobal('document', { documentElement: {} });
    vi.stubGlobal('window', {
      location: { origin: 'http://localhost:5173' },
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      getComputedStyle: () => ({ length: 0, item: () => '' }),
    });

    try {
      const { iframe, postMessage, dom } = createFrame();
      const bridge = createPluginHostStyleBridge(iframe, { theme: 'light' });

      expect(bridge).not.toBeNull();
      expect(dom.attrs.get('data-cpamp-plugin-host')).toBe('light');
      expect(dom.attrs.get('data-theme')).toBe('white');
      expect(dom.classes.has('cpamp-plugin-host')).toBe(true);
      expect(dom.classes.has('theme-light')).toBe(true);
      expect(dom.classes.has('theme-dark')).toBe(false);
      expect(dom.getStyleEl()?.id).toBe('cpamp-plugin-host-style');
      expect(dom.getStyleEl()?.textContent).toContain('--primary-color:');
      expect(dom.getStyleEl()?.textContent).toContain('color-scheme: light;');

      expect(postMessage).toHaveBeenCalledTimes(1);
      const [payload, targetOrigin] = postMessage.mock.calls[0];
      expect(targetOrigin).toBe('http://localhost:5173');
      expect(payload).toMatchObject({
        type: PLUGIN_HOST_THEME_MESSAGE,
        version: PLUGIN_HOST_THEME_PROTOCOL_VERSION,
        theme: 'light',
        themeAttribute: 'white',
      });
    } finally {
      vi.stubGlobal('window', originalWindow);
      vi.unstubAllGlobals();
    }
  });

  it('updates theme styles and re-posts when host theme changes', () => {
    const { iframe, postMessage, dom } = createFrame();
    const bridge = createPluginHostStyleBridge(iframe, { theme: 'light' });

    expect(bridge?.refresh({ theme: 'dark' })).toBe(true);
    expect(dom.attrs.get('data-cpamp-plugin-host')).toBe('dark');
    expect(dom.attrs.get('data-theme')).toBe('dark');
    expect(dom.classes.has('theme-dark')).toBe(true);
    expect(dom.classes.has('theme-light')).toBe(false);
    expect(dom.getStyleEl()?.textContent).toContain('color-scheme: dark;');

    expect(postMessage).toHaveBeenCalledTimes(2);
    expect(postMessage.mock.calls[1][0]).toMatchObject({
      theme: 'dark',
      themeAttribute: 'dark',
    });
  });

  it('falls back to postMessage gracefully if contentDocument throws', () => {
    const postMessage = vi.fn();
    const frame = {
      contentWindow: { postMessage },
      parentElement: null,
    } as unknown as Record<string, unknown>;
    Object.defineProperty(frame, 'contentDocument', {
      get: () => {
        throw new DOMException('Blocked a frame', 'SecurityError');
      },
    });

    const bridge = createPluginHostStyleBridge(frame as unknown as HTMLIFrameElement, {
      theme: 'dark',
    });
    expect(bridge).not.toBeNull();
    expect(postMessage).toHaveBeenCalledTimes(1);
  });

  it('reports failure when neither document nor contentWindow is available', () => {
    const iframe = {
      contentDocument: null,
      contentWindow: null,
      parentElement: null,
    } as unknown as HTMLIFrameElement;
    expect(createPluginHostStyleBridge(iframe, { theme: 'light' })).toBeNull();
  });

  it('renders the documented plugin-side stylesheet from the same variables', () => {
    const message = buildPluginThemeMessage('dark');
    const style = buildPluginHostStyle('dark');

    expect(style).toContain('color-scheme: dark;');
    for (const [name, value] of Object.entries(message.variables)) {
      expect(style).toContain(`${name}: ${value};`);
    }
  });
});

type ReactiveSubscription = {
  target: object;
  options: MutationObserverInit;
  observer: ReactiveMutationObserver;
};

class ReactiveMutationObserver {
  private readonly callback: MutationCallback;
  private readonly subscriptions = new Set<ReactiveSubscription>();
  private readonly queue: MutationRecord[] = [];
  private scheduled = false;
  static active = new Set<ReactiveSubscription>();

  constructor(callback: MutationCallback) {
    this.callback = callback;
  }

  observe(target: object, options: MutationObserverInit = {}): void {
    const sub: ReactiveSubscription = { target, options, observer: this };
    this.subscriptions.add(sub);
    ReactiveMutationObserver.active.add(sub);
  }

  disconnect(): void {
    for (const sub of this.subscriptions) {
      ReactiveMutationObserver.active.delete(sub);
    }
    this.subscriptions.clear();
    this.queue.length = 0;
  }

  takeRecords(): MutationRecord[] {
    return this.queue.splice(0);
  }

  enqueue(record: MutationRecord): void {
    this.queue.push(record);
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      if (this.queue.length === 0) return;
      const batch = this.queue.splice(0);
      this.callback(batch, this as unknown as MutationObserver);
    });
  }

  static notifyAttribute(target: object, attributeName: string): void {
    for (const sub of ReactiveMutationObserver.active) {
      if (sub.target !== target || !sub.options.attributes) continue;
      if (
        sub.options.attributeFilter &&
        !sub.options.attributeFilter.includes(attributeName)
      ) {
        continue;
      }
      sub.observer.enqueue({
        type: 'attributes',
        target: target as Node,
        attributeName,
      } as MutationRecord);
    }
  }

  static notifyChildList(target: object): void {
    for (const sub of ReactiveMutationObserver.active) {
      if (sub.target !== target || !sub.options.childList) continue;
      sub.observer.enqueue({
        type: 'childList',
        target: target as Node,
      } as MutationRecord);
    }
  }
}

type ReactiveChild = { id?: string; textContent: string; parentNode: unknown };

const createReactiveStyleDom = () => {
  const attrs = new Map<string, string>();
  const classes = new Set<string>();
  const headChildren: ReactiveChild[] = [];
  let styleEl: (ReactiveChild & { id: string }) | null = null;
  let setAttributeCalls = 0;
  let textContentWrites = 0;
  let insertBeforeCalls = 0;

  const head = {
    get firstElementChild() {
      return headChildren[0] ?? null;
    },
    get firstChild() {
      return headChildren[0] ?? null;
    },
    appendChild: (el: ReactiveChild) => head.insertBefore(el, null),
    insertBefore: (el: ReactiveChild, ref: unknown) => {
      insertBeforeCalls += 1;
      const existingIdx = headChildren.indexOf(el);
      if (existingIdx >= 0) headChildren.splice(existingIdx, 1);
      const refIdx = ref ? headChildren.indexOf(ref as ReactiveChild) : -1;
      if (refIdx >= 0) {
        headChildren.splice(refIdx, 0, el);
      } else {
        headChildren.push(el);
      }
      el.parentNode = head;
      ReactiveMutationObserver.notifyChildList(head);
      return el;
    },
  };

  const root = {
    setAttribute: (name: string, value: string) => {
      setAttributeCalls += 1;
      attrs.set(name, value);
      ReactiveMutationObserver.notifyAttribute(root, name);
    },
    getAttribute: (name: string) => attrs.get(name) ?? null,
    classList: {
      add: (cls: string) => {
        classes.add(cls);
        ReactiveMutationObserver.notifyAttribute(root, 'class');
      },
      toggle: (cls: string, force?: boolean) => {
        if (force === undefined) {
          if (classes.has(cls)) classes.delete(cls);
          else classes.add(cls);
        } else if (force) {
          classes.add(cls);
        } else {
          classes.delete(cls);
        }
        ReactiveMutationObserver.notifyAttribute(root, 'class');
      },
      contains: (cls: string) => classes.has(cls),
    },
    insertBefore: vi.fn(),
  };

  const doc = {
    head,
    documentElement: root,
    createElement: (tag: string) => {
      if (tag === 'style') {
        let rawText = '';
        const el: ReactiveChild & { id: string } = {
          id: '',
          parentNode: null,
          get textContent() {
            return rawText;
          },
          set textContent(next: string) {
            textContentWrites += 1;
            rawText = next;
          },
        };
        styleEl = el;
        return el;
      }
      return { id: '', textContent: '', parentNode: null };
    },
    getElementById: (id: string) => (styleEl && styleEl.id === id ? styleEl : null),
  };

  return {
    doc,
    root,
    head,
    attrs,
    classes,
    headChildren,
    getStyleEl: () => styleEl,
    getStats: () => ({ setAttributeCalls, textContentWrites, insertBeforeCalls }),
  };
};

const flushTicks = async (ticks = 4) => {
  for (let i = 0; i < ticks; i += 1) {
    await vi.advanceTimersByTimeAsync(1);
  }
};

const installReactiveDomGlobals = () => {
  const originalWindow = globalThis.window;
  vi.useFakeTimers();
  ReactiveMutationObserver.active.clear();
  vi.stubGlobal('MutationObserver', ReactiveMutationObserver);
  vi.stubGlobal('document', { documentElement: {} });
  vi.stubGlobal('window', {
    location: { origin: 'http://localhost:5173' },
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    getComputedStyle: () => ({ length: 0, item: () => '' }),
  });
  return () => {
    ReactiveMutationObserver.active.clear();
    vi.useRealTimers();
    vi.stubGlobal('window', originalWindow);
    vi.unstubAllGlobals();
  };
};

describe('plugin host style MutationObserver convergence and defensive handling', () => {
  it('converges in bounded calls when plugin appends or prepends elements in <head>', async () => {
    const cleanup = installReactiveDomGlobals();
    try {
      const dom = createReactiveStyleDom();
      const postMessage = vi.fn();
      const iframe = {
        contentDocument: dom.doc,
        contentWindow: { postMessage, document: dom.doc },
      } as unknown as HTMLIFrameElement;

      const bridge = createPluginHostStyleBridge(iframe, { theme: 'light' });
      expect(bridge).not.toBeNull();
      expect(postMessage).toHaveBeenCalledTimes(1);
      const initialStats = dom.getStats();

      // 1. Plugin appends a <link>/<style> to <head>: one scheduled sync, zero host DOM writes, zero loops.
      dom.head.appendChild({ id: 'plugin-link', textContent: '', parentNode: null });
      await flushTicks(5);
      expect(postMessage).toHaveBeenCalledTimes(2);
      expect(dom.getStats()).toEqual({
        ...initialStats,
        insertBeforeCalls: initialStats.insertBeforeCalls + 1,
      });

      // 2. Plugin prepends a <style> before host style: host restores ordering once, drains takeRecords(), zero loops.
      dom.head.insertBefore(
        { id: 'plugin-style', textContent: 'body{}', parentNode: null },
        dom.head.firstElementChild
      );
      await flushTicks(5);
      expect(postMessage).toHaveBeenCalledTimes(3);
      expect(dom.head.firstElementChild?.id).toBe('cpamp-plugin-host-style');
      expect(dom.getStats().insertBeforeCalls).toBe(initialStats.insertBeforeCalls + 3);
      expect(dom.getStats().setAttributeCalls).toBe(initialStats.setAttributeCalls);
      expect(dom.getStats().textContentWrites).toBe(initialStats.textContentWrites);

      bridge?.disconnect();
    } finally {
      cleanup();
    }
  });

  it('converges cleanly across host theme toggles via bridge.refresh() without observer looping', async () => {
    const cleanup = installReactiveDomGlobals();
    try {
      const dom = createReactiveStyleDom();
      const postMessage = vi.fn();
      const iframe = {
        contentDocument: dom.doc,
        contentWindow: { postMessage, document: dom.doc },
      } as unknown as HTMLIFrameElement;

      const bridge = createPluginHostStyleBridge(iframe, { theme: 'light' });
      expect(bridge).not.toBeNull();
      await flushTicks(4);
      expect(postMessage).toHaveBeenCalledTimes(1);

      expect(bridge?.refresh({ theme: 'dark' })).toBe(true);
      await flushTicks(5);
      expect(postMessage).toHaveBeenCalledTimes(2);
      expect(dom.attrs.get('data-cpamp-plugin-host')).toBe('dark');
      expect(dom.attrs.get('data-theme')).toBe('dark');

      expect(bridge?.refresh({ theme: 'light' })).toBe(true);
      await flushTicks(5);
      expect(postMessage).toHaveBeenCalledTimes(3);
      expect(dom.attrs.get('data-cpamp-plugin-host')).toBe('light');
      expect(dom.attrs.get('data-theme')).toBe('white');

      bridge?.disconnect();
    } finally {
      cleanup();
    }
  });

  it('handles throwing postMessage, cross-origin contentDocument, and throwing DOM writes without unhandled errors', async () => {
    const cleanup = installReactiveDomGlobals();
    try {
      // 1. Both postMessage and contentDocument throw -> returns null cleanly.
      const blockedFrame = {
        contentWindow: {
          postMessage: () => {
            throw new DOMException('Blocked cross-origin postMessage', 'SecurityError');
          },
        },
      } as unknown as Record<string, unknown>;
      Object.defineProperty(blockedFrame, 'contentDocument', {
        get: () => {
          throw new DOMException('Blocked cross-origin document', 'SecurityError');
        },
      });
      expect(
        createPluginHostStyleBridge(blockedFrame as unknown as HTMLIFrameElement, {
          theme: 'light',
        })
      ).toBeNull();

      // 2. DOM write throws during sync, postMessage throws too -> never throws unhandled exceptions.
      const dom = createReactiveStyleDom();
      const throwingPost = vi.fn(() => {
        throw new Error('postMessage failed');
      });
      let allowDocument = true;
      const transitioningFrame = {
        contentWindow: { postMessage: throwingPost, document: dom.doc },
      } as unknown as Record<string, unknown>;
      Object.defineProperty(transitioningFrame, 'contentDocument', {
        get: () => {
          if (!allowDocument) {
            throw new DOMException('Navigated cross-origin', 'SecurityError');
          }
          return dom.doc;
        },
      });

      const bridge = createPluginHostStyleBridge(
        transitioningFrame as unknown as HTMLIFrameElement,
        { theme: 'light' }
      );
      expect(bridge).not.toBeNull();

      // Simulate plugin mutating DOM, then iframe navigating cross-origin before setTimeout fires.
      dom.head.appendChild({ id: 'late-link', textContent: '', parentNode: null });
      allowDocument = false;
      Object.defineProperty(transitioningFrame.contentWindow as object, 'document', {
        get: () => {
          throw new DOMException('Navigated cross-origin', 'SecurityError');
        },
      });
      await flushTicks(4);

      // Throwing setAttribute inside DOM write also fails gracefully without throwing.
      const failingDom = createReactiveStyleDom();
      failingDom.root.setAttribute = () => {
        throw new DOMException('Detached DOM write', 'InvalidStateError');
      };
      const failingIframe = {
        contentDocument: failingDom.doc,
        contentWindow: { postMessage: throwingPost, document: failingDom.doc },
      } as unknown as HTMLIFrameElement;
      expect(createPluginHostStyleBridge(failingIframe, { theme: 'dark' })).toBeNull();

      bridge?.disconnect();
    } finally {
      cleanup();
    }
  });
});
