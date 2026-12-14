import { describe, expect, it, vi } from 'vitest';
import TestRenderer, { act } from 'react-test-renderer';
import { MultiSelect } from './MultiSelect';

const OPTIONS = [
  { value: 'pro', label: 'Pro' },
  { value: 'plus', label: 'Plus' },
  { value: 'free', label: 'Free' },
];

describe('MultiSelect', () => {
  it('renders allLabel when empty and toggles multiple options', () => {
    const onChange = vi.fn();
    let renderer!: TestRenderer.ReactTestRenderer;

    act(() => {
      renderer = TestRenderer.create(
        <MultiSelect
          values={[]}
          options={OPTIONS}
          onChange={onChange}
          allLabel="All plans"
          clearLabel="Reset to all plans"
          ariaLabel="Plan filter"
        />
      );
    });

    const trigger = renderer.root.findByProps({ 'aria-label': 'Plan filter', 'aria-haspopup': 'listbox' });
    expect(trigger.props.title).toBe('All plans');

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

  it('supports unchecking a single selection and one-click clear to all plans', () => {
    const onChange = vi.fn();
    let renderer!: TestRenderer.ReactTestRenderer;

    act(() => {
      renderer = TestRenderer.create(
        <MultiSelect
          values={['pro', 'plus']}
          options={OPTIONS}
          onChange={onChange}
          allLabel="All plans"
          clearLabel="Reset to all plans"
          ariaLabel="Plan filter"
        />
      );
    });

    const trigger = renderer.root.findByProps({ 'aria-label': 'Plan filter', 'aria-haspopup': 'listbox' });
    expect(trigger.props.title).toBe('Pro, Plus');

    const clearBtn = renderer.root.findByProps({ 'aria-label': 'Reset to all plans' });
    act(() => {
      clearBtn.props.onClick({ stopPropagation: vi.fn() });
    });
    expect(onChange).toHaveBeenLastCalledWith([]);

    act(() => {
      trigger.props.onClick();
    });

    const options = renderer.root.findAllByProps({ role: 'option' });
    act(() => {
      options[1].props.onClick();
    });
    expect(onChange).toHaveBeenLastCalledWith(['plus']);

    act(() => {
      options[0].props.onClick();
    });
    expect(onChange).toHaveBeenLastCalledWith([]);
  });
});
