import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { IconCheck, IconChevronDown, IconX } from './icons';
import styles from './MultiSelect.module.scss';

export interface MultiSelectOption {
  value: string;
  label: string;
}

export interface MultiSelectProps {
  values: readonly string[];
  options: ReadonlyArray<MultiSelectOption>;
  onChange: (values: string[]) => void;
  allLabel: string;
  clearLabel?: string;
  className?: string;
  triggerClassName?: string;
  dropdownClassName?: string;
  disabled?: boolean;
  ariaLabel?: string;
  fullWidth?: boolean;
  id?: string;
  size?: 'sm' | 'md';
}

const VIEWPORT_MARGIN = 8;
const DROPDOWN_OFFSET = 6;
const DROPDOWN_MAX_HEIGHT = 260;
const DROPDOWN_MIN_HEIGHT = 96;
const DROPDOWN_Z_INDEX = 2010;
const SELECT_OPEN_EVENT = 'cpamp-select-open';

const resolveDropdownStyle = (element: HTMLElement): CSSProperties => {
  const rect = element.getBoundingClientRect();
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const maxAvailableWidth = Math.max(0, viewportWidth - VIEWPORT_MARGIN * 2);
  const minWidth = Math.min(rect.width, maxAvailableWidth);
  const maxLeft = Math.max(VIEWPORT_MARGIN, viewportWidth - minWidth - VIEWPORT_MARGIN);
  const left = Math.min(Math.max(rect.left, VIEWPORT_MARGIN), maxLeft);
  const maxWidth = Math.max(minWidth, viewportWidth - left - VIEWPORT_MARGIN);
  const spaceBelow = viewportHeight - rect.bottom - VIEWPORT_MARGIN - DROPDOWN_OFFSET;
  const spaceAbove = rect.top - VIEWPORT_MARGIN - DROPDOWN_OFFSET;
  const direction = spaceBelow >= DROPDOWN_MAX_HEIGHT || spaceBelow >= spaceAbove ? 'down' : 'up';
  const availableHeight = direction === 'down' ? spaceBelow : spaceAbove;
  const maxHeight = Math.max(DROPDOWN_MIN_HEIGHT, Math.min(DROPDOWN_MAX_HEIGHT, availableHeight));

  return direction === 'down'
    ? {
        position: 'fixed',
        top: rect.bottom + DROPDOWN_OFFSET,
        left,
        minWidth,
        width: 'max-content',
        maxWidth,
        maxHeight,
        zIndex: DROPDOWN_Z_INDEX,
      }
    : {
        position: 'fixed',
        bottom: viewportHeight - rect.top + DROPDOWN_OFFSET,
        left,
        minWidth,
        width: 'max-content',
        maxWidth,
        maxHeight,
        zIndex: DROPDOWN_Z_INDEX,
      };
};

export function MultiSelect({
  values,
  options,
  onChange,
  allLabel,
  clearLabel,
  className,
  triggerClassName,
  dropdownClassName,
  disabled = false,
  ariaLabel,
  fullWidth = true,
  id,
  size = 'md',
}: MultiSelectProps) {
  const generatedId = useId();
  const selectId = id ?? generatedId;
  const listboxId = `${selectId}-listbox`;
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const dropdownRef = useRef<HTMLDivElement | null>(null);
  const [dropdownStyle, setDropdownStyle] = useState<CSSProperties | null>(null);
  const isOpen = open && !disabled;

  const selectedSet = useMemo(() => new Set(values), [values]);
  const selectedLabels = useMemo(() => {
    const labelByValue = new Map(options.map((option) => [option.value, option.label]));
    return values.map((value) => labelByValue.get(value) ?? value);
  }, [options, values]);

  const summaryText = selectedLabels.length === 0 ? allLabel : selectedLabels.join(', ');

  const openDropdown = useCallback(() => {
    if (disabled) return;
    if (typeof document !== 'undefined') {
      document.dispatchEvent(new CustomEvent(SELECT_OPEN_EVENT, { detail: selectId }));
    }
    setOpen(true);
  }, [disabled, selectId]);

  const updatePosition = useCallback(() => {
    if (!wrapRef.current || typeof window === 'undefined') return;
    setDropdownStyle(resolveDropdownStyle(wrapRef.current));
  }, []);

  useLayoutEffect(() => {
    if (!isOpen) return;
    updatePosition();
  }, [isOpen, updatePosition, options.length]);

  useEffect(() => {
    if (!isOpen || typeof document === 'undefined' || typeof window === 'undefined') return;

    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (wrapRef.current?.contains(target) || dropdownRef.current?.contains(target)) return;
      setOpen(false);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setOpen(false);
      }
    };

    const handleOtherSelectOpen = (event: Event) => {
      const customEvent = event as CustomEvent<string>;
      if (customEvent.detail !== selectId) {
        setOpen(false);
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener(SELECT_OPEN_EVENT, handleOtherSelectOpen);
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);

    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener(SELECT_OPEN_EVENT, handleOtherSelectOpen);
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [isOpen, selectId, updatePosition]);

  const toggleOption = (optionValue: string) => {
    if (selectedSet.has(optionValue)) {
      onChange(values.filter((item) => item !== optionValue));
    } else {
      onChange([...values, optionValue]);
    }
  };

  const handleClear = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    onChange([]);
  };

  const dropdownNode = isOpen ? (
    <div
      ref={dropdownRef}
      id={listboxId}
      role="listbox"
      aria-multiselectable="true"
      aria-label={ariaLabel}
      className={[styles.dropdown, dropdownClassName].filter(Boolean).join(' ')}
      style={dropdownStyle ?? undefined}
    >
      <button
        type="button"
        role="option"
        aria-selected={values.length === 0}
        className={[styles.option, values.length === 0 ? styles.optionActive : '']
          .filter(Boolean)
          .join(' ')}
        onClick={() => {
          onChange([]);
          setOpen(false);
        }}
      >
        <span
          className={[styles.checkbox, values.length === 0 ? styles.checkboxChecked : '']
            .filter(Boolean)
            .join(' ')}
          aria-hidden="true"
        >
          {values.length === 0 ? <IconCheck size={12} /> : null}
        </span>
        <span className={styles.optionLabel}>{allLabel}</span>
      </button>

      {options.length > 0 ? <div className={styles.divider} aria-hidden="true" /> : null}

      {options.map((option) => {
        const selected = selectedSet.has(option.value);
        return (
          <button
            key={option.value}
            type="button"
            role="option"
            aria-selected={selected}
            className={[styles.option, selected ? styles.optionActive : '']
              .filter(Boolean)
              .join(' ')}
            onClick={() => toggleOption(option.value)}
          >
            <span
              className={[styles.checkbox, selected ? styles.checkboxChecked : '']
                .filter(Boolean)
                .join(' ')}
              aria-hidden="true"
            >
              {selected ? <IconCheck size={12} /> : null}
            </span>
            <span className={styles.optionLabel}>{option.label}</span>
          </button>
        );
      })}
    </div>
  ) : null;

  return (
    <div
      ref={wrapRef}
      className={[styles.wrap, fullWidth ? styles.wrapFullWidth : '', className]
        .filter(Boolean)
        .join(' ')}
    >
      <div
        className={[
          styles.control,
          size === 'sm' ? styles.controlSm : '',
          values.length > 0 ? styles.triggerActive : '',
          isOpen ? styles.controlOpen : '',
          disabled ? styles.controlDisabled : '',
          triggerClassName,
        ]
          .filter(Boolean)
          .join(' ')}
      >
        <button
          id={selectId}
          type="button"
          disabled={disabled}
          aria-label={ariaLabel}
          aria-haspopup="listbox"
          aria-expanded={isOpen}
          aria-controls={listboxId}
          title={summaryText}
          className={[styles.trigger, size === 'sm' ? styles.triggerSm : '']
            .filter(Boolean)
            .join(' ')}
          onClick={() => (isOpen ? setOpen(false) : openDropdown())}
        >
          <span className={styles.triggerText}>{summaryText}</span>
          <span className={styles.triggerMeta}>
            {values.length > 1 ? <span className={styles.countBadge}>{values.length}</span> : null}
            <span className={styles.triggerIcon} aria-hidden="true">
              <IconChevronDown size={14} />
            </span>
          </span>
        </button>
        {values.length > 0 ? (
          <button
            type="button"
            disabled={disabled}
            className={styles.clearBtn}
            aria-label={clearLabel ?? allLabel}
            title={clearLabel ?? allLabel}
            onClick={handleClear}
          >
            <IconX size={12} />
          </button>
        ) : null}
      </div>
      {dropdownNode && typeof document !== 'undefined'
        ? createPortal(dropdownNode, document.body)
        : dropdownNode}
    </div>
  );
}
