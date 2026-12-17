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

import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import type { PluginListResponse } from '@/types';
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
  list: vi.fn(),
}));

vi.mock('@/stores', () => ({
  useAuthStore: (selector: (state: typeof mocks.authState) => unknown) => selector(mocks.authState),
  useThemeStore: (selector: (state: typeof mocks.themeState) => unknown) => selector(mocks.themeState),
}));

vi.mock('@/services/api', () => ({
  pluginsApi: {
    list: mocks.list,
  },
}));

async function flushPromises() {
  await Promise.resolve();
  await Promise.resolve();
}

describe('PluginResourcePage CPAMC compatibility', () => {
  let renderer: ReactTestRenderer | null = null;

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
    mocks.list.mockReset();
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

  const renderPage = async (route: string) => {
    await act(async () => {
      renderer = create(
        <MemoryRouter initialEntries={[route]}>
          <Routes>
            <Route path="/plugins/:pluginId/:menuIndex" element={<PluginResourcePage />} />
          </Routes>
        </MemoryRouter>
      );
      await flushPromises();
    });
    return renderer!;
  };

  it('renders same-origin plugin iframe without sandbox and with CPAMC clipboard + referrer attributes', async () => {
    const response: PluginListResponse = {
      pluginsEnabled: true,
      pluginsDir: './plugins',
      plugins: [
        {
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
        },
      ],
    };
    mocks.list.mockResolvedValueOnce(response);

    const view = await renderPage('/plugins/workbuddy/0');
    const iframe = view.root.findByType('iframe');

    expect(iframe.props.sandbox).toBeUndefined();
    expect(iframe.props.referrerPolicy).toBe('no-referrer');
    expect(iframe.props.allow).toBe('clipboard-read; clipboard-write');
    expect(iframe.props.src).toBe('http://localhost:5173/v0/resource/plugins/workbuddy/index.html');
    expect(iframe.props.title).toBe('Workbuddy UI');
  });

  it('rejects external or non-plugin-namespace iframe targets', async () => {
    const response: PluginListResponse = {
      pluginsEnabled: true,
      pluginsDir: './plugins',
      plugins: [
        {
          id: 'evil-plugin',
          path: 'plugins/evil.so',
          configured: true,
          registered: true,
          enabled: true,
          effectiveEnabled: true,
          supportsOAuth: false,
          logo: '',
          configFields: [],
          menus: [
            {
              menu: 'External',
              path: 'https://attacker.example/ui',
              description: '',
            },
          ],
          metadata: {
            name: 'Evil',
            version: '1.0.0',
            author: 'third-party',
            githubRepository: 'attacker/evil',
            logo: '',
            configFields: [],
          },
        },
      ],
    };
    mocks.list.mockResolvedValueOnce(response);

    const view = await renderPage('/plugins/evil-plugin/0');
    expect(view.root.findAllByType('iframe')).toHaveLength(0);
    const serialized = JSON.stringify(view.toJSON());
    expect(serialized).toContain('This plugin page cannot be displayed');
  });
});
