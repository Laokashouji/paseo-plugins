import test from "node:test";
import assert from "node:assert/strict";
import { clampRange, panRange, visibleSpan, zoomRange } from "../client/timeline-viewport.ts";

test("zoom keeps the timestamp under the pointer fixed, including epoch timestamps", () => {
  const bounds = { start: 1_700_000_000_000, end: 1_700_000_360_000 };
  const zoomed = zoomRange(bounds, bounds, .25, .2);
  assert.equal(zoomed.end - zoomed.start, 72000);
  assert.equal(zoomed.start + .25 * 72000, bounds.start + .25 * 360000);
  assert.deepEqual(zoomRange(zoomed, bounds, .25, 5), bounds);
});

test("panning clamps at either edge without changing the visible duration", () => {
  const bounds = { start: 1000, end: 11000 };
  const range = { start: 3000, end: 5000 };
  assert.deepEqual(panRange(range, bounds, -99999), { start: 1000, end: 3000 });
  assert.deepEqual(panRange(range, bounds, 99999), { start: 9000, end: 11000 });
  assert.deepEqual(clampRange(range, { start: 0, end: 12000 }), range);
});

test("zoom bounds cover tiny traces, repeated wheel gestures and equal-width event coordinates", () => {
  const tiny = { start: 500, end: 501 };
  assert.deepEqual(zoomRange(tiny, tiny, .9, .001), tiny);
  const bounds = { start: 0, end: 360000 };
  let range = bounds;
  for (let i = 0; i < 100; i++) range = zoomRange(range, bounds, .5, .5);
  assert.equal(range.end - range.start, 20);
  assert.deepEqual(zoomRange(range, bounds, .5, 1e6), bounds);
  const events = { start: 0, end: 41 };
  const eventRange = zoomRange(events, events, .5, .0001, 1);
  assert.equal(eventRange.end - eventRange.start, 1);
  assert.equal(eventRange.start, 20);
});

test("offscreen events disappear; crossing intervals clip; unknown duration stays a point", () => {
  const view = { start: 100, end: 200 };
  assert.equal(visibleSpan(50, 99, view), null);
  assert.equal(visibleSpan(201, 250, view), null);
  assert.deepEqual(visibleSpan(50, 150, view), { left: 0, width: 50 });
  assert.deepEqual(visibleSpan(150, 250, view), { left: 50, width: 50 });
  assert.deepEqual(visibleSpan(150, 150, view), { left: 50, width: 0 });
  assert.deepEqual(visibleSpan(0, 300, view), { left: 0, width: 100 });
});
