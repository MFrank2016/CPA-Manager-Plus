import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';
import { LoadingSpinner } from '@/components/ui/LoadingSpinner';
import { useHeaderRefresh } from '@/hooks/useHeaderRefresh';
import {
  useAuthStore,
  usePluginCatalogStore,
  useThemeStore,
  useVisualEffectsStore,
} from '@/stores';
import { isOwnedPluginDocumentPath, resolveOwnedPluginDocumentURL } from '@/utils/pluginAssets';
import {
  createPluginHostStyleBridge,
  type PluginHostShell,
  type PluginHostStyleBridge,
  type PluginHostStyleOptions,
} from './pluginHostStyle';
import { collectPluginResourceEntries } from './pluginResources';
import styles from './PluginResourcePage.module.scss';

const safeDecodeURIComponent = (value = '') => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

const parseMenuIndex = (value = '') => {
  const index = Number.parseInt(value, 10);
  return Number.isInteger(index) && index >= 0 ? index : -1;
};

const readIframePathname = (iframe: HTMLIFrameElement | null): string | null => {
  if (!iframe) return null;
  try {
    const winPathname = iframe.contentWindow?.location?.pathname;
    if (typeof winPathname === 'string') return winPathname;
    const docPathname = iframe.contentDocument?.location?.pathname;
    if (typeof docPathname === 'string') return docPathname;
    return null;
  } catch {
    return null;
  }
};

export function PluginResourcePage() {
  const connectionScope = useAuthStore((state) =>
    JSON.stringify([state.apiBase, state.managementKey])
  );
  return <PluginResourcePageContent key={connectionScope} />;
}

function PluginResourcePageContent() {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const params = useParams<{ pluginId: string; menuIndex: string }>();
  const connectionStatus = useAuthStore((state) => state.connectionStatus);
  const apiBase = useAuthStore((state) => state.apiBase);
  const supportsPlugin = useAuthStore((state) => state.supportsPlugin);
  const resolvedTheme = useThemeStore((state) => state.resolvedTheme);
  const visualEffectsMode = useVisualEffectsStore((state) => state.mode);

  const pluginsEnabled = usePluginCatalogStore((state) => state.pluginsEnabled);
  const plugins = usePluginCatalogStore((state) => state.plugins);
  const manifestsByPluginId = usePluginCatalogStore((state) => state.manifestsByPluginId);
  const loading = usePluginCatalogStore((state) => state.loading);
  const loaded = usePluginCatalogStore((state) => state.loaded);
  const catalogError = usePluginCatalogStore((state) => state.error);
  const ensureLoaded = usePluginCatalogStore((state) => state.ensureLoaded);

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const hostStyleBridgeRef = useRef<PluginHostStyleBridge | null>(null);
  const [detectedUiState, setDetectedUiState] = useState<{
    src: string;
    active: boolean;
    shell: PluginHostShell;
  } | null>(null);

  const connected = connectionStatus === 'connected';
  const pluginID = useMemo(() => safeDecodeURIComponent(params.pluginId), [params.pluginId]);
  const menuIndex = useMemo(() => parseMenuIndex(params.menuIndex), [params.menuIndex]);

  const forceRefreshCatalog = useCallback(async () => {
    if (!connected || !supportsPlugin) return;
    await ensureLoaded({ force: true });
  }, [connected, ensureLoaded, supportsPlugin]);

  useHeaderRefresh(forceRefreshCatalog, connected && supportsPlugin);

  useEffect(() => {
    if (!connected || !supportsPlugin) return;
    void ensureLoaded();
  }, [connected, ensureLoaded, supportsPlugin]);

  const entries = useMemo(() => collectPluginResourceEntries(plugins), [plugins]);
  const resource = useMemo(
    () => entries.find((entry) => entry.pluginID === pluginID && entry.menuIndex === menuIndex),
    [entries, menuIndex, pluginID]
  );

  const rawPlugin = useMemo(
    () =>
      plugins.find(
        (entry) => entry.id === pluginID && entry.effectiveEnabled && entry.fused !== true
      ),
    [pluginID, plugins]
  );
  const rawMenu = useMemo(
    () => (rawPlugin && menuIndex >= 0 ? rawPlugin.menus[menuIndex] : undefined),
    [menuIndex, rawPlugin]
  );

  const declaredPath = (resource?.menu.path ?? rawMenu?.path ?? '').trim();
  const iframeSrc = resource ? resolveOwnedPluginDocumentURL(pluginID, declaredPath, apiBase) : '';
  const unsupportedTarget = Boolean(declaredPath) && !iframeSrc;
  const emptyTarget = Boolean(rawMenu && !declaredPath);

  const manifest = manifestsByPluginId[pluginID];
  const manifestNativeKit = manifest?.ui?.nativeKit;
  const manifestShell = manifest?.ui?.shell;
  const currentDetectedUi = detectedUiState?.src === iframeSrc ? detectedUiState : null;
  const nativeUiActive = currentDetectedUi
    ? currentDetectedUi.active
    : manifestNativeKit === true;
  const effectiveShell: PluginHostShell = currentDetectedUi?.shell ?? manifestShell ?? 'full-bleed';

  const activeLocale = i18n.resolvedLanguage || i18n.language || 'en';
  const activeDir = typeof i18n.dir === 'function' ? i18n.dir(activeLocale) : 'ltr';

  const buildBridgeOptions = useCallback(
    (): PluginHostStyleOptions => ({
      theme: resolvedTheme,
      locale: activeLocale,
      dir: activeDir,
      visualEffects: visualEffectsMode,
      surface: 'page',
      shell: manifestShell,
      nativeKit: manifestNativeKit,
      plugin: { id: pluginID, menuIndex },
      isAllowedDocument: (el) =>
        isOwnedPluginDocumentPath(pluginID, readIframePathname(el) ?? ''),
      onNativeUiDetected: (active, shell) => {
        setDetectedUiState({ src: iframeSrc, active, shell });
      },
    }),
    [
      activeDir,
      activeLocale,
      iframeSrc,
      manifestNativeKit,
      manifestShell,
      menuIndex,
      pluginID,
      resolvedTheme,
      visualEffectsMode,
    ]
  );

  const refreshPluginHostStyle = useCallback(() => {
    const iframe = iframeRef.current;
    if (!iframe || !iframeSrc) return;

    const currentPathname = readIframePathname(iframe);
    if (!isOwnedPluginDocumentPath(pluginID, currentPathname ?? '')) {
      if (hostStyleBridgeRef.current) {
        hostStyleBridgeRef.current.refresh(buildBridgeOptions());
        hostStyleBridgeRef.current.disconnect();
        hostStyleBridgeRef.current = null;
      }
      return;
    }

    const options = buildBridgeOptions();
    const bridge = hostStyleBridgeRef.current;
    if (bridge?.refresh(options)) {
      return;
    }

    bridge?.disconnect();
    hostStyleBridgeRef.current = createPluginHostStyleBridge(iframe, options);
  }, [buildBridgeOptions, iframeSrc, pluginID]);

  const handleIframeLoad = useCallback(() => {
    hostStyleBridgeRef.current?.disconnect();
    hostStyleBridgeRef.current = null;

    const iframe = iframeRef.current;
    if (!iframe || !iframeSrc) return;

    const loadedPathname = readIframePathname(iframe);
    if (!isOwnedPluginDocumentPath(pluginID, loadedPathname ?? '')) {
      setDetectedUiState({ src: iframeSrc, active: false, shell: 'full-bleed' });
      return;
    }

    refreshPluginHostStyle();
  }, [iframeSrc, pluginID, refreshPluginHostStyle]);

  useEffect(() => {
    if (!iframeSrc) {
      hostStyleBridgeRef.current?.disconnect();
      hostStyleBridgeRef.current = null;
      return;
    }

    refreshPluginHostStyle();
  }, [iframeSrc, refreshPluginHostStyle]);

  useEffect(
    () => () => {
      hostStyleBridgeRef.current?.disconnect();
      hostStyleBridgeRef.current = null;
    },
    [iframeSrc]
  );

  const handleRetry = useCallback(() => {
    void forceRefreshCatalog();
  }, [forceRefreshCatalog]);

  const handleOpenPlugins = useCallback(() => {
    navigate('/plugins');
  }, [navigate]);

  const stateActions = (
    <div className={styles.stateActions}>
      {connected && supportsPlugin ? (
        <Button variant="secondary" size="sm" onClick={handleRetry}>
          {t('common.retry', { defaultValue: 'Retry' })}
        </Button>
      ) : null}
      {supportsPlugin ? (
        <Button variant="primary" size="sm" onClick={handleOpenPlugins}>
          {t('plugin_resource.manage_plugins', { defaultValue: 'Manage Plugins' })}
        </Button>
      ) : null}
    </div>
  );

  const pageClassName = [
    styles.page,
    effectiveShell === 'contained' ? styles.pageContained : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      className={pageClassName}
      data-plugin-native-ui={iframeSrc ? (nativeUiActive ? 'true' : 'false') : undefined}
      data-plugin-shell={iframeSrc ? effectiveShell : undefined}
    >
      {catalogError && resource && iframeSrc && connected && supportsPlugin ? (
        <div className={styles.errorBanner} role="alert">
          <span className={styles.errorBannerMessage}>{catalogError}</span>
          <Button variant="secondary" size="xs" onClick={handleRetry}>
            {t('common.retry', { defaultValue: 'Retry' })}
          </Button>
        </div>
      ) : null}
      {!connected ? (
        <div className={styles.stateShell}>
          <EmptyState
            title={t('plugin_resource.unavailable')}
            description={t('notification.connection_required')}
          />
        </div>
      ) : !supportsPlugin ? (
        <div className={styles.stateShell}>
          <EmptyState
            title={t('plugin_resource.unavailable')}
            description={t('plugin_resource.unsupported_backend')}
          />
        </div>
      ) : loading && !loaded ? (
        <div className={styles.stateShell}>
          <div className={styles.loadingPanel}>
            <LoadingSpinner size={20} />
            <span>{t('common.loading')}</span>
          </div>
        </div>
      ) : catalogError && (!loaded || !resource) ? (
        <div className={styles.stateShell}>
          <EmptyState
            title={t('plugin_resource.unavailable')}
            description={catalogError}
            action={stateActions}
          />
        </div>
      ) : loaded && !pluginsEnabled ? (
        <div className={styles.stateShell}>
          <EmptyState
            title={t('plugin_resource.plugins_disabled', {
              defaultValue: 'Plugins are disabled',
            })}
            description={t('plugin_resource.plugins_disabled_desc', {
              defaultValue: 'Enable plugins in Plugin Management to access plugin pages.',
            })}
            action={stateActions}
          />
        </div>
      ) : unsupportedTarget ? (
        <div className={styles.stateShell}>
          <EmptyState
            title={t('plugin_resource.unsupported_target')}
            description={t('plugin_resource.unsupported_target_desc')}
            action={stateActions}
          />
        </div>
      ) : emptyTarget ? (
        <div className={styles.stateShell}>
          <EmptyState
            title={t('plugin_resource.empty_src')}
            description={t('plugin_resource.empty_src_desc')}
            action={stateActions}
          />
        </div>
      ) : !resource || !iframeSrc ? (
        <div className={styles.stateShell}>
          <EmptyState
            title={t('plugin_resource.not_found')}
            description={t('plugin_resource.not_found_desc')}
            action={stateActions}
          />
        </div>
      ) : (
        <iframe
          key={iframeSrc}
          ref={iframeRef}
          className={[styles.frame, nativeUiActive ? styles.frameNativeTransparent : '']
            .filter(Boolean)
            .join(' ')}
          style={{ colorScheme: resolvedTheme }}
          src={iframeSrc}
          title={resource.label}
          referrerPolicy="no-referrer"
          allow="clipboard-read; clipboard-write"
          onLoad={handleIframeLoad}
        />
      )}
    </div>
  );
}
