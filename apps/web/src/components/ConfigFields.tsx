'use client';

import { useEffect, useId, useMemo, useState } from 'react';
import { Popover as PopoverPrimitive } from '@base-ui/react/popover';
import { CheckIcon, ChevronDownIcon } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';

export function SwitchField({
  label,
  checked,
  onChange,
}: {
  readonly label: string;
  readonly checked: boolean;
  readonly onChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-2">
      <Label htmlFor={id} className="cursor-pointer font-normal">
        {label}
      </Label>
      <Switch id={id} checked={checked} onCheckedChange={onChange} />
    </div>
  );
}

export function SelectField<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  readonly label: string;
  readonly value: T;
  readonly options: readonly { readonly value: T; readonly label: string }[];
  readonly onChange: (value: T) => void;
}) {
  const id = useId();
  const items = options.map(opt => ({ label: opt.label, value: opt.value }));
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Select
        items={items}
        value={value}
        onValueChange={next => {
          if (next !== null) onChange(next as T);
        }}
      >
        <SelectTrigger id={id} className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            {items.map(opt => (
              <SelectItem key={opt.value} value={opt.value}>
                {opt.label}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
    </div>
  );
}

function SuggestionInput({
  id,
  value,
  placeholder,
  suggestions,
  onChange,
}: {
  readonly id: string;
  readonly value: string;
  readonly placeholder?: string;
  readonly suggestions: readonly string[];
  readonly onChange: (value: string) => void;
}) {
  const [anchorEl, setAnchorEl] = useState<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);

  const filtered = useMemo(() => {
    const trimmed = value.trim();
    if (!trimmed || suggestions.includes(trimmed)) {
      return suggestions;
    }
    const q = trimmed.toLowerCase();
    return suggestions.filter(item => item.toLowerCase().includes(q));
  }, [suggestions, value]);

  const listOpen = open && filtered.length > 0;

  return (
    <PopoverPrimitive.Root open={listOpen} onOpenChange={setOpen}>
      <div ref={setAnchorEl} className="relative flex items-center">
        <Input
          id={id}
          value={value}
          placeholder={placeholder}
          autoComplete="off"
          role="combobox"
          aria-expanded={listOpen}
          aria-autocomplete="list"
          className="pr-8"
          onFocus={() => setOpen(true)}
          onClick={() => setOpen(true)}
          onBlur={() => {
            setOpen(false);
            setActiveIndex(-1);
          }}
          onChange={e => {
            onChange(e.target.value);
            setOpen(true);
            setActiveIndex(-1);
          }}
          onKeyDown={e => {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setOpen(true);
              setActiveIndex(prev => (filtered.length === 0 ? -1 : (prev + 1) % filtered.length));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setOpen(true);
              setActiveIndex(prev => (filtered.length === 0 ? -1 : prev <= 0 ? filtered.length - 1 : prev - 1));
            } else if (e.key === 'Enter' && listOpen && activeIndex >= 0 && activeIndex < filtered.length) {
              e.preventDefault();
              onChange(filtered[activeIndex]!);
              setOpen(false);
              setActiveIndex(-1);
            } else if (e.key === 'Escape' && listOpen) {
              e.preventDefault();
              setOpen(false);
              setActiveIndex(-1);
            }
          }}
        />
        <button
          type="button"
          tabIndex={-1}
          aria-label="展开候选列表"
          onMouseDown={e => e.preventDefault()}
          onClick={() => setOpen(prev => !prev)}
          className="absolute right-1.5 inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:text-foreground"
        >
          <ChevronDownIcon className="size-4" aria-hidden="true" />
        </button>
      </div>

      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Positioner
          anchor={anchorEl}
          side="bottom"
          align="start"
          sideOffset={4}
          className="isolate z-50"
        >
          <PopoverPrimitive.Popup
            initialFocus={false}
            finalFocus={false}
            className="z-50 max-h-60 w-(--anchor-width) min-w-44 origin-(--transform-origin) overflow-x-hidden overflow-y-auto overscroll-contain rounded-lg bg-popover p-1 text-sm text-popover-foreground shadow-md ring-1 ring-foreground/10 outline-hidden [scrollbar-gutter:stable]"
          >
            <div role="listbox" className="flex flex-col">
              {filtered.map((item, idx) => {
                const selected = item === value;
                const active = idx === activeIndex;
                return (
                  <button
                    key={item}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    onMouseDown={e => e.preventDefault()}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => {
                      onChange(item);
                      setOpen(false);
                      setActiveIndex(-1);
                    }}
                    className={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors ${
                      active || selected
                        ? 'bg-accent text-accent-foreground'
                        : 'hover:bg-accent/60 hover:text-accent-foreground'
                    }`}
                  >
                    <span className="truncate font-mono text-xs">{item}</span>
                    {selected ? <CheckIcon className="size-3.5 shrink-0" aria-hidden="true" /> : null}
                  </button>
                );
              })}
            </div>
          </PopoverPrimitive.Popup>
        </PopoverPrimitive.Positioner>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}

export function TextField({
  label,
  value,
  placeholder,
  multiline,
  rows = 3,
  suggestions,
  onChange,
}: {
  readonly label: string;
  readonly value: string;
  readonly placeholder?: string;
  readonly multiline?: boolean;
  readonly rows?: number;
  readonly suggestions?: readonly string[];
  readonly onChange: (value: string) => void;
}) {
  const id = useId();
  const hasSuggestions = !multiline && Array.isArray(suggestions) && suggestions.length > 0;
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {multiline ? (
        <Textarea
          id={id}
          rows={rows}
          value={value}
          placeholder={placeholder}
          onChange={e => onChange(e.target.value)}
        />
      ) : hasSuggestions ? (
        <SuggestionInput
          id={id}
          value={value}
          placeholder={placeholder}
          suggestions={suggestions}
          onChange={onChange}
        />
      ) : (
        <Input
          id={id}
          value={value}
          placeholder={placeholder}
          onChange={e => onChange(e.target.value)}
        />
      )}
    </div>
  );
}

export function NumberField({
  label,
  value,
  min,
  max,
  allowEmpty,
  onChange,
}: {
  readonly label: string;
  readonly value: number | undefined;
  readonly min?: number;
  readonly max?: number;
  readonly allowEmpty?: boolean;
  readonly onChange: (value: number | undefined) => void;
}) {
  const id = useId();
  const [text, setText] = useState(value !== undefined ? String(value) : '');
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) {
      setText(value !== undefined ? String(value) : '');
    }
  }, [value, focused]);

  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        type="number"
        min={min}
        max={max}
        value={text}
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          if (text.trim() === '') {
            if (allowEmpty) onChange(undefined);
            else setText(value !== undefined ? String(value) : '');
          }
        }}
        onChange={e => {
          const raw = e.target.value;
          setText(raw);
          if (raw.trim() === '') {
            if (allowEmpty) onChange(undefined);
            return;
          }
          const num = Number(raw);
          if (Number.isInteger(num)) {
            onChange(num);
          }
        }}
      />
    </div>
  );
}

export function ListField({
  label,
  values,
  numeric,
  placeholder,
  onChange,
}: {
  readonly label: string;
  readonly values: readonly (string | number)[];
  readonly numeric?: boolean;
  readonly placeholder?: string;
  readonly onChange: (values: Array<string | number>) => void;
}) {
  const id = useId();
  const joined = values.join(', ');
  const [text, setText] = useState(joined);
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) {
      setText(joined);
    }
  }, [joined, focused]);

  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        value={text}
        placeholder={placeholder}
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          setText(joined);
        }}
        onChange={e => {
          const raw = e.target.value;
          setText(raw);
          const parts = raw
            .split(/[,，\n]/)
            .map(s => s.trim())
            .filter(Boolean);
          if (numeric) {
            const nums = parts
              .map(p => Number(p))
              .filter(n => Number.isInteger(n) && n >= 1);
            onChange(nums);
          } else {
            onChange(parts);
          }
        }}
      />
    </div>
  );
}
