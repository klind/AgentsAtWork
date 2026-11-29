/**
 * The runtime config file laid out for the Settings page: the plain settings together, then one
 * group per section, each setting a row named by its path within the section.
 */
export interface SettingRow {
  key: string;
  value: string;
}

export interface SettingGroup {
  /** The section's key, or null for the plain settings at the top of the file. */
  name: string | null;
  rows: SettingRow[];
}

const isPlain = (value: unknown): boolean => value === null || typeof value !== 'object' || (Array.isArray(value) && value.every((item) => item === null || typeof item !== 'object'));

/** A value as one line: a list of plain values joined with commas, an empty one said so. */
function said(value: unknown): string {
  if (Array.isArray(value)) return value.length === 0 ? '(none)' : value.map(said).join(', ');
  if (value === null || value === undefined) return '(empty)';
  return String(value);
}

/** Every plain value under `value`, its key the path to it, a list's items numbered from 1. */
function rows(value: unknown, path: string): SettingRow[] {
  if (isPlain(value)) return [{ key: path, value: said(value) }];
  const entries = Array.isArray(value) ? value.map((item, index) => [String(index + 1), item] as const) : Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return [{ key: path, value: '(none)' }];
  return entries.flatMap(([key, item]) => rows(item, path === '' ? key : `${path}.${key}`));
}

export function settingGroups(settings: Record<string, unknown>): SettingGroup[] {
  const entries = Object.entries(settings);
  const plain = entries.filter(([, value]) => isPlain(value)).map(([key, value]) => ({ key, value: said(value) }));
  const sections = entries.filter(([, value]) => !isPlain(value)).map(([name, value]) => ({ name, rows: rows(value, '') }));
  return plain.length === 0 ? sections : [{ name: null, rows: plain }, ...sections];
}
