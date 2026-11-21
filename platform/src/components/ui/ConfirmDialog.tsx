'use client';

import { AlertDialog } from 'radix-ui';
import { Button } from './Button';

/**
 * Asks before something that cannot be undone (Radix `AlertDialog`: focus is
 * trapped, Escape cancels). `children` is the trigger, usually a `Button`;
 * `onConfirm` runs on the confirming button. Use it instead of `window.confirm`.
 */
export function ConfirmDialog({
  title,
  description,
  confirm,
  onConfirm,
  children,
}: {
  title: React.ReactNode;
  description?: React.ReactNode;
  /** The confirming button's label, naming the action ("Revoke"). */
  confirm: string;
  onConfirm: () => void;
  children: React.ReactNode;
}) {
  return (
    <AlertDialog.Root>
      <AlertDialog.Trigger asChild>{children}</AlertDialog.Trigger>
      <AlertDialog.Portal>
        <AlertDialog.Overlay className="fixed inset-0 z-40 bg-ink/30" />
        <AlertDialog.Content className="fixed top-1/2 left-1/2 z-50 w-[calc(100%-2rem)] max-w-sm -translate-x-1/2 -translate-y-1/2 border border-frame bg-card p-5 font-sans text-sm shadow-lg">
          <AlertDialog.Title className="font-serif text-lg font-normal text-ink">{title}</AlertDialog.Title>
          {description && <AlertDialog.Description className="mt-2 text-muted">{description}</AlertDialog.Description>}
          <div className="mt-5 flex justify-end gap-2">
            <AlertDialog.Cancel asChild>
              <Button variant="ghost" size="md">
                Cancel
              </Button>
            </AlertDialog.Cancel>
            <AlertDialog.Action asChild>
              <Button size="md" className="bg-down" onClick={onConfirm}>
                {confirm}
              </Button>
            </AlertDialog.Action>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
