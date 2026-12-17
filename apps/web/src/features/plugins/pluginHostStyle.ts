type PluginHostTheme = 'light' | 'dark';

interface PluginHostStyleOptions {
  theme: PluginHostTheme;
}

export interface PluginHostStyleBridge {
  refresh: (options?: Partial<PluginHostStyleOptions>) => boolean;
  disconnect: () => void;
}

// Official CPAMC-compatible plugin pages run same-origin without an iframe
// sandbox. Theme synchronization therefore injects host CSS custom properties
// and theme attributes directly into the same-origin iframe document while
// continuing to emit postMessage theme updates for listener-based plugins.
export const PLUGIN_HOST_THEME_MESSAGE = 'cpamp:plugin-theme';
export const PLUGIN_HOST_THEME_PROTOCOL_VERSION = 1;

const PLUGIN_HOST_STYLE_ID = 'cpamp-plugin-host-style';
const PLUGIN_HOST_ATTR = 'data-cpamp-plugin-host';
const PLUGIN_HOST_ROOT_CLASS = 'cpamp-plugin-host';
const HOST_STYLE_FALLBACKS: Record<string, string> = {
  '--app-bg': '#eff2f7',
  '--app-surface': '#ffffff',
  '--app-surface-muted': '#f6faff',
  '--app-border': 'rgba(15, 23, 42, 0.08)',
  '--app-text-primary': '#2c3e50',
  '--app-text-regular': '#5f6c7b',
  '--app-text-muted': '#8b95a6',
  '--app-radius-md': '12px',
  '--app-accent': '#3b82f6',
  '--app-accent-soft': 'rgba(59, 130, 246, 0.12)',
  '--bg-primary': 'var(--app-surface)',
  '--bg-secondary': 'var(--app-surface-muted)',
  '--bg-tertiary': 'var(--app-surface-muted)',
  '--text-primary': 'var(--app-text-primary)',
  '--text-secondary': 'var(--app-text-regular)',
  '--text-tertiary': 'var(--app-text-muted)',
  '--border-color': 'var(--app-border)',
  '--border-hover': 'rgba(59, 130, 246, 0.28)',
  '--primary-color': '#3b82f6',
  '--primary-text': '#2563eb',
  '--primary-hover': '#60a5fa',
  '--primary-active': '#2563eb',
  '--primary-solid': '#2563eb',
  '--primary-contrast': '#ffffff',
  '--focus-bg': 'color-mix(in srgb, var(--primary-color) 6%, var(--bg-primary))',
  '--focus-border': 'color-mix(in srgb, var(--primary-color) 28%, var(--border-color))',
  '--focus-inset': 'color-mix(in srgb, var(--primary-color) 22%, transparent)',
  '--danger-color': '#ef4444',
  '--warning-color': '#f59e0b',
  '--success-color': '#22c55e',
};

const CUSTOM_PROPERTY_NAME_RE = /^--[a-zA-Z0-9_-]+$/;

const collectHostVariables = (): Record<string, string> => {
  const vars: Record<string, string> = { ...HOST_STYLE_FALLBACKS };

  if (typeof window === 'undefined') return vars;

  const computed = window.getComputedStyle(document.documentElement);
  for (let index = 0; index < computed.length; index += 1) {
    const propertyName = computed.item(index);
    if (!CUSTOM_PROPERTY_NAME_RE.test(propertyName)) continue;

    const value = computed.getPropertyValue(propertyName).trim();
    if (value) {
      vars[propertyName] = value;
    }
  }

  return vars;
};

export interface PluginHostThemeMessage {
  type: typeof PLUGIN_HOST_THEME_MESSAGE;
  version: number;
  theme: PluginHostTheme;
  themeAttribute: 'dark' | 'white';
  hostAttribute: typeof PLUGIN_HOST_ATTR;
  variables: Record<string, string>;
}

export const buildPluginThemeMessage = (theme: PluginHostTheme): PluginHostThemeMessage => ({
  type: PLUGIN_HOST_THEME_MESSAGE,
  version: PLUGIN_HOST_THEME_PROTOCOL_VERSION,
  theme,
  themeAttribute: theme === 'dark' ? 'dark' : 'white',
  hostAttribute: PLUGIN_HOST_ATTR,
  variables: collectHostVariables(),
});

export const buildPluginHostStyle = (theme: PluginHostTheme) => {
  const declarations = Object.entries(collectHostVariables())
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, value]) => `  ${name}: ${value};`)
    .join('\n');

  return `:root {\n${declarations}\n  color-scheme: ${theme === 'dark' ? 'dark' : 'light'};\n}`;
};

const readFrameDocument = (iframe: HTMLIFrameElement): Document | null => {
  try {
    return iframe.contentDocument || iframe.contentWindow?.document || null;
  } catch {
    return null;
  }
};

const getOrCreateHead = (doc: Document): HTMLHeadElement | null => {
  if (doc.head) return doc.head;
  const root = doc.documentElement;
  if (!root) return null;
  const head = doc.createElement('head');
  root.insertBefore(head, root.firstChild);
  return head;
};

export const placePluginHostStyle = (doc: Document, styleEl: HTMLStyleElement): boolean => {
  const head = getOrCreateHead(doc);
  if (!head) return false;
  if (styleEl.parentNode !== head || head.firstElementChild !== styleEl) {
    head.insertBefore(styleEl, head.firstChild);
  }
  return true;
};

export const createPluginHostStyleBridge = (
  iframe: HTMLIFrameElement,
  options: PluginHostStyleOptions
): PluginHostStyleBridge | null => {
  let currentOptions = options;
  let observer: MutationObserver | null = null;
  let observedDoc: Document | null = null;
  let refreshTimer = 0;
  let syncing = false;
  let disconnected = false;

  const clearRefreshTimer = () => {
    if (!refreshTimer) return;
    window.clearTimeout(refreshTimer);
    refreshTimer = 0;
  };

  const post = () => {
    try {
      const target = iframe.contentWindow;
      if (!target) return false;
      const targetOrigin =
        typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
          ? window.location.origin
          : '*';
      target.postMessage(buildPluginThemeMessage(currentOptions.theme), targetOrigin);
      return true;
    } catch {
      return false;
    }
  };

  const disconnectObserver = () => {
    try {
      observer?.disconnect();
    } catch {
      // Ignore observer teardown errors on detached or navigated documents.
    }
    observer = null;
    observedDoc = null;
  };

  const ensureStyle = (): boolean => {
    try {
      const doc = readFrameDocument(iframe);
      if (!doc?.documentElement) {
        disconnectObserver();
        return false;
      }
      const head = getOrCreateHead(doc);
      if (!head) {
        disconnectObserver();
        return false;
      }

      syncing = true;
      try {
        const root = doc.documentElement;
        const themeAttribute = currentOptions.theme === 'dark' ? 'dark' : 'white';
        if (root.getAttribute(PLUGIN_HOST_ATTR) !== currentOptions.theme) {
          root.setAttribute(PLUGIN_HOST_ATTR, currentOptions.theme);
        }
        if (root.getAttribute('data-theme') !== themeAttribute) {
          root.setAttribute('data-theme', themeAttribute);
        }
        if (!root.classList.contains(PLUGIN_HOST_ROOT_CLASS)) {
          root.classList.add(PLUGIN_HOST_ROOT_CLASS);
        }
        const isDark = currentOptions.theme === 'dark';
        if (root.classList.contains('theme-dark') !== isDark) {
          root.classList.toggle('theme-dark', isDark);
        }
        if (root.classList.contains('theme-light') !== !isDark) {
          root.classList.toggle('theme-light', !isDark);
        }

        let styleEl = doc.getElementById(PLUGIN_HOST_STYLE_ID) as HTMLStyleElement | null;
        if (!styleEl) {
          styleEl = doc.createElement('style');
          styleEl.id = PLUGIN_HOST_STYLE_ID;
        }

        const nextText = buildPluginHostStyle(currentOptions.theme);
        if (styleEl.textContent !== nextText) {
          styleEl.textContent = nextText;
        }
        placePluginHostStyle(doc, styleEl);
        observeDocument(doc, head);
        return true;
      } finally {
        try {
          observer?.takeRecords();
        } catch {
          // Ignore takeRecords errors on detached or navigated documents.
        } finally {
          syncing = false;
        }
      }
    } catch {
      disconnectObserver();
      return false;
    }
  };

  const scheduleRefresh = () => {
    if (disconnected || syncing || refreshTimer) return;
    refreshTimer = window.setTimeout(() => {
      refreshTimer = 0;
      if (disconnected) return;
      ensureStyle();
      post();
    }, 0);
  };

  const observeDocument = (doc: Document, head: HTMLHeadElement) => {
    if (typeof MutationObserver === 'undefined') return;
    if (observedDoc === doc && observer) return;

    disconnectObserver();
    observedDoc = doc;
    observer = new MutationObserver(() => {
      if (syncing || disconnected) return;
      scheduleRefresh();
    });
    if (doc.documentElement) {
      observer.observe(doc.documentElement, {
        attributes: true,
        attributeFilter: ['class', 'data-theme', PLUGIN_HOST_ATTR],
      });
    }
    observer.observe(head, { childList: true });
  };

  const syncNow = () => {
    const styled = ensureStyle();
    const posted = post();
    return styled || posted;
  };

  const disconnect = () => {
    disconnected = true;
    clearRefreshTimer();
    disconnectObserver();
  };

  if (!syncNow()) {
    return null;
  }

  return {
    refresh: (nextOptions) => {
      if (disconnected) return false;
      currentOptions = { ...currentOptions, ...nextOptions };
      return syncNow();
    },
    disconnect,
  };
};
