import { useEffect, useRef, useState } from 'react';

const LEADS_PER_BATCH = 15;

// Shows the list 15 rows at a time as the person scrolls. `remote` (optional) is { hasMore, loading, loadMore } for a
// list that is itself loaded from the database a page at a time: when the loaded rows run out, the next page is
// fetched, and it is fetched a little early so the list does not stall at the bottom.
export function useLeadListPagination(items, resetKey, remote = null) {
  const [paginationState, setPaginationState] = useState({ resetKey, count: LEADS_PER_BATCH });
  const scrollRootRef = useRef(null);
  const sentinelRef = useRef(null);
  const remoteRef = useRef(remote);
  useEffect(() => { remoteRef.current = remote; });
  const visibleCount = paginationState.resetKey === resetKey
    ? paginationState.count
    : LEADS_PER_BATCH;
  const remoteHasMore = Boolean(remote?.hasMore);
  const remoteLoading = Boolean(remote?.loading);
  const hasMore = visibleCount < items.length || remoteHasMore;

  useEffect(() => {
    if (scrollRootRef.current) scrollRootRef.current.scrollTop = 0;
  }, [resetKey]);

  useEffect(() => {
    if (!hasMore || !scrollRootRef.current || !sentinelRef.current) return undefined;

    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      const current = remoteRef.current;
      const shown = paginationState.resetKey === resetKey ? paginationState.count : LEADS_PER_BATCH;
      if (shown < items.length) {
        const count = Math.min(shown + LEADS_PER_BATCH, items.length);
        setPaginationState({ resetKey, count });
        // Close to the end of what is loaded: start fetching the next page now.
        if (count + LEADS_PER_BATCH >= items.length && current?.hasMore && !current.loading) current.loadMore?.();
      } else if (current?.hasMore && !current.loading) {
        current.loadMore?.();
      }
    }, {
      root: scrollRootRef.current,
      rootMargin: '160px',
    });

    observer.observe(sentinelRef.current);
    return () => observer.disconnect();
  }, [hasMore, items.length, resetKey, remoteHasMore, remoteLoading, paginationState]);

  return {
    visibleItems: items.slice(0, visibleCount),
    hasMore,
    scrollRootRef,
    sentinelRef,
  };
}
