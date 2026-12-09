import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clockLabel, remainingShare, restOfSlot, syncCut } from '../../public/js/util.js';

// A store that does 20% of a day's sales at 11am, 30% at noon, 50% at 6pm.
const shares = { 11: 0.2, 12: 0.3, 18: 0.5 };
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

test('the rest of the day after the last read from Toast, in Pacific time', () => {
  close(remainingShare(shares, '2026-12-07T17:00:00Z'), 1);    // 9:00am PST: nothing sold yet
  close(remainingShare(shares, '2026-12-07T19:30:00Z'), 0.9);  // 11:30am: half the 11am hour is left
  close(remainingShare(shares, '2026-12-07T21:00:00Z'), 0.5);  // 1:00pm: only the evening
  close(remainingShare(shares, '2026-12-08T03:00:00Z'), 0);    // 7:00pm: the day is done
});

test('a read before opening leaves the whole day; a read after midnight is late night', () => {
  close(remainingShare(shares, '2026-12-07T12:18:00Z', '2026-12-07'), 1);   // 4:18am the same morning
  close(remainingShare(shares, '2026-12-07T17:00:00Z', '2026-12-07'), 1);   // 9:00am
  close(remainingShare(shares, '2026-12-07T21:00:00Z', '2026-12-07'), 0.5); // 1:00pm
  close(remainingShare({ ...shares, 0: 0 }, '2026-12-08T09:00:00Z', '2026-12-07'), 0); // 1:00am the next night
  close(remainingShare(shares, '2026-12-06T21:00:00Z', '2026-12-07'), 1);   // last read was yesterday
});

test('no read today means the whole day is ahead; no history gives no shape', () => {
  assert.equal(remainingShare(shares, null), 1);
  assert.equal(remainingShare({}, '2026-12-07T19:30:00Z'), null);
});

test('the hours still to come add up to the rest of the day', () => {
  const synced = '2026-12-07T19:30:00Z'; // 11:30am
  const cut = syncCut(synced, '2026-12-07');
  close(restOfSlot(11, cut), 0.5);
  close(restOfSlot(10, cut), 0);
  close(restOfSlot(12, cut), 1);
  close(Object.entries(shares).reduce((s, [hr, v]) => s + v * restOfSlot(hr, cut), 0), remainingShare(shares, synced, '2026-12-07'));
  assert.equal(syncCut(null, '2026-12-07'), -Infinity);
  // 12:30am the next night: half of the midnight hour is gone, the 1am hour is still ahead.
  const late = syncCut('2026-12-08T08:30:00Z', '2026-12-07');
  close(restOfSlot(0, late), 0.5);
  close(restOfSlot(1, late), 1);
  close(restOfSlot(20, late), 0);
});

test('half-hour slots: the rest of the day and of each half-hour', () => {
  // 20% from 11:30 to noon, 30% from 12:00 to 12:30, 50% from 6:00 to 6:30pm.
  const halves = { 11.5: 0.2, 12: 0.3, 18: 0.5 };
  close(remainingShare(halves, '2026-12-07T19:30:00Z', '2026-12-07', 0.5), 1);    // 11:30am: none of it sold yet
  close(remainingShare(halves, '2026-12-07T19:45:00Z', '2026-12-07', 0.5), 0.9);  // 11:45am: half of 11:30-noon left
  close(remainingShare(halves, '2026-12-07T20:30:00Z', '2026-12-07', 0.5), 0.5);  // 12:30pm: only the evening
  const cut = syncCut('2026-12-07T19:45:00Z', '2026-12-07');
  close(restOfSlot(11.5, cut, 0.5), 0.5);
  close(restOfSlot(11, cut, 0.5), 0);
  close(restOfSlot(12, cut, 0.5), 1);
  close(restOfSlot(0.5, syncCut('2026-12-08T08:40:00Z', '2026-12-07'), 0.5), 2 / 3); // 12:40am the next night: 20 of its 30 minutes left
});

test('clock labels', () => {
  assert.deepEqual([11, 11.5, 12, 12.5, 0, 23.5].map((x) => clockLabel(x)), ['11:00a', '11:30a', '12:00p', '12:30p', '12:00a', '11:30p']);
  assert.deepEqual([11, 11.5, 12].map((x) => clockLabel(x, true)), ['11a', '11:30a', '12p']);
});
