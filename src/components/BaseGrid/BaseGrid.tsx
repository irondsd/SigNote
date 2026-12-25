'use client';

import { type ReactNode, useCallback, useMemo, useRef, useState } from 'react';
import {
  DndContext,
  closestCenter,
  PointerSensor,
  TouchSensor,
  useSensor,
  useSensors,
  type DragStartEvent,
  type DragEndEvent,
  DragOverlay,
} from '@dnd-kit/core';

import { SortableContext } from '@dnd-kit/sortable';
import { createVariableGridSortingStrategy, measureNaturalGridItemHeights } from '@/utils/variableGridSortingStrategy';
import { useLoadMoreSentinel } from '@/hooks/useLoadMoreSentinel';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { useReorder } from '@/hooks/useReorder';
import { calculatePosition } from '@/utils/calculatePosition';
import { ignoreReleaseClick } from '@/utils/ignoreReleaseClick';
import { isTempId } from '@/lib/tempId';
import type { Tier } from '@/lib/tiers';
import s from './BaseGrid.module.scss';

const clearDragging = () => delete document.body.dataset.dragging;

type BaseItem = {
  _id: string;
  position: number;
  pinned: boolean;
};

/** What a tier's grid takes from the page that shows it. */
export type TierGridProps<T> = {
  notes: T[];
  onLoadMore?: () => void;
  hasMore?: boolean;
  isLoadingMore?: boolean;
  showArchivedBadge?: boolean;
  isDragDisabled?: boolean;
  /** Shown in place of the cards when there are none. */
  empty?: ReactNode;
};

type BaseGridProps<T extends BaseItem> = TierGridProps<T> & {
  tier: Tier;
  renderCard: (
    note: T,
    onClick: (rect: DOMRect) => void,
    showArchivedBadge: boolean,
    isDragDisabled: boolean,
  ) => ReactNode;
  renderOverlayCard: (note: T, showArchivedBadge: boolean) => ReactNode;
  onNoteClick: (note: T, rect: DOMRect) => void;
  /** The open note. It stays open when the last card goes, which is what archiving or burning it does. */
  children?: ReactNode;
};

export function BaseGrid<T extends BaseItem>({
  notes,
  tier,
  renderCard,
  renderOverlayCard,
  onLoadMore,
  hasMore = false,
  isLoadingMore = false,
  showArchivedBadge = false,
  isDragDisabled = false,
  onNoteClick,
  empty,
  children,
}: BaseGridProps<T>) {
  const [activeNote, setActiveNote] = useState<T | null>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const [naturalHeights, setNaturalHeights] = useState<number[] | null>(null);
  const isOnline = useOnlineStatus();
  const sentinelRef = useLoadMoreSentinel({ onLoadMore, hasMore: hasMore && isOnline, isLoadingMore });
  const reorder = useReorder<T>(tier);

  const pointerSensor = useSensor(PointerSensor, { activationConstraint: { distance: 8 } });
  const touchSensor = useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 5 } });
  const sensors = useSensors(pointerSensor, touchSensor);
  const sortingStrategy = useMemo(() => createVariableGridSortingStrategy(naturalHeights), [naturalHeights]);

  const noteIds = useMemo(() => notes.map((note) => note._id), [notes]);
  const dragEnabled = !isDragDisabled && notes.length > 1;

  const handleDragStart = useCallback(
    (event: DragStartEvent) => {
      document.body.dataset.dragging = 'true';
      setNaturalHeights(measureNaturalGridItemHeights(gridRef.current));
      const note = notes.find((n) => n._id === event.active.id);
      setActiveNote(note ?? null);
    },
    [notes],
  );

  const handleDragCancel = useCallback(() => {
    clearDragging();
    ignoreReleaseClick();
    setActiveNote(null);
    setNaturalHeights(null);
  }, []);

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      clearDragging();
      setActiveNote(null);
      setNaturalHeights(null);
      const { active, over } = event;
      if (!over || active.id === over.id) return;
      if (isTempId(String(active.id)) || isTempId(String(over.id))) return;

      const oldIndex = notes.findIndex((n) => n._id === active.id);
      const newIndex = notes.findIndex((n) => n._id === over.id);
      if (oldIndex === -1 || newIndex === -1) return;

      // Pinned notes are forced to the top of the list (sort: pinned desc, position desc),
      // so the array is only monotonic by position *within* a pinned group. Compute the
      // drop neighbors from same-group items only — otherwise a pinned note's position can
      // leak in as a neighbor and produce a midpoint that lands the note in the wrong place.
      const dragged = notes[oldIndex];
      const withoutDragged = notes.filter((_, i) => i !== oldIndex);
      const sameGroup = (item: T) => item.pinned === dragged.pinned;

      const above = withoutDragged.slice(0, newIndex).filter(sameGroup).at(-1)?.position ?? null;
      const below = withoutDragged.slice(newIndex).find(sameGroup)?.position ?? null;
      const newPosition = calculatePosition(above, below);

      reorder({ note: dragged, position: newPosition, newIndex });
    },
    [notes, reorder],
  );

  const cards = (
    <>
      <DndContext
        sensors={dragEnabled ? sensors : undefined}
        collisionDetection={closestCenter}
        onDragStart={handleDragStart}
        onDragEnd={handleDragEnd}
        onDragCancel={handleDragCancel}
      >
        <SortableContext items={noteIds} strategy={sortingStrategy}>
          <div ref={gridRef} className={s.grid} data-testid="card-grid">
            {notes.map((note) =>
              renderCard(
                note,
                (rect) => !isTempId(note._id) && onNoteClick(note, rect),
                showArchivedBadge,
                !dragEnabled,
              ),
            )}
          </div>
        </SortableContext>

        {/*
          The overlay root is already sized to the dragged card's measured rect by dnd-kit, and
          the cards are `height: 100%`, so rendering one straight into it makes the preview keep
          the stretched row height a grid card gets. Do not wrap it in a box sized from
          `active.rect.current.initial`: that ref is populated in an effect *after* `onDragStart`
          runs, so it reads null on the first drag and the previous card's size on every one
          after — which is exactly how a short card ends up shrinking to its natural height.
        */}
        <DragOverlay dropAnimation={null}>
          {activeNote ? renderOverlayCard(activeNote, showArchivedBadge) : null}
        </DragOverlay>
      </DndContext>

      {hasMore && <div ref={sentinelRef} style={{ height: '1px', visibility: 'hidden', marginTop: '20px' }} />}

      {hasMore && !isOnline && (
        <p className={s.moreOnline}>You have more notes. They will load when you&apos;re back online.</p>
      )}

      {isLoadingMore && (
        <div className={s.loading}>
          <span className={s.spinner} />
        </div>
      )}
    </>
  );

  return (
    <>
      {notes.length === 0 ? empty : cards}
      {children}
    </>
  );
}
