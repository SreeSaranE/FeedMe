import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Animated, Easing, type FlatList, useWindowDimensions } from 'react-native';

import { PAGE_TRANSITION_CONFIG } from './config';
import { useReduceMotion } from './useReduceMotion';

export type TransitionPhase = 'idle' | 'exiting' | 'waiting' | 'entering';

interface SavedPageScroll {
  offset: number;
  firstVisibleIndex: number;
}

export interface StaggeredTransitionController {
  phase: TransitionPhase;
  anchorIndex: number;
  maxAnimatedItems: number;
  slotValues: Animated.Value[];
  exitTranslates: Animated.AnimatedInterpolation<number>[];
  enterTranslates: Animated.AnimatedInterpolation<number>[];
  enabled: boolean;
}

export interface UseStaggeredPageTransitionOptions<T> {
  pageKey: string;
  items: T[];
  isLoading: boolean;
  listRef: React.RefObject<FlatList<T> | null>;
  onRestoreScroll?: (offset: number) => void;
}

export interface UseStaggeredPageTransitionResult<T> {
  displayedItems: T[];
  displayedPageKey: string;
  isTransitioning: boolean;
  showInitialLoader: boolean;
  controller: StaggeredTransitionController;
  recordScrollOffset: (offset: number) => void;
  onViewableItemsChanged: (info: { viewableItems: { index?: number | null }[] }) => void;
}

const { staggerMs, itemDurationMs, maxAnimatedItems, slideOffsetFactor } = PAGE_TRANSITION_CONFIG;

export function useStaggeredPageTransition<T>({
  pageKey,
  items,
  isLoading,
  listRef,
  onRestoreScroll,
}: UseStaggeredPageTransitionOptions<T>): UseStaggeredPageTransitionResult<T> {
  const { width: windowWidth } = useWindowDimensions();
  const slideDistance = Math.round(Math.max(48, Math.min(120, windowWidth * slideOffsetFactor)));

  const reduceMotion = useReduceMotion();
  const isActive = !reduceMotion;

  // Fixed pool of native-driven Animated.Values (zero per-render allocation)
  const [slotValues] = useState<Animated.Value[]>(() =>
    Array.from({ length: maxAnimatedItems }, () => new Animated.Value(1))
  );

  const exitTranslates = useMemo(
    () =>
      slotValues.map((v) =>
        v.interpolate({
          inputRange: [0, 1],
          outputRange: [-slideDistance, 0],
        })
      ),
    [slotValues, slideDistance]
  );

  const enterTranslates = useMemo(
    () =>
      slotValues.map((v) =>
        v.interpolate({
          inputRange: [0, 1],
          outputRange: [slideDistance, 0],
        })
      ),
    [slotValues, slideDistance]
  );

  const [phase, setPhase] = useState<TransitionPhase>('idle');
  const [displayedPageKey, setDisplayedPageKey] = useState(pageKey);
  const [snapshotItems, setSnapshotItems] = useState<T[]>(items);
  const [anchorIndex, setAnchorIndex] = useState(0);
  const [hasLoadedOnce, setHasLoadedOnce] = useState(!isLoading);

  if (!isLoading && !hasLoadedOnce) {
    setHasLoadedOnce(true);
  }

  // Keep idle snapshot in sync with latest query data so outgoing items never flash stale
  const isIdleSamePage = phase === 'idle' && displayedPageKey === pageKey && !isLoading;
  if (!isActive && (displayedPageKey !== pageKey || snapshotItems !== items || phase !== 'idle')) {
    setDisplayedPageKey(pageKey);
    setSnapshotItems(items);
    if (phase !== 'idle') {
      setPhase('idle');
    }
  }
  const resolvedItems = !isActive || isIdleSamePage ? items : snapshotItems;

  // Refs for latest values inside async animation callbacks
  const phaseRef = useRef<TransitionPhase>('idle');
  const displayedPageKeyRef = useRef(pageKey);
  const resolvedItemsRef = useRef<T[]>(resolvedItems);
  const latestPageKeyRef = useRef(pageKey);
  const latestItemsRef = useRef<T[]>(items);
  const latestIsLoadingRef = useRef(isLoading);
  const transitionIdRef = useRef(0);
  const activeAnimRef = useRef<Animated.CompositeAnimation | null>(null);
  const pendingRafRef = useRef<number | null>(null);
  const onRestoreScrollRef = useRef(onRestoreScroll);

  // Per-page scroll position & first visible index cache (LRU capped at 50 entries)
  const scrollMapRef = useRef<Map<string, SavedPageScroll>>(new Map());
  const currentScrollOffsetRef = useRef(0);
  const currentFirstVisibleRef = useRef(0);

  const savePageScroll = useCallback((key: string, value: SavedPageScroll) => {
    const map = scrollMapRef.current;
    map.delete(key);
    map.set(key, value);
    if (map.size > 50) {
      const oldestKey = map.keys().next().value;
      if (oldestKey !== undefined) {
        map.delete(oldestKey);
      }
    }
  }, []);

  useEffect(() => {
    latestPageKeyRef.current = pageKey;
    latestItemsRef.current = items;
    latestIsLoadingRef.current = isLoading;
    resolvedItemsRef.current = resolvedItems;
    onRestoreScrollRef.current = onRestoreScroll;
  });

  const recordScrollOffset = useCallback((offset: number) => {
    currentScrollOffsetRef.current = Math.max(0, offset);
  }, []);

  const onViewableItemsChanged = useCallback(
    ({ viewableItems }: { viewableItems: { index?: number | null }[] }) => {
      let minIdx = Number.POSITIVE_INFINITY;
      for (const token of viewableItems) {
        if (typeof token.index === 'number' && token.index < minIdx) {
          minIdx = token.index;
        }
      }
      if (Number.isFinite(minIdx)) {
        currentFirstVisibleRef.current = minIdx;
      }
    },
    []
  );

  const setPhaseSync = useCallback((next: TransitionPhase) => {
    phaseRef.current = next;
    setPhase(next);
  }, []);

  const runEnterAnimation = useCallback(
    (targetKey: string, targetItems: T[], transitionId: number) => {
      const saved = scrollMapRef.current.get(targetKey) ?? {
        offset: 0,
        firstVisibleIndex: 0,
      };
      const nextAnchor =
        targetItems.length > 0 ? Math.min(saved.firstVisibleIndex, targetItems.length - 1) : 0;

      // Ensure all slots start invisible & off-screen right before swap paints
      for (const v of slotValues) {
        v.setValue(0);
      }

      displayedPageKeyRef.current = targetKey;
      currentScrollOffsetRef.current = saved.offset;
      currentFirstVisibleRef.current = nextAnchor;

      setDisplayedPageKey(targetKey);
      setSnapshotItems(targetItems);
      setAnchorIndex(nextAnchor);
      setPhaseSync('entering');

      // Restore scroll offset while new items are at opacity 0 (no visual jump)
      pendingRafRef.current = requestAnimationFrame(() => {
        pendingRafRef.current = null;
        if (transitionIdRef.current !== transitionId) return;

        listRef.current?.scrollToOffset({ offset: saved.offset, animated: false });
        onRestoreScrollRef.current?.(saved.offset);

        const visibleCount = Math.max(
          1,
          Math.min(maxAnimatedItems, targetItems.length - nextAnchor)
        );
        const animations = slotValues.slice(0, visibleCount).map((v) =>
          Animated.timing(v, {
            toValue: 1,
            duration: itemDurationMs,
            easing: Easing.out(Easing.cubic),
            useNativeDriver: true,
          })
        );

        for (let i = visibleCount; i < maxAnimatedItems; i++) {
          slotValues[i].setValue(1);
        }

        const anim = Animated.stagger(staggerMs, animations);
        activeAnimRef.current = anim;
        anim.start(() => {
          if (transitionIdRef.current !== transitionId) return;
          activeAnimRef.current = null;
          for (const v of slotValues) {
            v.setValue(1);
          }
          setPhaseSync('idle');
        });
      });
    },
    [listRef, setPhaseSync, slotValues]
  );

  const startExitAnimation = useCallback(() => {
    // Save outgoing page's scroll state before exiting
    savePageScroll(displayedPageKeyRef.current, {
      offset: currentScrollOffsetRef.current,
      firstVisibleIndex: currentFirstVisibleRef.current,
    });

    if (pendingRafRef.current !== null) {
      cancelAnimationFrame(pendingRafRef.current);
      pendingRafRef.current = null;
    }
    activeAnimRef.current?.stop();
    const transitionId = ++transitionIdRef.current;

    const outgoingItems = resolvedItemsRef.current;
    const outgoingAnchor =
      outgoingItems.length > 0
        ? Math.min(currentFirstVisibleRef.current, outgoingItems.length - 1)
        : 0;

    setSnapshotItems(outgoingItems);
    setAnchorIndex(outgoingAnchor);
    setPhaseSync('exiting');

    const visibleCount = Math.max(
      1,
      Math.min(maxAnimatedItems, outgoingItems.length - outgoingAnchor)
    );

    const animations = slotValues.slice(0, visibleCount).map((v) =>
      Animated.timing(v, {
        toValue: 0,
        duration: itemDurationMs,
        easing: Easing.in(Easing.cubic),
        useNativeDriver: true,
      })
    );

    for (let i = visibleCount; i < maxAnimatedItems; i++) {
      slotValues[i].setValue(0);
    }

    const anim = Animated.stagger(staggerMs, animations);
    activeAnimRef.current = anim;
    anim.start(() => {
      if (transitionIdRef.current !== transitionId) return;
      activeAnimRef.current = null;

      if (latestIsLoadingRef.current) {
        setPhaseSync('waiting');
        return;
      }

      runEnterAnimation(latestPageKeyRef.current, latestItemsRef.current, transitionId);
    });
  }, [runEnterAnimation, savePageScroll, setPhaseSync, slotValues]);

  // Orchestrate page transitions when pageKey or loading state changes
  useEffect(() => {
    if (!isActive) {
      if (pendingRafRef.current !== null) {
        cancelAnimationFrame(pendingRafRef.current);
        pendingRafRef.current = null;
      }
      activeAnimRef.current?.stop();
      activeAnimRef.current = null;
      for (const v of slotValues) {
        v.setValue(1);
      }
      if (displayedPageKeyRef.current !== pageKey) {
        savePageScroll(displayedPageKeyRef.current, {
          offset: currentScrollOffsetRef.current,
          firstVisibleIndex: currentFirstVisibleRef.current,
        });
        displayedPageKeyRef.current = pageKey;
        const saved = scrollMapRef.current.get(pageKey) ?? { offset: 0, firstVisibleIndex: 0 };
        currentScrollOffsetRef.current = saved.offset;
        currentFirstVisibleRef.current = saved.firstVisibleIndex;
        listRef.current?.scrollToOffset({ offset: saved.offset, animated: false });
        onRestoreScrollRef.current?.(saved.offset);
      }
      phaseRef.current = 'idle';
      return;
    }

    if (phaseRef.current === 'waiting') {
      if (!isLoading) {
        if (pendingRafRef.current !== null) {
          cancelAnimationFrame(pendingRafRef.current);
          pendingRafRef.current = null;
        }
        const id = transitionIdRef.current;
        const rafId = requestAnimationFrame(() => {
          if (pendingRafRef.current === rafId) {
            pendingRafRef.current = null;
          }
          if (transitionIdRef.current === id && phaseRef.current === 'waiting') {
            runEnterAnimation(latestPageKeyRef.current, latestItemsRef.current, id);
          }
        });
        pendingRafRef.current = rafId;
        return () => {
          cancelAnimationFrame(rafId);
          if (pendingRafRef.current === rafId) {
            pendingRafRef.current = null;
          }
        };
      }
      return;
    }

    if (pageKey === displayedPageKeyRef.current) {
      return;
    }

    if (phaseRef.current === 'exiting') {
      // Already exiting; when exit finishes it will enter latestPageKeyRef
      return;
    }

    // Schedule exit on next animation frame (keeps effect free of synchronous setState)
    const rafId = requestAnimationFrame(() => {
      pendingRafRef.current = null;
      if (
        latestPageKeyRef.current !== displayedPageKeyRef.current &&
        phaseRef.current !== 'exiting'
      ) {
        startExitAnimation();
      }
    });
    pendingRafRef.current = rafId;

    return () => {
      cancelAnimationFrame(rafId);
      if (pendingRafRef.current === rafId) {
        pendingRafRef.current = null;
      }
    };
  }, [
    isActive,
    pageKey,
    isLoading,
    listRef,
    runEnterAnimation,
    savePageScroll,
    slotValues,
    startExitAnimation,
  ]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (pendingRafRef.current !== null) {
        cancelAnimationFrame(pendingRafRef.current);
      }
      activeAnimRef.current?.stop();
    };
  }, []);

  const controller = useMemo<StaggeredTransitionController>(
    () => ({
      phase: isActive ? phase : 'idle',
      anchorIndex,
      maxAnimatedItems,
      slotValues,
      exitTranslates,
      enterTranslates,
      enabled: isActive,
    }),
    [isActive, phase, anchorIndex, slotValues, exitTranslates, enterTranslates]
  );

  return {
    displayedItems: resolvedItems,
    displayedPageKey: isActive ? displayedPageKey : pageKey,
    isTransitioning: isActive && phase !== 'idle',
    showInitialLoader: isLoading && !hasLoadedOnce,
    controller,
    recordScrollOffset,
    onViewableItemsChanged,
  };
}

interface StaggeredTransitionItemProps {
  index: number;
  controller: StaggeredTransitionController;
  children: React.ReactNode;
}

const HIDDEN_STYLE = { opacity: 0 } as const;
const VISIBLE_STYLE = { opacity: 1, transform: [{ translateX: 0 }] } as const;

/**
 * Wraps an individual list item (or EmptyState at index 0) to apply the
 * sequential horizontal exit/enter animation driven by `useStaggeredPageTransition`.
 *
 * Always renders a single `Animated.View` wrapper across all phases so React
 * never unmounts/remounts child cards or images when a transition settles to `idle`.
 * Explicitly resets `opacity: 1` and `translateX: 0` when idle so native-driver
 * properties never linger on Android views after a transition or list scroll.
 */
export const StaggeredTransitionItem: React.FC<StaggeredTransitionItemProps> = ({
  index,
  controller,
  children,
}) => {
  const {
    phase,
    anchorIndex,
    maxAnimatedItems: limit,
    slotValues,
    exitTranslates,
    enterTranslates,
    enabled,
  } = controller;

  let animatedStyle:
    | typeof VISIBLE_STYLE
    | typeof HIDDEN_STYLE
    | { opacity: Animated.Value; transform: { translateX: Animated.AnimatedInterpolation<number> }[] } =
    VISIBLE_STYLE;

  if (enabled && phase !== 'idle') {
    if (phase === 'waiting') {
      animatedStyle = HIDDEN_STYLE;
    } else {
      const slot = index - anchorIndex;
      if (slot < 0 || slot >= limit) {
        animatedStyle = phase === 'entering' ? VISIBLE_STYLE : HIDDEN_STYLE;
      } else {
        const opacity = slotValues[slot];
        const translateX = phase === 'exiting' ? exitTranslates[slot] : enterTranslates[slot];
        animatedStyle = { opacity, transform: [{ translateX }] };
      }
    }
  }

  return <Animated.View style={animatedStyle}>{children}</Animated.View>;
};
