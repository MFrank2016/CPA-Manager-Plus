const memoryStorage = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => memoryStorage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      memoryStorage.set(key, String(value));
    },
    removeItem: (key: string) => {
      memoryStorage.delete(key);
    },
    clear: () => {
      memoryStorage.clear();
    },
  },
});

if (typeof globalThis.window === 'undefined') {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      location: { origin: 'http://localhost:5173' },
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      getComputedStyle: () => ({ length: 0, item: () => '' }),
    },
  });
}

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

import type * as ReactRouterDomModule from 'react-router-dom';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import type { PluginExtensionManifest, PluginListEntry, VisualEffectsMode } from '@/types';
import type * as PluginHostStyleModule from './pluginHostStyle';
import type { PluginHostStyleOptions } from './pluginHostStyle';
import { PluginResourcePage } from './PluginResourcePage';

const mocks = vi.hoisted(() => ({
  authState: {
    connectionStatus: 'connected' as 'connected' | 'disconnected',
    apiBase: 'http://localhost:5173/panel/api/v2/cpamp',
    managementKey: 'admin-key',
    supportsPlugin: true,
  },
  themeState: {
    resolvedTheme: 'light' as 'light' | 'dark',
  },
  visualEffectsState: {
    mode: 'full' as VisualEffectsMode,
  },
  catalogState: {
    pluginsEnabled: true,
    plugins: [] as PluginListEntry[],
    manifestsByPluginId: {} as Record<string, PluginExtensionManifest | null>,
    loading: false,
    loaded: true,
    error: '',
    ensureLoaded: vi.fn(async () => {}),
  },
  iframePathname: '' as string | Error,
  bridgeRefresh: vi.fn(() => true),
  bridgeDisconnect: vi.fn(),
  createBridge: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactRouterDomModule>();
  return {
    ...actual,
    useNavigate: () => mocks.navigate,
  };
});

vi.mock('@/stores', () => ({
  useAuthStore: (selector: (state: typeof mocks.authState) => unknown) => selector(mocks.authState),
  useThemeStore: (selector: (state: typeof mocks.themeState) => unknown) => selector(mocks.themeState),
  useVisualEffectsStore: (selector: (state: typeof mocks.visualEffectsState) => unknown) =>
    selector(mocks.visualEffectsState),
  usePluginCatalogStore: (selector: (state: typeof mocks.catalogState) => unknown) =>
    selector(mocks.catalogState),
}));

vi.mock('./pluginHostStyle', async (importOriginal) => {
  const actual = await importOriginal<typeof PluginHostStyleModule>();
  return {
    ...actual,
    createPluginHostStyleBridge: (iframe: HTMLIFrameElement, options: PluginHostStyleOptions) =>
      mocks.createBridge(iframe, options),
  };
});

const createPluginEntry = (patch: Partial<PluginListEntry> = {}): PluginListEntry => ({
  id: 'workbuddy',
  path: 'plugins/workbuddy.so',
  configured: true,
  registered: true,
  enabled: true,
  effectiveEnabled: true,
  supportsOAuth: false,
  logo: '',
  configFields: [],
  menus: [
    {
      menu: 'Workbuddy UI',
      path: '/v0/resource/plugins/workbuddy/index.html',
      description: '',
    },
  ],
  metadata: {
    name: 'Workbuddy',
    version: '1.0.0',
    author: 'router-for-me',
    githubRepository: 'router-for-me/workbuddy',
    logo: '',
    configFields: [],
  },
  ...patch,
});

async function flushPromises() {
  await Promise.resolve();
  await Promise.resolve();
}

describe('PluginResourcePage CPAMC compatibility & native host integration', () => {
  let renderer: ReactTestRenderer | null = null;
  let lastBridgeOptions: PluginHostStyleOptions | null = null;

  beforeEach(async () => {
    await i18n.changeLanguage('en');
    vi.stubGlobal('window', {
      location: { origin: 'http://localhost:5173' },
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      getComputedStyle: () => ({ length: 0, item: () => '' }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    });

    mocks.authState.connectionStatus = 'connected';
    mocks.authState.apiBase = 'http://localhost:5173/panel/api/v2/cpamp';
    mocks.authState.managementKey = 'admin-key';
    mocks.authState.supportsPlugin = true;
    mocks.themeState.resolvedTheme = 'light';
    mocks.visualEffectsState.mode = 'full';

    mocks.catalogState.pluginsEnabled = true;
    mocks.catalogState.plugins = [];
    mocks.catalogState.manifestsByPluginId = {};
    mocks.catalogState.loading = false;
    mocks.catalogState.loaded = true;
    mocks.catalogState.error = '';
    mocks.catalogState.ensureLoaded.mockReset();
    mocks.catalogState.ensureLoaded.mockResolvedValue(undefined);
    mocks.navigate.mockReset();

    mocks.iframePathname = '';
    lastBridgeOptions = null;
    mocks.bridgeRefresh.mockImplementation((nextOptions?: Partial<PluginHostStyleOptions>) => {
      if (lastBridgeOptions && nextOptions) {
        lastBridgeOptions = { ...lastBridgeOptions, ...nextOptions };
      }
      return true;
    });
    mocks.bridgeDisconnect.mockReset();
    mocks.createBridge.mockReset();
    mocks.createBridge.mockImplementation(
      (_iframe: HTMLIFrameElement, options: PluginHostStyleOptions) => {
        lastBridgeOptions = options;
        return {
          refresh: mocks.bridgeRefresh,
          disconnect: mocks.bridgeDisconnect,
          dispose: mocks.bridgeDisconnect,
        };
      }
    );
  });

  afterEach(() => {
    if (renderer) {
      act(() => {
        renderer?.unmount();
      });
      renderer = null;
    }
    vi.unstubAllGlobals();
  });

  const extractText = (node: unknown): string => {
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(extractText).join('');
    if (node && typeof node === 'object' && 'children' in node) {
      return extractText(node.children);
    }
    return '';
  };

  const renderPage = async (route: string) => {
    if (renderer) {
      act(() => {
        renderer?.unmount();
      });
      renderer = null;
    }
    await act(async () => {
      renderer = create(
        <MemoryRouter initialEntries={[route]}>
          <Routes>
            <Route path="/plugin-pages/:pluginId/:menuIndex" element={<PluginResourcePage />} />
          </Routes>
        </MemoryRouter>,
        {
          createNodeMock: (element) =>
            element.type === 'iframe'
              ? {
                  contentWindow: {
                    location: {
                      get pathname() {
                        if (mocks.iframePathname instanceof Error) {
                          throw mocks.iframePathname;
                        }
                        return mocks.iframePathname;
                      },
                    },
                  },
                }
              : null,
        }
      );
      await flushPromises();
    });
    return renderer!;
  };

  it('renders same-origin plugin iframe without sandbox, opaque by default, and sets matching colorScheme', async () => {
    mocks.catalogState.plugins = [createPluginEntry()];

    const view = await renderPage('/plugin-pages/workbuddy/0');
    const iframe = view.root.findByType('iframe');
    const wrapper = view.root.find(
      (node) => node.type === 'div' && node.props['data-plugin-native-ui'] !== undefined
    );

    expect(iframe.props.sandbox).toBeUndefined();
    expect(iframe.props.referrerPolicy).toBe('no-referrer');
    expect(iframe.props.allow).toBe('clipboard-read; clipboard-write');
    expect(iframe.props.src).toBe('http://localhost:5173/v0/resource/plugins/workbuddy/index.html');
    expect(iframe.props.title).toBe('Workbuddy UI');
    expect(iframe.props.style).toEqual({ colorScheme: 'light' });
    expect(wrapper.props['data-plugin-native-ui']).toBe('false');
    expect(wrapper.props['data-plugin-shell']).toBe('full-bleed');
    expect(String(iframe.props.className)).not.toContain('frameNativeTransparent');
    expect(mocks.catalogState.ensureLoaded).toHaveBeenCalledTimes(1);
  });

  it('rejects external and cross-plugin iframe targets and offers Retry / Manage Plugins actions', async () => {
    mocks.catalogState.plugins = [
      createPluginEntry({
        id: 'external-plugin',
        menus: [
          {
            menu: 'External',
            path: 'https://external.example/ui',
            description: '',
          },
          {
            menu: 'Cross Plugin',
            path: '/v0/resource/plugins/other-plugin/index.html',
            description: '',
          },
        ],
      }),
    ];

    const view = await renderPage('/plugin-pages/external-plugin/0');
    expect(view.root.findAllByType('iframe')).toHaveLength(0);
    expect(JSON.stringify(view.toJSON())).toContain('This plugin page cannot be displayed');

    const buttons = view.root.findAllByType('button');
    expect(buttons.length).toBeGreaterThanOrEqual(2);
    await act(async () => {
      buttons.find((btn) => extractText(btn).includes('Manage Plugins'))?.props.onClick();
    });
    expect(mocks.navigate).toHaveBeenCalledWith('/plugins');

    const crossView = await renderPage('/plugin-pages/external-plugin/1');
    expect(crossView.root.findAllByType('iframe')).toHaveLength(0);
    expect(JSON.stringify(crossView.toJSON())).toContain('This plugin page cannot be displayed');
  });

  it('enables transparent native surface and contained shell from manifest and onNativeUiDetected', async () => {
    mocks.catalogState.plugins = [createPluginEntry()];
    mocks.catalogState.manifestsByPluginId = {
      workbuddy: {
        schemaVersion: 1,
        ui: {
          nativeKit: true,
          shell: 'contained',
        },
      },
    };

    const view = await renderPage('/plugin-pages/workbuddy/0');
    const iframe = view.root.findByType('iframe');
    const wrapper = view.root.find(
      (node) => node.type === 'div' && node.props['data-plugin-native-ui'] !== undefined
    );

    expect(wrapper.props['data-plugin-native-ui']).toBe('true');
    expect(wrapper.props['data-plugin-shell']).toBe('contained');
    expect(String(wrapper.props.className)).toContain('pageContained');
    expect(String(iframe.props.className)).toContain('frameNativeTransparent');

    // Simulate iframe document declaring opt-out meta via onNativeUiDetected(false, 'full-bleed').
    expect(mocks.createBridge).not.toHaveBeenCalled();
    mocks.iframePathname = '/v0/resource/plugins/workbuddy/index.html';
    await act(async () => {
      iframe.props.onLoad();
      await flushPromises();
    });
    expect(lastBridgeOptions?.shell).toBe('contained');

    await act(async () => {
      lastBridgeOptions?.onNativeUiDetected?.(false, 'full-bleed');
      await flushPromises();
    });

    const updatedWrapper = view.root.find(
      (node) => node.type === 'div' && node.props['data-plugin-native-ui'] !== undefined
    );
    const updatedIframe = view.root.findByType('iframe');
    expect(updatedWrapper.props['data-plugin-native-ui']).toBe('false');
    expect(updatedWrapper.props['data-plugin-shell']).toBe('full-bleed');
    expect(String(updatedIframe.props.className)).not.toContain('frameNativeTransparent');
  });

  it('propagates live theme, locale, and visualEffects changes to the open plugin bridge only after loading an owned document', async () => {
    mocks.catalogState.plugins = [createPluginEntry()];
    mocks.iframePathname = 'blank';
    const view = await renderPage('/plugin-pages/workbuddy/0');

    expect(mocks.createBridge).not.toHaveBeenCalled();

    mocks.iframePathname = '/v0/resource/plugins/workbuddy/index.html';
    await act(async () => {
      view.root.findByType('iframe').props.onLoad();
      await flushPromises();
    });

    expect(mocks.createBridge).toHaveBeenCalledTimes(1);
    expect(lastBridgeOptions).toMatchObject({
      theme: 'light',
      locale: 'en',
      visualEffects: 'full',
      surface: 'page',
      shell: undefined,
      nativeKit: undefined,
      plugin: { id: 'workbuddy', menuIndex: 0 },
    });
    expect(typeof lastBridgeOptions?.isAllowedDocument).toBe('function');

    mocks.themeState.resolvedTheme = 'dark';
    mocks.visualEffectsState.mode = 'reduced';
    await act(async () => {
      await i18n.changeLanguage('zh-CN');
      view.update(
        <MemoryRouter initialEntries={['/plugin-pages/workbuddy/0']}>
          <Routes>
            <Route path="/plugin-pages/:pluginId/:menuIndex" element={<PluginResourcePage />} />
          </Routes>
        </MemoryRouter>
      );
      await flushPromises();
    });

    expect(mocks.bridgeRefresh).toHaveBeenLastCalledWith(
      expect.objectContaining({
        theme: 'dark',
        locale: 'zh-CN',
        visualEffects: 'reduced',
        shell: undefined,
        nativeKit: undefined,
      })
    );
    expect(view.root.findByType('iframe').props.style).toEqual({ colorScheme: 'dark' });
  });

  it('shows LoadingSpinner on initial uncached load and zero spinner flash when cached', async () => {
    mocks.catalogState.loaded = false;
    mocks.catalogState.loading = true;
    const loadingView = await renderPage('/plugin-pages/workbuddy/0');
    expect(loadingView.root.findAllByType('iframe')).toHaveLength(0);
    expect(JSON.stringify(loadingView.toJSON())).toContain('Loading');

    mocks.catalogState.loaded = true;
    mocks.catalogState.loading = false;
    mocks.catalogState.plugins = [createPluginEntry()];
    const cachedView = await renderPage('/plugin-pages/workbuddy/0');
    expect(cachedView.root.findAllByType('iframe')).toHaveLength(1);
    expect(JSON.stringify(cachedView.toJSON())).not.toContain('Loading...');
  });

  it('renders EmptyState when plugins are globally disabled and styled alert banner when cached refresh fails', async () => {
    mocks.catalogState.loaded = true;
    mocks.catalogState.pluginsEnabled = false;
    mocks.catalogState.plugins = [createPluginEntry()];

    const disabledView = await renderPage('/plugin-pages/workbuddy/0');
    expect(disabledView.root.findAllByType('iframe')).toHaveLength(0);
    expect(JSON.stringify(disabledView.toJSON())).toContain('Plugins are disabled');

    mocks.catalogState.pluginsEnabled = true;
    mocks.catalogState.error = 'network degraded';
    const errorBannerView = await renderPage('/plugin-pages/workbuddy/0');
    expect(errorBannerView.root.findAllByType('iframe')).toHaveLength(1);
    const alert = errorBannerView.root.findByProps({ role: 'alert' });
    expect(extractText(alert)).toContain('network degraded');
    expect(String(alert.props.className)).toContain('errorBanner');
  });

  it('disconnects bridge, refuses styling, and reverts to opaque state when iframe navigates to another plugin or cross-origin', async () => {
    mocks.catalogState.plugins = [createPluginEntry()];
    mocks.catalogState.manifestsByPluginId = {
      workbuddy: {
        schemaVersion: 1,
        ui: { nativeKit: true, shell: 'contained' },
      },
    };
    mocks.iframePathname = 'blank';

    const view = await renderPage('/plugin-pages/workbuddy/0');
    expect(mocks.createBridge).not.toHaveBeenCalled();
    mocks.iframePathname = '/v0/resource/plugins/workbuddy/index.html';
    await act(async () => {
      view.root.findByType('iframe').props.onLoad();
      await flushPromises();
    });
    expect(mocks.createBridge).toHaveBeenCalledTimes(1);
    expect(
      view.root.find((node) => node.type === 'div' && node.props['data-plugin-native-ui'] !== undefined)
        .props['data-plugin-native-ui']
    ).toBe('true');

    // Simulate in-iframe navigation to another plugin's document.
    mocks.iframePathname = '/v0/resource/plugins/other-plugin/secret.html';
    await act(async () => {
      view.root.findByType('iframe').props.onLoad();
      await flushPromises();
    });

    expect(mocks.bridgeDisconnect).toHaveBeenCalled();
    expect(mocks.createBridge).toHaveBeenCalledTimes(1);
    const wrapper = view.root.find(
      (node) => node.type === 'div' && node.props['data-plugin-native-ui'] !== undefined
    );
    const iframe = view.root.findByType('iframe');
    expect(wrapper.props['data-plugin-native-ui']).toBe('false');
    expect(wrapper.props['data-plugin-shell']).toBe('full-bleed');
    expect(String(iframe.props.className)).not.toContain('frameNativeTransparent');
  });

  it('reverts frame to opaque non-native state when manifest removes nativeKit (true -> undefined)', async () => {
    const actualHostStyle = await vi.importActual<typeof PluginHostStyleModule>('./pluginHostStyle');
    const attrs = new Map<string, string>();
    const classes = new Set<string>();
    const headChildren: Array<{ id?: string; textContent?: string; parentNode?: unknown; nextSibling?: unknown; remove?: () => void }> = [];
    const byId = new Map<string, (typeof headChildren)[number]>();
    const head = {
      get firstElementChild() {
        return headChildren[0] ?? null;
      },
      get firstChild() {
        return headChildren[0] ?? null;
      },
      removeChild: (el: (typeof headChildren)[number]) => {
        const idx = headChildren.indexOf(el);
        if (idx >= 0) headChildren.splice(idx, 1);
        el.parentNode = null;
        return el;
      },
      insertBefore: (el: (typeof headChildren)[number], ref: unknown) => {
        const existing = headChildren.indexOf(el);
        if (existing >= 0) headChildren.splice(existing, 1);
        const refIdx = ref ? headChildren.indexOf(ref as (typeof headChildren)[number]) : -1;
        if (refIdx >= 0) headChildren.splice(refIdx, 0, el);
        else headChildren.push(el);
        el.parentNode = head;
        return el;
      },
    };
    const doc = {
      head,
      documentElement: {
        setAttribute: (name: string, val: string) => attrs.set(name, val),
        getAttribute: (name: string) => attrs.get(name) ?? null,
        removeAttribute: (name: string) => attrs.delete(name),
        classList: {
          add: (cls: string) => classes.add(cls),
          toggle: (cls: string, force?: boolean) => {
            if (force) classes.add(cls);
            else classes.delete(cls);
          },
          contains: (cls: string) => classes.has(cls),
        },
      },
      createElement: () => {
        let rawId = '';
        const el: (typeof headChildren)[number] = {
          get id() {
            return rawId;
          },
          set id(nextId: string) {
            if (rawId) byId.delete(rawId);
            rawId = nextId;
            if (nextId) byId.set(nextId, el);
          },
          textContent: '',
          parentNode: null,
          get nextSibling() {
            const idx = headChildren.indexOf(el);
            return idx >= 0 ? (headChildren[idx + 1] ?? null) : null;
          },
          remove: () => head.removeChild(el),
        };
        return el;
      },
      getElementById: (id: string) => {
        const el = byId.get(id);
        return el && headChildren.includes(el) ? el : null;
      },
      querySelectorAll: () => [],
    };

    mocks.createBridge.mockImplementation((iframe, options) => {
      const ownedFrame = Object.assign(iframe, {
        contentDocument: doc,
        contentWindow: {
          location: { pathname: '/v0/resource/plugins/workbuddy/index.html' },
          postMessage: vi.fn(),
          document: doc,
        },
      });
      return actualHostStyle.createPluginHostStyleBridge(ownedFrame, options);
    });

    mocks.catalogState.plugins = [createPluginEntry()];
    mocks.catalogState.manifestsByPluginId = {
      workbuddy: {
        schemaVersion: 1,
        ui: { nativeKit: true, shell: 'contained' },
      },
    };
    mocks.iframePathname = 'blank';

    const view = await renderPage('/plugin-pages/workbuddy/0');
    mocks.iframePathname = '/v0/resource/plugins/workbuddy/index.html';
    await act(async () => {
      view.root.findByType('iframe').props.onLoad();
      await flushPromises();
    });
    expect(attrs.get('data-cpamp-ui')).toBe('native');
    expect(
      view.root.find((node) => node.type === 'div' && node.props['data-plugin-native-ui'] !== undefined)
        .props['data-plugin-native-ui']
    ).toBe('true');

    mocks.catalogState.manifestsByPluginId = {};
    await act(async () => {
      view.update(
        <MemoryRouter initialEntries={['/plugin-pages/workbuddy/0']}>
          <Routes>
            <Route path="/plugin-pages/:pluginId/:menuIndex" element={<PluginResourcePage />} />
          </Routes>
        </MemoryRouter>
      );
      await flushPromises();
    });

    expect(attrs.has('data-cpamp-ui')).toBe(false);
    expect(attrs.has('data-cpamp-shell')).toBe(false);
    const wrapper = view.root.find(
      (node) => node.type === 'div' && node.props['data-plugin-native-ui'] !== undefined
    );
    expect(wrapper.props['data-plugin-native-ui']).toBe('false');
    expect(wrapper.props['data-plugin-shell']).toBe('full-bleed');
    expect(String(view.root.findByType('iframe').props.className)).not.toContain(
      'frameNativeTransparent'
    );
  });
});
