/**
 * Timing and layout parameters for the sequential horizontal page-transition
 * animation across sidebar views, categories, feeds, and search results.
 */
export const PAGE_TRANSITION_CONFIG = {
  /** Delay between consecutive visible items (ms). */
  staggerMs: 40,
  /** Duration for each individual item's exit/enter animation (ms). */
  itemDurationMs: 210,
  /** Maximum number of visible items animated per transition. */
  maxAnimatedItems: 10,
  /** Horizontal travel distance as a fraction of viewport width. */
  slideOffsetFactor: 0.25,
} as const;
