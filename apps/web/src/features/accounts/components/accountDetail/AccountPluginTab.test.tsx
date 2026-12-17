if (typeof globalThis.window === 'undefined') {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      location: { origin: 'http://localhost:5173' },
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      addEventListener: () => {},
      removeEventListener: () => {},
      getComputedStyle: () => ({ length: 0, item: () => '' }),
    },
  });
}

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as PluginHostStyleModule from '@/features/plugins/pluginHostStyle';
import type { PluginHostStyleOptions } from '@/features/plugins/pluginHostStyle';
import type { AccountRow } from '@/features/accounts/model/accountRows';
import type { AccountDetailPluginTab } from '@/stores/usePluginCatalogStore';
import type { PluginListEntry } from '@/types';
import type { VisualEffectsMode } from '@/types';
import { AccountPluginTab } from './AccountPluginTab';

const mocks = vi.hoisted(() => ({
  themeState: {
    resolvedTheme: 'light' as 'light' | 'dark',
  },
  visualEffectsState: {
    mode: 'full' as VisualEffectsMode,
  },
  bridgeRefresh: vi.fn<(options?: Partial<PluginHostStyleOptions>) => boolean>(() => true),
  bridgeDisconnect: vi.fn(),
  createBridge: vi.fn(),
}));

vi.mock('@/stores', () => ({
  useThemeStore: (selector: (state: typeof mocks.themeState) => unknown) =>
    selector(mocks.themeState),
  useVisualEffectsStore: (selector: (state: typeof mocks.visualEffectsState) => unknown) =>
    selector(mocks.visualEffectsState),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key,
    i18n: {
      language: 'en',
      resolvedLanguage: 'en',
      dir: () => 'ltr',
    },
  }),
}));

vi.mock('@/features/plugins/pluginHostStyle', async (importOriginal) => {
  const actual = await importOriginal<typeof PluginHostStyleModule>();
  return {
    ...actual,
    createPluginHostStyleBridge: mocks.createBridge,
  };
});

const makePluginTab = (
  overrides: Partial<AccountDetailPluginTab> = {}
): AccountDetailPluginTab => ({
  fullTabId: 'plugin:wb-plugin:quota-tab',
  pluginId: 'wb-plugin',
  tabId: 'quota-tab',
  label: 'Workbuddy Quota',
  entryUrl: 'http://localhost:5173/v0/resource/plugins/wb-plugin/tabs/quota.html',
  order: 10,
  plugin: { id: 'wb-plugin' } as PluginListEntry,
  manifest: {
    schemaVersion: 1,
    ui: {
      nativeKit: true,
      shell: 'full-bleed',
    },
  },
  ...overrides,
});

const makeRow = (overrides: Partial<AccountRow> = {}): AccountRow =>
  ({
    key: 'wb-1.json',
    selectionKey: 'wb-1.json\u0000auth-wb-1',
    fileName: 'wb-1.json',
    accountLabel: 'wb@example.com',
    provider: 'wb',
    planType: 'pro',
    disabled: false,
    runtimeOnly: false,
    statusMessage: 'Active',
    authIndex: 'auth-wb-1',
    projectId: '',
    priority: 0,
    createdAtMs: null,
    updatedAtMs: null,
    authenticationAtMs: 0,
    rawCredentialStatusSuperseded: false,
    quotaProvider: 'wb',
    quotaPluginId: 'wb-plugin',
    quota: {
      status: 'ok',
      remainingPercent: 80,
      usedPercent: 20,
      resetLabel: '-',
      resetAtMs: null,
      resetAccuracy: 'unknown',
      planType: 'pro',
      source: 'plugin',
    },
    usage: {
      success: 0,
      failure: 0,
      successRate: 0,
      recentRequests: [],
    },
    inspection: null,
    raw: {
      name: 'wb-1.json',
      type: 'wb',
      provider: 'wb',
      authIndex: 'auth-wb-1',
      status: 'active',
    },
    subscriptionUntilMs: null,
    ...overrides,
  }) as AccountRow;

describe('AccountPluginTab', () => {
  let renderer: ReactTestRenderer | null = null;
  let lastBridgeOptions: PluginHostStyleOptions | null = null;
  let messageListeners: Array<(event: MessageEvent) => void> = [];
  let iframeWin: { location: { pathname: string } };
  let iframeDoc: {
    location: { pathname: string };
    documentElement: { scrollHeight: number };
    body: { scrollHeight: number };
  };
  let observerInstances: Array<{
    observe: (target: Element) => void;
    disconnect: () => void;
    trigger: () => void;
  }> = [];

  beforeEach(() => {
    lastBridgeOptions = null;
    messageListeners = [];
    observerInstances = [];
    mocks.themeState.resolvedTheme = 'light';
    mocks.visualEffectsState.mode = 'full';

    iframeWin = {
      location: { pathname: '/v0/resource/plugins/wb-plugin/tabs/quota.html' },
    };
    iframeDoc = {
      location: { pathname: '/v0/resource/plugins/wb-plugin/tabs/quota.html' },
      documentElement: { scrollHeight: 480 },
      body: { scrollHeight: 480 },
    };

    vi.stubGlobal('window', {
      location: { origin: 'http://localhost:5173' },
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      requestAnimationFrame: (cb: () => void) => {
        cb();
        return 1;
      },
      cancelAnimationFrame: vi.fn(),
      addEventListener: vi.fn((type: string, listener: (event: MessageEvent) => void) => {
        if (type === 'message') messageListeners.push(listener);
      }),
      removeEventListener: vi.fn((type: string, listener: (event: MessageEvent) => void) => {
        if (type === 'message') {
          messageListeners = messageListeners.filter((item) => item !== listener);
        }
      }),
      getComputedStyle: () => ({ length: 0, item: () => '' }),
    });

    vi.stubGlobal(
      'ResizeObserver',
      class MockResizeObserver {
        callback: () => void;
        observe = vi.fn();
        disconnect = vi.fn();
        constructor(callback: () => void) {
          this.callback = callback;
          observerInstances.push({
            observe: this.observe,
            disconnect: this.disconnect,
            trigger: () => this.callback(),
          });
        }
      }
    );

    mocks.bridgeRefresh.mockReset();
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
    vi.useRealTimers();
    if (renderer) {
      act(() => {
        renderer?.unmount();
      });
      renderer = null;
    }
    vi.unstubAllGlobals();
  });

  const emitMessage = (event: Partial<MessageEvent>) => {
    act(() => {
      for (const listener of [...messageListeners]) {
        listener({
          origin: 'http://localhost:5173',
          source: iframeWin,
          ...event,
        } as MessageEvent);
      }
    });
  };

  const renderTab = (
    overrides: Partial<{
      tab: AccountDetailPluginTab;
      row: AccountRow;
      onRefreshAccount: (selectionKey: string) => Promise<void> | void;
      onOpenNativeTab: (tab: 'overview' | 'quota' | 'models' | 'config' | 'diagnostics') => void;
      onStartReauth: (row: AccountRow) => void;
      onNotify: (tone: 'info' | 'success' | 'warning' | 'error', message: string) => void;
    }> = {}
  ) => {
    const props = {
      tab: makePluginTab(),
      row: makeRow(),
      apiBase: 'http://localhost:5173/panel/api/v2/cpamp',
      onRefreshAccount: vi.fn(),
      onOpenNativeTab: vi.fn(),
      onStartReauth: vi.fn(),
      onNotify: vi.fn(),
      ...overrides,
    };

    act(() => {
      renderer = create(<AccountPluginTab {...props} />, {
        createNodeMock: (element) =>
          element.type === 'iframe'
            ? {
                contentWindow: iframeWin,
                contentDocument: iframeDoc,
              }
            : null,
      });
    });

    return { renderer: renderer!, props };
  };

  it('passes non-secret account context, fresh channelToken, and transparent surface when nativeKit is enabled', () => {
    const { renderer: view } = renderTab({
      row: makeRow({
        raw: {
          name: 'wb-1.json',
          type: 'wb',
          provider: 'wb',
          authIndex: 'auth-wb-1',
          status: 'active',
          access_token: 'super-secret-token',
          refresh_token: 'super-secret-refresh',
        },
      }),
    });

    const iframe = view.root.findByType('iframe');
    expect(iframe.props.src).toBe(
      'http://localhost:5173/v0/resource/plugins/wb-plugin/tabs/quota.html'
    );
    expect(iframe.props.referrerPolicy).toBe('no-referrer');
    expect(iframe.props.allow).toBe('clipboard-read; clipboard-write');
    expect(String(iframe.props.className)).toContain('frameNativeTransparent');
    expect(mocks.createBridge).not.toHaveBeenCalled();
    expect(lastBridgeOptions).toBeNull();

    act(() => {
      iframe.props.onLoad();
    });

    expect(mocks.createBridge).toHaveBeenCalledTimes(1);
    expect(typeof lastBridgeOptions?.isAllowedDocument).toBe('function');
    expect(
      lastBridgeOptions?.isAllowedDocument?.({
        contentWindow: iframeWin,
        contentDocument: iframeDoc,
      } as unknown as HTMLIFrameElement)
    ).toBe(true);
    expect(
      lastBridgeOptions?.isAllowedDocument?.({
        contentWindow: { location: { pathname: '/v0/resource/plugins/other/index.html' } },
        contentDocument: { location: { pathname: '/v0/resource/plugins/other/index.html' } },
      } as unknown as HTMLIFrameElement)
    ).toBe(false);
    expect(lastBridgeOptions).toMatchObject({
      surface: 'drawer-tab',
      shell: 'full-bleed',
      nativeKit: true,
      plugin: { id: 'wb-plugin', tabId: 'quota-tab' },
      account: {
        selectionKey: 'wb-1.json\u0000auth-wb-1',
        fileName: 'wb-1.json',
        authIndex: 'auth-wb-1',
        provider: 'wb',
        accountLabel: 'wb@example.com',
        status: 'active',
        disabled: false,
        runtimeOnly: false,
        quotaProvider: 'wb',
        quotaPluginId: 'wb-plugin',
      },
    });
    expect(typeof lastBridgeOptions?.channelToken).toBe('string');
    expect(lastBridgeOptions?.channelToken?.length).toBeGreaterThanOrEqual(16);
    expect(JSON.stringify(lastBridgeOptions?.account)).not.toContain('super-secret');
  });

  it('clamps ResizeObserver and cpamp:plugin-resize heights to [120, 4000] and disconnects old observers', () => {
    vi.useFakeTimers();
    const { renderer: view } = renderTab();
    const iframe = view.root.findByType('iframe');

    act(() => {
      iframe.props.onLoad();
    });

    expect(view.root.findByType('iframe').props.style).toMatchObject({ height: '480px' });
    expect(observerInstances).toHaveLength(1);

    iframeDoc.body.scrollHeight = 9999;
    iframeDoc.documentElement.scrollHeight = 9999;
    act(() => {
      observerInstances[0].trigger();
      vi.advanceTimersByTime(110);
    });
    expect(view.root.findByType('iframe').props.style).toMatchObject({ height: '4000px' });

    const token = lastBridgeOptions?.channelToken ?? '';
    emitMessage({
      data: {
        type: 'cpamp:plugin-resize',
        channelToken: token,
        height: 40,
      },
    });
    act(() => {
      vi.advanceTimersByTime(110);
    });
    expect(view.root.findByType('iframe').props.style).toMatchObject({ height: '120px' });

    // Unreadable (null) iframe pathname fails closed for cpamp:plugin-resize
    Object.defineProperty(iframeWin, 'location', {
      configurable: true,
      get() {
        throw new Error('SecurityError');
      },
    });
    Object.defineProperty(iframeDoc, 'location', {
      configurable: true,
      get() {
        throw new Error('SecurityError');
      },
    });
    emitMessage({
      data: {
        type: 'cpamp:plugin-resize',
        channelToken: token,
        height: 900,
      },
    });
    act(() => {
      vi.advanceTimersByTime(110);
    });
    expect(view.root.findByType('iframe').props.style).toMatchObject({ height: '120px' });

    Object.defineProperty(iframeWin, 'location', {
      configurable: true,
      value: { pathname: '/v0/resource/plugins/wb-plugin/tabs/quota.html' },
    });
    Object.defineProperty(iframeDoc, 'location', {
      configurable: true,
      value: { pathname: '/v0/resource/plugins/wb-plugin/tabs/quota.html' },
    });
    // Wrong channelToken or origin is ignored
    emitMessage({
      origin: 'https://evil.example',
      data: { type: 'cpamp:plugin-resize', channelToken: token, height: 900 },
    });
    emitMessage({
      data: { type: 'cpamp:plugin-resize', channelToken: 'wrong-token', height: 900 },
    });
    act(() => {
      vi.advanceTimersByTime(110);
    });
    expect(view.root.findByType('iframe').props.style).toMatchObject({ height: '120px' });

    // Reloading disconnects the previous observer before creating a new one
    act(() => {
      view.root.findByType('iframe').props.onLoad();
    });
    expect(observerInstances[0].disconnect).toHaveBeenCalledTimes(1);
    expect(observerInstances).toHaveLength(2);
  });

  it('enforces all 4 security gates, allowlist, text sanitization, and cooldowns on cpamp:plugin-action', () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);

    const { renderer: view, props } = renderTab();
    act(() => {
      view.root.findByType('iframe').props.onLoad();
    });
    const token = lastBridgeOptions?.channelToken ?? '';

    // Gate 1: origin mismatch
    emitMessage({
      origin: 'http://other.example',
      data: { type: 'cpamp:plugin-action', action: 'refresh-account', channelToken: token },
    });
    // Gate 2: source mismatch
    emitMessage({
      source: {} as Window,
      data: { type: 'cpamp:plugin-action', action: 'refresh-account', channelToken: token },
    });
    // Gate 3: channelToken or selectionKey mismatch
    emitMessage({
      data: { type: 'cpamp:plugin-action', action: 'refresh-account', channelToken: 'bad' },
    });
    emitMessage({
      data: {
        type: 'cpamp:plugin-action',
        action: 'refresh-account',
        channelToken: token,
        selectionKey: 'other-account.json\u0000auth-2',
      },
    });
    expect(props.onRefreshAccount).not.toHaveBeenCalled();

    // Gate 4: navigated outside plugin resource path
    iframeWin.location.pathname = '/v0/resource/plugins/other-plugin/tabs/quota.html';
    emitMessage({
      data: { type: 'cpamp:plugin-action', action: 'refresh-account', channelToken: token },
    });
    expect(props.onRefreshAccount).not.toHaveBeenCalled();

    // Gate 4: fail closed if reading iframe location throws
    Object.defineProperty(iframeWin, 'location', {
      configurable: true,
      get() {
        throw new Error('SecurityError');
      },
    });
    emitMessage({
      data: { type: 'cpamp:plugin-action', action: 'open-tab', tab: 'quota', channelToken: token },
    });
    expect(props.onOpenNativeTab).not.toHaveBeenCalled();

    // Restore owned pathname
    Object.defineProperty(iframeWin, 'location', {
      configurable: true,
      value: { pathname: '/v0/resource/plugins/wb-plugin/tabs/quota.html' },
    });

    // Reject disallowed action and disallowed tab
    emitMessage({
      data: { type: 'cpamp:plugin-action', action: 'delete-account', channelToken: token },
    });
    emitMessage({
      data: {
        type: 'cpamp:plugin-action',
        action: 'open-tab',
        tab: 'plugin:other:tab',
        channelToken: token,
      },
    });
    expect(props.onOpenNativeTab).not.toHaveBeenCalled();

    // Gate 3 strictly requires matching string selectionKey (omitted and null rejected)
    emitMessage({
      data: { type: 'cpamp:plugin-action', action: 'refresh-account', channelToken: token },
    });
    emitMessage({
      data: {
        type: 'cpamp:plugin-action',
        action: 'refresh-account',
        channelToken: token,
        selectionKey: null,
      },
    });
    expect(props.onRefreshAccount).not.toHaveBeenCalled();

    // Allowed refresh-account + 1500ms cooldown
    emitMessage({
      data: {
        type: 'cpamp:plugin-action',
        action: 'refresh-account',
        channelToken: token,
        selectionKey: props.row.selectionKey,
      },
    });
    emitMessage({
      data: {
        type: 'cpamp:plugin-action',
        action: 'refresh-account',
        channelToken: token,
        selectionKey: props.row.selectionKey,
      },
    });
    expect(props.onRefreshAccount).toHaveBeenCalledTimes(1);
    expect(props.onRefreshAccount).toHaveBeenCalledWith('wb-1.json\u0000auth-wb-1');

    vi.setSystemTime(11_600);
    emitMessage({
      data: {
        type: 'cpamp:plugin-action',
        action: 'refresh-account',
        channelToken: token,
        selectionKey: props.row.selectionKey,
      },
    });
    expect(props.onRefreshAccount).toHaveBeenCalledTimes(2);

    // Allowed notify: validates tone, strips HTML tags/entities, caps length, enforces 2000ms cooldown
    emitMessage({
      data: {
        type: 'cpamp:plugin-action',
        action: 'notify',
        tone: 'bad-tone',
        message: 'Hello',
        channelToken: token,
        selectionKey: props.row.selectionKey,
      },
    });
    expect(props.onNotify).not.toHaveBeenCalled();

    emitMessage({
      data: {
        type: 'cpamp:plugin-action',
        action: 'notify',
        tone: 'success',
        message: '\u0000\u202eSynced &amp; ready\nnow',
        channelToken: token,
        selectionKey: props.row.selectionKey,
      },
    });
    emitMessage({
      data: {
        type: 'cpamp:plugin-action',
        action: 'notify',
        tone: 'info',
        message: 'Duplicate within cooldown',
        channelToken: token,
        selectionKey: props.row.selectionKey,
      },
    });
    expect(props.onNotify).toHaveBeenCalledTimes(1);
    expect(props.onNotify).toHaveBeenCalledWith('success', 'Synced & readynow');

    // Allowed open-tab + 500ms cooldown
    emitMessage({
      data: {
        type: 'cpamp:plugin-action',
        action: 'open-tab',
        tab: 'quota',
        channelToken: token,
        selectionKey: props.row.selectionKey,
      },
    });
    emitMessage({
      data: {
        type: 'cpamp:plugin-action',
        action: 'open-tab',
        tab: 'overview',
        channelToken: token,
        selectionKey: props.row.selectionKey,
      },
    });
    expect(props.onOpenNativeTab).toHaveBeenCalledTimes(1);
    expect(props.onOpenNativeTab).toHaveBeenCalledWith('quota');

    vi.setSystemTime(12_150);
    emitMessage({
      data: {
        type: 'cpamp:plugin-action',
        action: 'open-tab',
        tab: 'overview',
        channelToken: token,
        selectionKey: props.row.selectionKey,
      },
    });
    expect(props.onOpenNativeTab).toHaveBeenCalledTimes(2);
    expect(props.onOpenNativeTab).toHaveBeenLastCalledWith('overview');

    // Allowed start-reauth + 2000ms cooldown
    emitMessage({
      data: {
        type: 'cpamp:plugin-action',
        action: 'start-reauth',
        channelToken: token,
        selectionKey: props.row.selectionKey,
      },
    });
    emitMessage({
      data: {
        type: 'cpamp:plugin-action',
        action: 'start-reauth',
        channelToken: token,
        selectionKey: props.row.selectionKey,
      },
    });
    expect(props.onStartReauth).toHaveBeenCalledTimes(1);
    expect(props.onStartReauth).toHaveBeenCalledWith(props.row);
  });

  it('shows EmptyState on error and generates a fresh channelToken on Retry', () => {
    const { renderer: view } = renderTab();
    act(() => {
      view.root.findByType('iframe').props.onLoad();
    });
    const firstToken = lastBridgeOptions?.channelToken;

    act(() => {
      view.root.findByType('iframe').props.onError();
    });

    const retryBtn = view.root.findByType('button');
    expect(view.root.findByProps({ 'data-account-plugin-tab-state': 'error' })).toBeTruthy();

    act(() => {
      retryBtn.props.onClick();
    });
    const reloadedIframe = view.root.findByType('iframe');
    act(() => {
      reloadedIframe.props.onLoad();
    });

    const secondToken = lastBridgeOptions?.channelToken;
    expect(typeof secondToken).toBe('string');
    expect(secondToken).not.toBe(firstToken);
  });

  it('rejects unsafe external entryUrl with an EmptyState without rendering an iframe', () => {
    const { renderer: view } = renderTab({
      tab: makePluginTab({ entryUrl: 'https://evil.example/tab.html' }),
    });
    expect(view.root.findAllByType('iframe')).toHaveLength(0);
    expect(view.root.findByProps({ 'data-account-plugin-tab-state': 'error' })).toBeTruthy();
  });

  it('does not send channelToken or account context to about:blank before verified load and blocks unowned navigation', () => {
    iframeWin.location.pathname = 'about:blank';
    iframeDoc.location.pathname = 'about:blank';
    const { renderer: view, props } = renderTab();
    expect(mocks.createBridge).not.toHaveBeenCalled();
    expect(lastBridgeOptions).toBeNull();

    // Even if onLoad fires while pathname is still about:blank, bridge must not be created
    act(() => {
      view.root.findByType('iframe').props.onLoad();
    });
    expect(mocks.createBridge).not.toHaveBeenCalled();
    expect(lastBridgeOptions).toBeNull();
    expect(view.root.findByProps({ 'data-account-plugin-tab-state': 'error' })).toBeTruthy();

    // Recover via Retry once owned document loads, then navigate same-origin to another plugin
    iframeWin.location.pathname = '/v0/resource/plugins/wb-plugin/tabs/quota.html';
    iframeDoc.location.pathname = '/v0/resource/plugins/wb-plugin/tabs/quota.html';
    act(() => {
      view.root.findByType('button').props.onClick();
    });
    act(() => {
      view.root.findByType('iframe').props.onLoad();
    });
    expect(mocks.createBridge).toHaveBeenCalledTimes(1);
    const initialToken = lastBridgeOptions?.channelToken ?? '';
    expect(initialToken).not.toBe('');
    expect(observerInstances).toHaveLength(1);

    // Same-origin navigation to another plugin disconnects bridge/observer and rejects messages
    iframeWin.location.pathname = '/v0/resource/plugins/other/index.html';
    iframeDoc.location.pathname = '/v0/resource/plugins/other/index.html';
    act(() => {
      view.root.findByType('iframe').props.onLoad();
    });
    expect(mocks.bridgeDisconnect).toHaveBeenCalled();
    expect(observerInstances[0].disconnect).toHaveBeenCalled();
    expect(mocks.createBridge).toHaveBeenCalledTimes(1);
    expect(view.root.findByProps({ 'data-account-plugin-tab-state': 'error' })).toBeTruthy();

    emitMessage({
      data: {
        type: 'cpamp:plugin-action',
        action: 'refresh-account',
        channelToken: initialToken,
        selectionKey: props.row.selectionKey,
      },
    });
    expect(props.onRefreshAccount).not.toHaveBeenCalled();
  });

  it('rotates channelToken on reload so the prior document token cannot be replayed and passes explicit nativeKit/shell on manifest removal', () => {
    const { renderer: view, props } = renderTab();
    act(() => {
      view.root.findByType('iframe').props.onLoad();
    });
    const firstToken = lastBridgeOptions?.channelToken ?? '';
    expect(firstToken.length).toBeGreaterThanOrEqual(16);

    // Manifest drops nativeKit/shell -> refresh receives explicit undefined to revoke native UI
    act(() => {
      view.update(
        <AccountPluginTab
          {...props}
          tab={makePluginTab({
            manifest: { schemaVersion: 1 },
          })}
        />
      );
    });
    expect(mocks.bridgeRefresh).toHaveBeenCalledWith(
      expect.objectContaining({
        nativeKit: undefined,
        shell: undefined,
      })
    );

    // Reloading the owned document generates a fresh channelToken and invalidates the old one
    act(() => {
      view.root.findByType('iframe').props.onLoad();
    });
    const secondToken = lastBridgeOptions?.channelToken ?? '';
    expect(secondToken).not.toBe('');
    expect(secondToken).not.toBe(firstToken);

    emitMessage({
      data: {
        type: 'cpamp:plugin-action',
        action: 'refresh-account',
        channelToken: firstToken,
        selectionKey: props.row.selectionKey,
      },
    });
    expect(props.onRefreshAccount).not.toHaveBeenCalled();

    emitMessage({
      data: {
        type: 'cpamp:plugin-action',
        action: 'refresh-account',
        channelToken: secondToken,
        selectionKey: props.row.selectionKey,
      },
    });
    expect(props.onRefreshAccount).toHaveBeenCalledTimes(1);
  });

  it('uses solid opaque var(--app-surface-strong) as default frame background and transparent only when nativeKit is active', async () => {
    const stylesheetUrl = new URL('./AccountPluginTab.module.scss', import.meta.url);
    // apps/web/tsconfig.json targets browser globals without @types/node, so static `import 'node:fs'` fails tsc.
    const nodeFsSpecifier = 'node:fs';
    const { readFileSync } = (await import(nodeFsSpecifier)) as {
      readFileSync: (path: URL, encoding: 'utf8') => string;
    };
    const scssSource = readFileSync(stylesheetUrl, 'utf8');
    expect(scssSource).toMatch(/\.frame\s*\{[^}]*background:\s*var\(--app-surface-strong\)/);
    expect(scssSource).toMatch(/\.frameNativeTransparent\s*\{[^}]*background:\s*transparent/);
    const { renderer: plainView } = renderTab({
      tab: makePluginTab({
        manifest: { schemaVersion: 1 },
      }),
    });
    const plainIframe = plainView.root.findByType('iframe');
    expect(String(plainIframe.props.className)).not.toContain('frameNativeTransparent');
  });
});
