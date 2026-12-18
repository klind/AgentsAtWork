import { describe, expect, it } from 'vitest';
import PAGE from '../../index.html?raw';
import { applyTheme, readThemeChoice, saveThemeChoice, THEME_COLORS, THEME_STORAGE_KEY, type ThemeChoice } from './theme-mode';

// index.html sets the mode before the page is drawn, from the choice the title bar's switch saves
// (theme-mode.ts). These tests run that script as the browser gets it, against a stand-in page.

const HEAD_SCRIPT = /<script>([\s\S]*?)<\/script>/.exec(PAGE)![1]!;

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => void values.delete(key),
    setItem: (key, value) => void values.set(key, String(value)),
  };
}

const blockedStorage = {
  getItem: () => {
    throw new Error('SecurityError');
  },
  setItem: () => {
    throw new Error('SecurityError');
  },
  removeItem: () => {
    throw new Error('SecurityError');
  },
} as unknown as Storage;

/** A page with a <html> element and a theme-color meta, as far as the script and applyTheme touch them. */
function fakePage(startDark = false) {
  const classes = new Set<string>(startDark ? ['dark'] : []);
  let themeColor = 'unset';
  const meta = { setAttribute: (_name: string, value: string) => (themeColor = value) };
  const document = {
    documentElement: { classList: { toggle: (name: string, on: boolean) => (on ? classes.add(name) : classes.delete(name), on) } },
    querySelector: (selector: string) => (selector === 'meta[name="theme-color"]' ? meta : null),
  };
  return {
    document,
    get dark() {
      return classes.has('dark');
    },
    get themeColor() {
      return themeColor;
    },
  };
}

function runHeadScript(storage: Storage, systemDark: boolean, startDark = false) {
  const page = fakePage(startDark);
  const window = { localStorage: storage, matchMedia: (query: string) => ({ matches: query === '(prefers-color-scheme: dark)' && systemDark }) };
  new Function('window', 'document', HEAD_SCRIPT)(window, page.document);
  return { dark: page.dark, themeColor: page.themeColor };
}

function storageWith(choice: ThemeChoice): Storage {
  const storage = memoryStorage();
  saveThemeChoice(storage, choice);
  return storage;
}

describe('the head script in index.html', () => {
  it.each([
    ['nothing chosen, computer dark', 'system', true, true],
    ['nothing chosen, computer light', 'system', false, false],
    ['Light chosen, computer dark', 'light', true, false],
    ['Dark chosen, computer light', 'dark', false, true],
  ] as const)('picks the mode with %s', (_name, choice, systemDark, dark) => {
    expect(runHeadScript(storageWith(choice), systemDark).dark).toBe(dark);
  });

  it('takes away a dark class the page started with when light applies', () => {
    expect(runHeadScript(storageWith('light'), true, true).dark).toBe(false);
  });

  it("sets the browser bar's color to the mode's page background", () => {
    expect(runHeadScript(storageWith('dark'), false).themeColor).toBe(THEME_COLORS.dark);
    expect(runHeadScript(storageWith('light'), true).themeColor).toBe(THEME_COLORS.light);
  });

  it('follows the computer when storage is blocked', () => {
    expect(runHeadScript(blockedStorage, true).dark).toBe(true);
    expect(runHeadScript(blockedStorage, false).dark).toBe(false);
  });

  it('follows the computer when the stored value is not a choice it knows', () => {
    const storage = memoryStorage();
    storage.setItem(THEME_STORAGE_KEY, 'sepia');
    expect(runHeadScript(storage, true).dark).toBe(true);
    expect(readThemeChoice(storage)).toBe('system');
  });
});

describe('the stored choice', () => {
  it.each(['light', 'dark', 'system'] as const)('reads back %s after it is saved', (choice) => {
    expect(readThemeChoice(storageWith(choice))).toBe(choice);
  });

  it('stores nothing for System, so the computer decides again after an earlier Dark', () => {
    const storage = storageWith('dark');
    saveThemeChoice(storage, 'system');
    expect(storage.length).toBe(0);
    expect(runHeadScript(storage, false).dark).toBe(false);
  });

  it('is System when storage is blocked, and saving then does not throw', () => {
    expect(readThemeChoice(blockedStorage)).toBe('system');
    expect(() => saveThemeChoice(blockedStorage, 'dark')).not.toThrow();
  });
});

describe('applyTheme', () => {
  it('sets the class and the browser bar color the way the head script does', () => {
    for (const dark of [true, false]) {
      const byModule = fakePage(!dark);
      applyTheme(byModule.document as unknown as Document, dark);
      const byScript = runHeadScript(storageWith(dark ? 'dark' : 'light'), !dark, !dark);
      expect({ dark: byModule.dark, themeColor: byModule.themeColor }).toEqual(byScript);
    }
  });
});
