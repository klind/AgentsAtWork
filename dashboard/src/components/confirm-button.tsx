import { useState } from 'react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';

interface ActionButtonProps {
  label: string;
  /** Runs the action. Resolves to null when it was taken, or to the runtime's words when refused. */
  run: () => Promise<string | null>;
  /** Called with the outcome: null when taken, the refusal otherwise. */
  done: (refusal: string | null) => void;
  variant?: 'default' | 'outline';
  size?: 'default' | 'sm';
  icon?: React.ReactNode;
  /** When set, the action asks first, with this title and text. */
  confirm?: { title: string; text: string; action: string; destructive?: boolean };
}

/**
 * A button for one action on a job. One that ends something asks first in a dialog, where the
 * warning is red; the button itself stays in the theme's colors.
 */
export function ActionButton({ label, run, done, variant = 'default', size = 'sm', icon, confirm }: ActionButtonProps) {
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    try {
      done(await run());
    } finally {
      setBusy(false);
    }
  };
  const button = (
    <Button variant={variant} size={size} disabled={busy} onClick={confirm ? undefined : () => void go()}>
      {icon}
      {label}
    </Button>
  );
  if (!confirm) return button;
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>{button}</AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{confirm.title}</AlertDialogTitle>
          <AlertDialogDescription>{confirm.text}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Keep it</AlertDialogCancel>
          <AlertDialogAction variant={confirm.destructive ? 'destructive' : 'default'} onClick={() => void go()}>
            {confirm.action}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
