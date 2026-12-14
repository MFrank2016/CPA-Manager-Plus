import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { ProviderModelsTab, type ProviderModelsTabProps } from './ProviderModelsTab';
import type { ProviderDrawerFormState } from './useProviderDrawerEditor';

const createBaseForm = (): ProviderDrawerFormState => ({
  name: 'demo-openai',
  apiKey: '',
  authIndex: '',
  prefix: '',
  baseUrl: 'https://api.example.com/v1',
  proxyUrl: '',
  websockets: false,
  disableCooling: 'inherit',
  rebuildMidSystemMessage: false,
  cloakSensitiveWordsInput: '',
  headers: [{ key: '', value: '' }],
  modelEntries: [
    {
      name: 'gpt-4.1',
      alias: 'prod-4.1',
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
    },
    { name: 'gpt-3.5-turbo', alias: 'legacy-chat' },
    { name: 'o1-preview', alias: '' },
  ],
  excludedText: '',
  apiKeyEntries: [{ apiKey: 'sk-test', proxyUrl: '', authIndex: '' }],
  testModel: 'gpt-4.1',
});

const createBaseProps = (overrides: Partial<ProviderModelsTabProps> = {}): ProviderModelsTabProps => ({
  mode: 'view-edit',
  activeKind: 'openai',
  form: createBaseForm(),
  setForm: vi.fn(),
  saving: false,
  actionsDisabled: false,
  configuredModelCount: 3,
  modelDiscoveryOpen: true,
  setModelDiscoveryOpen: vi.fn(),
  modelDiscoveryEndpoint: 'https://api.example.com/v1/models',
  discoveredModels: [{ name: 'gpt-4.1' }, { name: 'gpt-4o-mini' }],
  modelsLoaded: true,
  modelDiscoveryFetching: false,
  modelDiscoveryError: '',
  modelDiscoverySearch: '',
  setModelDiscoverySearch: vi.fn(),
  modelDiscoverySelected: new Set<string>(),
  discoveredModelsFiltered: [{ name: 'gpt-4.1' }, { name: 'gpt-4o-mini' }],
  configuredModelNames: new Set(['gpt-4.1', 'gpt-3.5-turbo', 'o1-preview']),
  visibleDiscoverableModelNames: ['gpt-4o-mini'],
  allVisibleSelected: false,
  toggleModelDiscoverySelection: vi.fn(),
  handleSelectVisibleModels: vi.fn(),
  handleClearModelDiscoverySelection: vi.fn(),
  fetchModelDiscovery: vi.fn(async () => {}),
  applySelectedDiscoveredModels: vi.fn(),
  canRemoveMissingModels: true,
  missingConfiguredModels: [
    { key: 'gpt-3.5-turbo', name: 'gpt-3.5-turbo', alias: 'legacy-chat' },
    { key: 'o1-preview', name: 'o1-preview', alias: '' },
  ],
  missingModelsSelected: new Set(['gpt-3.5-turbo', 'o1-preview']),
  allMissingModelsSelected: true,
  toggleMissingModelSelection: vi.fn(),
  handleSelectAllMissingModels: vi.fn(),
  handleClearMissingModelSelection: vi.fn(),
  removeSelectedMissingModels: vi.fn(),
  ...overrides,
});

// Buttons inside missing models panel: [0] select/clear all, [1] remove selected

describe('ProviderModelsTab missing models cleanup', () => {
  it('renders missing models panel and triggers selective toggle and bulk remove', () => {
    const toggleMissingModelSelection = vi.fn();
    const removeSelectedMissingModels = vi.fn();
    const props = createBaseProps({
      toggleMissingModelSelection,
      removeSelectedMissingModels,
    });

    let renderer: ReactTestRenderer | null = null;
    act(() => {
      renderer = create(<ProviderModelsTab {...props} />);
    });

    const root = renderer!.root;
    const panel = root.findByProps({ 'data-testid': 'drawer-missing-models-panel' });
    expect(panel).toBeTruthy();

    const checkboxes = panel.findAllByType('input').filter((node) => node.props.type === 'checkbox');
    expect(checkboxes).toHaveLength(2);

    act(() => {
      checkboxes[0].props.onChange({ target: { checked: false } });
    });
    expect(toggleMissingModelSelection).toHaveBeenCalledWith('gpt-3.5-turbo');
    const buttons = panel.findAllByType('button');
    expect(buttons).toHaveLength(2);
    const removeBtn = buttons[1];
    expect(removeBtn.props.disabled).toBe(false);

    act(() => {
      removeBtn.props.onClick();
    });
    expect(removeSelectedMissingModels).toHaveBeenCalledTimes(1);
    act(() => {
      renderer?.unmount();
    });
  });

  it('hides missing models panel when canRemoveMissingModels is false (upstream error or empty)', () => {
    const props = createBaseProps({
      canRemoveMissingModels: false,
      modelDiscoveryError: 'Upstream 500',
    });

    let renderer: ReactTestRenderer | null = null;
    act(() => {
      renderer = create(<ProviderModelsTab {...props} />);
    });

    const panels = renderer!.root.findAllByProps({ 'data-testid': 'drawer-missing-models-panel' });
    expect(panels).toHaveLength(0);

    act(() => {
      renderer?.unmount();
    });
  });
});
