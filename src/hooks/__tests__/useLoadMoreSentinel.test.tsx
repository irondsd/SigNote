/** @jest-environment jsdom */
import { render } from '@testing-library/react';

import { useLoadMoreSentinel } from '@/hooks/useLoadMoreSentinel';

let notify: (...isIntersecting: boolean[]) => void;
const original = globalThis.IntersectionObserver;

beforeEach(() => {
  globalThis.IntersectionObserver = class {
    constructor(callback: IntersectionObserverCallback) {
      notify = (...states) =>
        callback(
          states.map((isIntersecting) => ({ isIntersecting }) as IntersectionObserverEntry),
          this as unknown as IntersectionObserver,
        );
    }
    observe() {}
    disconnect() {}
  } as unknown as typeof IntersectionObserver;
});

afterEach(() => {
  globalThis.IntersectionObserver = original;
});

function List(props: { onLoadMore: () => void; isLoadingMore?: boolean }) {
  return <div ref={useLoadMoreSentinel({ hasMore: true, ...props })} />;
}

it('acts on the latest of several queued visibility changes', () => {
  const onLoadMore = jest.fn();
  render(<List onLoadMore={onLoadMore} />);

  notify(true, false);
  expect(onLoadMore).not.toHaveBeenCalled();
  notify(false, true);
  expect(onLoadMore).toHaveBeenCalledTimes(1);
});

it('does not ask for another page while one is loading', () => {
  const onLoadMore = jest.fn();
  render(<List onLoadMore={onLoadMore} isLoadingMore />);

  notify(true);
  expect(onLoadMore).not.toHaveBeenCalled();
});
