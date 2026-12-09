import { test } from 'node:test';
import assert from 'node:assert/strict';
import { remainingShare, restOfHour, syncCut } from '../../public/js/util.js';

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
  close(restOfHour(11, cut), 0.5);
  close(restOfHour(10, cut), 0);
  close(restOfHour(12, cut), 1);
  close(Object.entries(shares).reduce((s, [hr, v]) => s + v * restOfHour(hr, cut), 0), remainingShare(shares, synced, '2026-12-07'));
  assert.equal(syncCut(null, '2026-12-07'), -Infinity);
  // 12:30am the next night: half of the midnight hour is gone, the 1am hour is still ahead.
  const late = syncCut('2026-12-08T08:30:00Z', '2026-12-07');
  close(restOfHour(0, late), 0.5);
  close(restOfHour(1, late), 1);
  close(restOfHour(20, late), 0);
});
