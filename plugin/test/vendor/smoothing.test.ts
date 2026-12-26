import { test } from "node:test";
import assert from "node:assert/strict";
import {
	CURSOR_DELAY_MAX_MS,
	CURSOR_DELAY_MIN_MS,
	PointTrack,
} from "../../src/vendor/relay/canvas-presence/smoothing.ts";

/** A track fed with a point at time 0 and then one point after each gap; x is the arrival time. */
function trackWithGaps(gaps: number[]): PointTrack {
	const track = new PointTrack();
	let now = 0;
	track.push(now, { x: now, y: 0 });
	for (const gap of gaps) {
		now += gap;
		track.push(now, { x: now, y: 0 });
	}
	return track;
}

test("an empty track has no value, no latest sample, and the minimum delay", () => {
	const track = new PointTrack();
	assert.equal(track.sample(1000), null);
	assert.equal(track.latest(), null);
	assert.equal(track.delay(), CURSOR_DELAY_MIN_MS);
});

test("push reports the stretch of trail it added", () => {
	const track = new PointTrack();
	const first = track.push(100, { x: 1, y: 2 });
	assert.equal(first.from, null);
	assert.deepEqual(first.to, { t: 100, value: { x: 1, y: 2 } });
	const second = track.push(150, { x: 3, y: 4 });
	assert.deepEqual(second.from, { t: 100, value: { x: 1, y: 2 } });
	assert.deepEqual(second.to, { t: 150, value: { x: 3, y: 4 } });
});

test("push copies the value it is given", () => {
	const track = new PointTrack();
	const value = { x: 1, y: 2 };
	track.push(0, value);
	value.x = 99;
	assert.deepEqual(track.latest(), { x: 1, y: 2 });
	const latest = track.latest();
	assert.ok(latest);
	latest.x = 42;
	assert.deepEqual(track.latest(), { x: 1, y: 2 });
});

test("a second sample at the same instant replaces the first instead of adding a step", () => {
	const track = new PointTrack();
	track.push(100, { x: 1, y: 1 });
	const segment = track.push(100, { x: 5, y: 6 });
	assert.equal(segment.from, null);
	assert.deepEqual(segment.to.value, { x: 5, y: 6 });
	assert.deepEqual(track.latest(), { x: 5, y: 6 });
	// No cadence was learned from a zero gap.
	assert.equal(track.delay(), CURSOR_DELAY_MIN_MS);
	// Only one sample exists, so every render time resolves to it.
	assert.deepEqual(track.sample(0), { x: 5, y: 6, settled: false });
	assert.deepEqual(track.sample(10_000), { x: 5, y: 6, settled: true });
});

test("a value is played a delay behind arrival, interpolated between the two samples around render time", () => {
	const track = new PointTrack();
	track.push(0, { x: 0, y: 0 });
	track.push(50, { x: 100, y: 50 });
	// One 50 ms gap: cadence 50, no jitter, delay 50 + 10.
	assert.equal(track.delay(), 60);
	// Render time 25: halfway between the samples.
	assert.deepEqual(track.sample(85), { x: 50, y: 25, settled: false });
	// Render time 40: 80% of the way.
	const eighty = track.sample(100);
	assert.ok(eighty);
	assert.ok(Math.abs(eighty.x - 80) < 1e-9 && Math.abs(eighty.y - 40) < 1e-9);
	assert.equal(eighty.settled, false);
});

test("before the oldest sample the oldest value holds; at or past the newest sample the track is settled", () => {
	const track = new PointTrack();
	track.push(100, { x: 10, y: 10 });
	track.push(150, { x: 20, y: 20 });
	assert.deepEqual(track.sample(0), { x: 10, y: 10, settled: false });
	assert.deepEqual(track.sample(160), { x: 10, y: 10, settled: false }); // render time 100: exactly the oldest
	assert.deepEqual(track.sample(210), { x: 20, y: 20, settled: true }); // render time 150: exactly the newest
	assert.deepEqual(track.sample(5000), { x: 20, y: 20, settled: true });
});

test("constant-velocity input renders as constant-velocity motion however the arrivals bunch", () => {
	const steady = new PointTrack();
	const bunched = new PointTrack();
	for (let t = 0; t <= 400; t += 20) steady.push(t, { x: t, y: 0 });
	// The same line, but arrivals delivered in pairs.
	for (let t = 0; t <= 400; t += 40) {
		bunched.push(t, { x: t, y: 0 });
		bunched.push(t + 1, { x: t + 1, y: 0 });
	}
	// A value sampled during playback lies on the line: x is the render time it was taken at.
	for (const track of [steady, bunched]) {
		const renderTime = 200;
		const sample = track.sample(renderTime + track.delay());
		assert.ok(sample);
		assert.ok(Math.abs(sample.x - renderTime) <= 1, `x=${sample.x}`);
	}
});

test("every field of a sample moves together", () => {
	interface Ghost { x: number; y: number; width: number; height: number; dx: number; dy: number }
	const track = new PointTrack<Ghost>();
	track.push(0, { x: 0, y: 0, width: 100, height: 100, dx: 0, dy: 0 });
	track.push(50, { x: 100, y: 200, width: 200, height: 300, dx: 10, dy: 20 });
	const mid = track.sample(85);
	assert.ok(mid);
	assert.deepEqual(mid, { x: 50, y: 100, width: 150, height: 200, dx: 5, dy: 10, settled: false });
});

test("a field the older sample lacks holds the newer value", () => {
	const track = new PointTrack<{ x: number; y: number }>();
	track.push(0, { x: 0 } as unknown as { x: number; y: number });
	track.push(50, { x: 100, y: 7 });
	const mid = track.sample(85);
	assert.ok(mid);
	assert.equal(mid.x, 50);
	assert.equal(mid.y, 7);
});

test("the delay is the minimum until a cadence is known, then one cadence plus a margin", () => {
	assert.equal(trackWithGaps([]).delay(), CURSOR_DELAY_MIN_MS);
	assert.equal(trackWithGaps([50]).delay(), 60);
	assert.equal(trackWithGaps([50, 50, 50]).delay(), 60);
	// Fast, steady arrivals still wait the minimum.
	assert.equal(trackWithGaps(Array(20).fill(5)).delay(), CURSOR_DELAY_MIN_MS);
	assert.equal(trackWithGaps(Array(10).fill(25)).delay(), CURSOR_DELAY_MIN_MS);
});

test("jittery arrivals lengthen the delay, up to the maximum", () => {
	const steady = trackWithGaps([20, 20, 20]);
	const jittery = trackWithGaps([20, 40]);
	assert.ok(jittery.delay() > steady.delay());
	assert.equal(jittery.delay(), 51);
	// A sender that stalls every other sample is absorbed, not shown.
	const stalling = trackWithGaps(Array.from({ length: 20 }, (_, i) => (i % 2 ? 20 : 160)));
	assert.equal(stalling.delay(), CURSOR_DELAY_MAX_MS);
});

test("gaps longer than 160 ms are a pause, not evidence about cadence", () => {
	assert.equal(trackWithGaps([500, 500, 500]).delay(), CURSOR_DELAY_MIN_MS);
	// A pause after a steady run leaves the learned cadence alone.
	const before = trackWithGaps([100, 100, 100]);
	const afterPause = trackWithGaps([100, 100, 100, 5000]);
	assert.equal(afterPause.delay(), before.delay());
	// A gap of exactly 160 still counts.
	assert.equal(trackWithGaps([160]).delay(), 170);
});

test("the delay never leaves its bounds", () => {
	for (const gaps of [[1], [1, 1, 1], [160, 1, 160, 1, 160], [3, 150, 7, 160, 2, 159, 1]]) {
		const delay = trackWithGaps(gaps).delay();
		assert.ok(delay >= CURSOR_DELAY_MIN_MS && delay <= CURSOR_DELAY_MAX_MS, `${gaps} -> ${delay}`);
	}
});

test("the buffer keeps only the newest 32 samples", () => {
	const track = new PointTrack();
	for (let i = 0; i < 100; i++) track.push(i * 10, { x: i, y: 0 });
	// Render time far in the past resolves to the oldest sample still held: #68 of 0..99.
	assert.deepEqual(track.sample(-1000), { x: 68, y: 0, settled: false });
	assert.deepEqual(track.latest(), { x: 99, y: 0 });
});

test("samples behind render time are dropped as playback passes them", () => {
	const track = new PointTrack();
	for (let t = 0; t <= 500; t += 50) track.push(t, { x: t, y: 0 });
	const delay = track.delay();
	const mid = track.sample(300 + delay);
	assert.ok(mid && Math.abs(mid.x - 300) < 1e-9);
	// Going back in time now only finds the samples that were kept (from 300 on).
	const back = track.sample(100 + delay);
	assert.ok(back);
	assert.equal(back.x, 300);
});

test("reset forgets samples, cadence and jitter", () => {
	const track = trackWithGaps([20, 40, 20, 40]);
	assert.ok(track.delay() > CURSOR_DELAY_MIN_MS);
	track.reset();
	assert.equal(track.sample(100), null);
	assert.equal(track.latest(), null);
	assert.equal(track.delay(), CURSOR_DELAY_MIN_MS);
});

test("a sample returned by sample() is a copy that cannot alter the track", () => {
	const track = new PointTrack();
	track.push(0, { x: 0, y: 0 });
	track.push(50, { x: 10, y: 10 });
	const out = track.sample(5000);
	assert.ok(out);
	out.x = 12345;
	assert.deepEqual(track.latest(), { x: 10, y: 10 });
	assert.equal(track.sample(5000)?.x, 10);
});
