import { describe, expect, it, vi } from 'vitest';
import TestRenderer, { act } from 'react-test-renderer';
import { MultiSelect } from './MultiSelect';

const OPTIONS = [
  { value: 'pro', label: 'Pro' },
  { value: 'plus', label: 'Plus' },
  { value: 'free', label: 'Free' },
];

const createKeyEvent = (key: string) => ({
  key,
  preventDefault: vi.fn(),
  stopPropagation: vi.fn(),
});

describe('MultiSelect', () => {
  it('renders allLabel when empty and toggles multiple options', () => {
    const onChange = vi.fn();
    let renderer!: TestRenderer.ReactTestRenderer;

    act(() => {
      renderer = TestRenderer.create(
        <MultiSelect
          id="plan-ms"
          values={[]}
          options={OPTIONS}
          onChange={onChange}
          allLabel="All plans"
          clearLabel="Reset to all plans"
          ariaLabel="Plan filter"
        />
      );
    });

    const trigger = renderer.root.findByProps({
      'aria-label': 'Plan filter',
      'aria-haspopup': 'listbox',
    });
    expect(trigger.props.title).toBe('All plans');
    expect(trigger.props['aria-activedescendant']).toBeUndefined();

    act(() => {
      trigger.props.onClick();
    });

    const options = renderer.root.findAllByProps({ role: 'option' });
    expect(options).toHaveLength(4);
    expect(options[0].props['aria-selected']).toBe(true);

    act(() => {
      options[1].props.onClick();
    });
    expect(onChange).toHaveBeenLastCalledWith(['pro']);
  });

  it('supports keyboard navigation, Space/Enter toggle without closing, and Escape/All/clear focus restoration', () => {
    const onChange = vi.fn();
    const focusSpy = vi.fn();
    let renderer!: TestRenderer.ReactTestRenderer;

    act(() => {
      renderer = TestRenderer.create(
        <MultiSelect
          id="plan-kb"
          values={['pro', 'plus']}
          options={OPTIONS}
          onChange={onChange}
          allLabel="All plans"
          clearLabel="Reset to all plans"
          ariaLabel="Plan filter"
        />,
        {
          createNodeMock: (element) => {
            const props = element.props as { id?: string } | undefined;
            if (element.type === 'button' && props?.id === 'plan-kb') {
              return { focus: focusSpy };
            }
            return {};
          },
        }
      );
    });

    const getTrigger = () =>
      renderer.root.findByProps({ 'aria-label': 'Plan filter', 'aria-haspopup': 'listbox' });

    // Inline clear restores focus to trigger
    const clearBtn = renderer.root.findByProps({ 'aria-label': 'Reset to all plans' });
    act(() => {
      clearBtn.props.onClick({ stopPropagation: vi.fn() });
    });
    expect(onChange).toHaveBeenLastCalledWith([]);
    expect(focusSpy).toHaveBeenCalledTimes(1);

    // ArrowDown opens dropdown; first selected option ('pro') is index 1
    act(() => {
      getTrigger().props.onKeyDown(createKeyEvent('ArrowDown'));
    });
    expect(getTrigger().props['aria-expanded']).toBe(true);
    expect(getTrigger().props['aria-activedescendant']).toBe('plan-kb-option-1');

    // Space toggles 'pro' off while keeping dropdown open
    act(() => {
      getTrigger().props.onKeyDown(createKeyEvent(' '));
    });
    expect(onChange).toHaveBeenLastCalledWith(['plus']);
    expect(getTrigger().props['aria-expanded']).toBe(true);

    // End jumps to last option ('free', index 3), Enter toggles it on while keeping dropdown open
    act(() => {
      getTrigger().props.onKeyDown(createKeyEvent('End'));
    });
    expect(getTrigger().props['aria-activedescendant']).toBe('plan-kb-option-3');
    act(() => {
      getTrigger().props.onKeyDown(createKeyEvent('Enter'));
    });
    expect(onChange).toHaveBeenLastCalledWith(['pro', 'plus', 'free']);
    expect(getTrigger().props['aria-expanded']).toBe(true);

    // Home jumps to "All plans" (index 0), Enter clears and closes with focus restoration
    act(() => {
      getTrigger().props.onKeyDown(createKeyEvent('Home'));
    });
    expect(getTrigger().props['aria-activedescendant']).toBe('plan-kb-option-0');
    act(() => {
      getTrigger().props.onKeyDown(createKeyEvent('Enter'));
    });
    expect(onChange).toHaveBeenLastCalledWith([]);
    expect(getTrigger().props['aria-expanded']).toBe(false);
    expect(focusSpy).toHaveBeenCalledTimes(2);

    // ArrowUp opens at last option, Escape closes and restores focus
    act(() => {
      getTrigger().props.onKeyDown(createKeyEvent('ArrowUp'));
    });
    expect(getTrigger().props['aria-expanded']).toBe(true);
    expect(getTrigger().props['aria-activedescendant']).toBe('plan-kb-option-3');
    act(() => {
      getTrigger().props.onKeyDown(createKeyEvent('Escape'));
    });
    expect(getTrigger().props['aria-expanded']).toBe(false);
    expect(focusSpy).toHaveBeenCalledTimes(3);
  });
});
