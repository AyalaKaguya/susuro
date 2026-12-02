import type { MemoryEntityType } from '@susuro/contracts';

export const ENTITY_TYPES: readonly MemoryEntityType[] = [
  'Person',
  'Project',
  'Concept',
  'Event',
  'Place',
  'Other',
];

export const TYPE_META: Record<MemoryEntityType, { readonly color: string; readonly label: string }> = {
  Person: { color: '#2563eb', label: '人物' },
  Project: { color: '#059669', label: '项目' },
  Concept: { color: '#7c3aed', label: '概念' },
  Event: { color: '#d97706', label: '事件' },
  Place: { color: '#dc2626', label: '地点' },
  Other: { color: '#64748b', label: '其他' },
};
