import { useSyncExternalStore } from 'react';

/**
 * Light or dark mode. "system" follows the computer's setting (prefers-color-scheme) and is the
 * default; "light" and "dark" are a visitor's own choice, kept in localStorage. The script in
 * index.html applies the same rules before the page is drawn; this module keeps them while the page
 * is open, for the switch in the title bar (components/theme.tsx). The rules are Annualia's
 * (klind/Annualia, apps/web/src/theme-mode.ts), so the two behave alike.
 */
export type ThemeChoice = 'system' | 'light' | 'dark';

export const THEME_CHOICES: readonly ThemeChoice[] = ['system', 'light', 'dark'];

/** The localStorage key of a visitor's choice. Absent means "system". index.html reads the same key. */
export const THEME_STORAGE_KEY = 'agentsatwork.theme';

/** The browser bar's color (the theme-color meta) in each mode: the page background of theme.css. */
export const THEME_COLORS = { light: '#e6e6e6', dark: '#000000' } as const;

const DARK_QUERY = '(prefers-color-scheme: dark)';

type ChoiceStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** The stored choice; "system" when none is stored, the value is unknown, or storage is blocked. */
export function readThemeChoice(storage: ChoiceStorage | undefined): ThemeChoice {
  try {
    const value = storage?.getItem(THEME_STORAGE_KEY);
    return value === 'light' || value === 'dark' ? value : 'system';
  } catch {
    return 'system';
  }
}

/** Keeps a choice. "system" is kept as no value, so a later change of the default reaches the visitor. */
export function saveThemeChoice(storage: ChoiceStorage | undefined, choice: ThemeChoice): void {
  try {
    if (choice === 'system') storage?.removeItem(THEME_STORAGE_KEY);
    else storage?.setItem(THEME_STORAGE_KEY, choice);
  } catch {
    // Blocked storage: the choice lasts until the page is left.
  }
}

/** Whether the page is dark for a choice, given whether the computer is set to dark. */
export function isDarkTheme(choice: ThemeChoice, systemDark: boolean): boolean {
  return choice === 'dark' || (choice === 'system' && systemDark);
}

/** Sets the `dark` class on <html> and the theme-color meta to match. */
export function applyTheme(doc: Document, dark: boolean): void {
  doc.documentElement.classList.toggle('dark', dark);
  doc.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? THEME_COLORS.dark : THEME_COLORS.light);
}

function storage(): Storage | undefined {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

/** The choice in this tab, so it holds when storage is blocked. */
let current: ThemeChoice | undefined;
const listeners = new Set<() => void>();

function currentChoice(): ThemeChoice {
  return (current ??= readThemeChoice(storage()));
}

function systemDark(): boolean {
  return window.matchMedia?.(DARK_QUERY).matches ?? false;
}

function applyCurrent(): void {
  applyTheme(document, isDarkTheme(currentChoice(), systemDark()));
}

/** Changes the mode now and keeps the choice. */
export function setThemeChoice(choice: ThemeChoice): void {
  current = choice;
  saveThemeChoice(storage(), choice);
  applyCurrent();
  for (const listener of listeners) listener();
}

/** Follows the computer's setting while "system" is chosen, and a choice made in another tab. */
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const media = window.matchMedia?.(DARK_QUERY);
  const onSystemChange = () => applyCurrent();
  const onStorage = (event: StorageEvent) => {
    if (event.key !== THEME_STORAGE_KEY && event.key !== null) return;
    current = readThemeChoice(storage());
    applyCurrent();
    for (const each of listeners) each();
  };
  media?.addEventListener('change', onSystemChange);
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    media?.removeEventListener('change', onSystemChange);
    window.removeEventListener('storage', onStorage);
  };
}

/** The visitor's choice, kept current. */
export function useThemeChoice(): ThemeChoice {
  return useSyncExternalStore(subscribe, currentChoice);
}
