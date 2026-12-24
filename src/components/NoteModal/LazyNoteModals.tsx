'use client';

import dynamic from 'next/dynamic';
import { useState, type ComponentType } from 'react';
import { scheduleIdle } from '@/lib/scheduleIdle';

// A dynamic component still suspends on first render after its module has
// downloaded. Mount the resolved component directly when it is ready.
// Pin that choice for the lifetime of the dialog so warming can never
// remount an open editor and discard a draft.
function deferredModal<Props extends object>(load: () => Promise<ComponentType<Props>>) {
  let ready: ComponentType<Props> | undefined;
  const warm = async () => {
    ready = await load();
    return ready;
  };
  const Lazy = dynamic<Props>(warm, { ssr: false });

  function Modal(props: Props) {
    const [Editor] = useState(() => ready ?? Lazy);
    return <Editor {...props} />;
  }

  return { Modal, warm };
}

const create = deferredModal(() => import('@/components/NewNoteModal/NewNoteModal').then((m) => m.NewNoteModal));
const edit = deferredModal(() => import('./NoteModal').then((m) => m.NoteModal));

export const NewNoteModal = create.Modal;
export const NoteModal = edit.Modal;

export function warmNoteEditors() {
  return scheduleIdle(() => {
    void Promise.allSettled([create.warm(), edit.warm()]);
  });
}
