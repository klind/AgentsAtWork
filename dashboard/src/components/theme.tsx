import { Monitor, Moon, Sun, type LucideIcon } from 'lucide-react';
import { setThemeChoice, THEME_CHOICES, useThemeChoice, type ThemeChoice } from '@/lib/theme-mode';
import { cn } from 'cn';

const OPTIONS: Record<ThemeChoice, { icon: LucideIcon; label: string }> = {
  system: { icon: Monitor, label: 'System' },
  light: { icon: Sun, label: 'Light' },
  dark: { icon: Moon, label: 'Dark' },
};

/** The title bar's mode switch: follow the computer, light, or dark. The chosen one is marked. */
export function ThemeToggle() {
  const choice = useThemeChoice();
  return (
    <div role="group" aria-label="Color mode" className="flex items-center gap-0.5 rounded-md border p-0.5">
      {THEME_CHOICES.map((option) => {
        const { icon: Icon, label } = OPTIONS[option];
        const chosen = option === choice;
        return (
          <button
            key={option}
            type="button"
            aria-pressed={chosen}
            aria-label={label}
            title={label}
            onClick={() => setThemeChoice(option)}
            className={cn(
              'flex size-6 items-center justify-center rounded-sm text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 [&_svg]:size-3.5',
              chosen && 'bg-accent text-foreground',
            )}
          >
            <Icon />
          </button>
        );
      })}
    </div>
  );
}
