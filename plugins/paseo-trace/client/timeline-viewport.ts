export interface TimeRange { start: number; end: number }

export function clampRange(range: TimeRange, bounds: TimeRange, minimum = 20): TimeRange {
  const full = bounds.end - bounds.start;
  const duration = Math.min(full, Math.max(Math.min(minimum, full), range.end - range.start));
  const start = Math.max(bounds.start, Math.min(bounds.end - duration, range.start));
  return { start, end: start + duration };
}

export function zoomRange(range: TimeRange, bounds: TimeRange, anchor: number, factor: number, minimum = 20): TimeRange {
  const fraction = Math.max(0, Math.min(1, anchor));
  const width = range.end - range.start;
  const duration = Math.min(bounds.end - bounds.start, Math.max(Math.min(minimum, bounds.end - bounds.start), width * factor));
  const start = range.start + fraction * (width - duration);
  return clampRange({ start, end: start + duration }, bounds, minimum);
}

export function panRange(range: TimeRange, bounds: TimeRange, delta: number, minimum = 20): TimeRange {
  return clampRange({ start: range.start + delta, end: range.end + delta }, bounds, minimum);
}

// Clip in time coordinates before converting to CSS percentages. Offscreen events
// must not accumulate as fake markers on the left or right edge while panning.
export function visibleSpan(start: number, end: number, range: TimeRange): { left: number; width: number } | null {
  if (end < range.start || start > range.end) return null;
  const duration = range.end - range.start;
  const left = Math.max(start, range.start);
  return { left: (left - range.start) / duration * 100,
    width: (Math.min(end, range.end) - left) / duration * 100 };
}
