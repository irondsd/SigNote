'use client';

import { useCallback, useState, type ReactNode } from 'react';
import { ConfirmDiscardDialog } from '@/components/ConfirmDiscardDialog/ConfirmDiscardDialog';

type UnsavedChanges = {
  /** Close now, or once the user agrees to lose their changes. */
  confirmClose: () => void;
  /** The "Discard unsaved changes?" prompt while it is needed. Render it somewhere. */
  discardDialog: ReactNode;
};

/** Stands between an editor and its close button while there is something to lose. */
export function useUnsavedChanges({
  isDirty,
  onDiscard,
  onClose,
}: {
  isDirty: boolean;
  /** Runs before `onClose` when the user chooses to throw the changes away. */
  onDiscard: () => void;
  onClose: () => void;
}): UnsavedChanges {
  const [asking, setAsking] = useState(false);

  const confirmClose = useCallback(() => {
    if (isDirty) setAsking(true);
    else onClose();
  }, [isDirty, onClose]);

  return {
    confirmClose,
    discardDialog: asking ? (
      <ConfirmDiscardDialog
        onDiscard={() => {
          onDiscard();
          setAsking(false);
          onClose();
        }}
        onCancel={() => setAsking(false)}
      />
    ) : null,
  };
}
