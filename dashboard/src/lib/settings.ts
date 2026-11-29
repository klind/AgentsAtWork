/**
 * A YAML file of settings (the runtime config, or a teampack's teampack.yaml) laid out for the
 * Settings and TeamPack pages: the plain settings together, then one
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
  /**
   * A section that is a list of entries, such as `people`, as a table instead of rows: a column per
   * setting any entry has, a row per entry, a cell an entry leaves out empty.
   */
  table?: { columns: string[]; rows: string[][] };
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

const isEntry = (item: unknown): item is Record<string, unknown> => item !== null && typeof item === 'object' && !Array.isArray(item);

/** A list whose every item is an entry of settings, not a plain value or a list. */
const isEntryList = (value: unknown): value is Record<string, unknown>[] => Array.isArray(value) && value.length > 0 && value.every(isEntry);

/** Named entries, such as a teampack's `roles`: a map whose every value is an entry of settings. */
const isEntryMap = (value: unknown): value is Record<string, Record<string, unknown>> => isEntry(value) && Object.keys(value).length > 0 && Object.values(value).every(isEntry);

/** Entries as a table; named entries get their name as the first column. */
function table(entries: Record<string, unknown>[], names?: string[]): { columns: string[]; rows: string[][] } {
  const cells = entries.map((entry) => new Map(rows(entry, '').map((row) => [row.key, row.value])));
  const columns = [...new Set(cells.flatMap((cell) => [...cell.keys()]))];
  const body = cells.map((cell) => columns.map((column) => cell.get(column) ?? ''));
  if (names === undefined) return { columns, rows: body };
  return { columns: ['name', ...columns], rows: body.map((row, index) => [names[index]!, ...row]) };
}

function section(name: string, value: unknown): SettingGroup {
  if (isEntryList(value)) return { name, rows: [], table: table(value) };
  if (isEntryMap(value)) return { name, rows: [], table: table(Object.values(value), Object.keys(value)) };
  return { name, rows: rows(value, '') };
}

export function settingGroups(settings: Record<string, unknown>): SettingGroup[] {
  const entries = Object.entries(settings);
  const plain = entries.filter(([, value]) => isPlain(value)).map(([key, value]) => ({ key, value: said(value) }));
  const sections = entries.filter(([, value]) => !isPlain(value)).map(([name, value]) => section(name, value));
  return plain.length === 0 ? sections : [{ name: null, rows: plain }, ...sections];
}
