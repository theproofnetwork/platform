'use client';

import { useId } from 'react';
import { Button } from './Button';
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from './Dialog';

/**
 * Asks before something that cannot be undone (a native modal `<dialog>`:
 * focus is kept inside, Escape cancels, a click outside does not). `children`
 * is the trigger, usually a `Button`; `onConfirm` runs on the confirming
 * button. Use it instead of `window.confirm`.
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
  const descriptionId = useId();
  return (
    <Dialog>
      <DialogTrigger asChild>{children}</DialogTrigger>
      <DialogContent
        role="alertdialog"
        closedby="closerequest"
        sheet={false}
        closeButton={false}
        aria-describedby={description ? descriptionId : undefined}
        className="w-[calc(100%-2rem)] max-w-sm p-5"
      >
        <DialogTitle className="font-serif text-lg font-normal text-ink">{title}</DialogTitle>
        {description && (
          <p id={descriptionId} className="mt-2 text-muted">
            {description}
          </p>
        )}
        <div className="mt-5 flex justify-end gap-2">
          {/* First focusable, so opening the dialog focuses the safe choice. */}
          <DialogClose asChild>
            <Button variant="ghost" size="md">
              Cancel
            </Button>
          </DialogClose>
          <DialogClose asChild>
            <Button size="md" className="bg-down" onClick={onConfirm}>
              {confirm}
            </Button>
          </DialogClose>
        </div>
      </DialogContent>
    </Dialog>
  );
}
