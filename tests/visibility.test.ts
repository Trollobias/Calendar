import assert from 'node:assert/strict';
import test from 'node:test';
import { diffCalendarDays, getLocalDateKey, isEventVisibleInOverview } from '../src/shared/visibility.ts';

test('ADR-003 tiered visibility rules in Europe/Berlin', () => {
  const ref = new Date('2026-11-30T06:30:00Z'); // 07:30 in Europe/Berlin (UTC+1)
  assert.equal(getLocalDateKey(ref, 'Europe/Berlin'), '2026-11-30');

  // Deadline: always visible regardless of distance
  assert.equal(
    isEventVisibleInOverview(
      { tier: 'deadline', start_at: '2026-11-30T18:00:00+01:00', deleted_at: null },
      ref,
      'Europe/Berlin'
    ),
    true
  );
  assert.equal(
    isEventVisibleInOverview(
      { tier: 'deadline', start_at: '2027-04-15T12:00:00+02:00', deleted_at: null },
      ref,
      'Europe/Berlin'
    ),
    true
  );

  // Important: visible within 7 days (0..7), hidden at day 8+
  assert.equal(
    isEventVisibleInOverview(
      { tier: 'important', start_at: '2026-12-07T10:00:00+01:00', deleted_at: null },
      ref,
      'Europe/Berlin'
    ),
    true
  );
  assert.equal(
    isEventVisibleInOverview(
      { tier: 'important', start_at: '2026-12-08T10:00:00+01:00', deleted_at: null },
      ref,
      'Europe/Berlin'
    ),
    false
  );

  // Possibility: visible on the day only (diff === 0)
  assert.equal(
    isEventVisibleInOverview(
      { tier: 'possibility', start_at: '2026-11-30T21:00:00+01:00', deleted_at: null },
      ref,
      'Europe/Berlin'
    ),
    true
  );
  assert.equal(
    isEventVisibleInOverview(
      { tier: 'possibility', start_at: '2026-12-01T19:00:00+01:00', deleted_at: null },
      ref,
      'Europe/Berlin'
    ),
    false
  );

  // Tombstoned events are never visible
  assert.equal(
    isEventVisibleInOverview(
      { tier: 'deadline', start_at: '2026-11-30T18:00:00+01:00', deleted_at: '2026-11-30T07:00:00Z' },
      ref,
      'Europe/Berlin'
    ),
    false
  );

  // Timezone boundary: 23:30 UTC on Nov 30 is Dec 1 00:30 in Europe/Berlin
  const lateUtc = new Date('2026-11-30T23:30:00Z');
  assert.equal(diffCalendarDays('2026-12-01T10:00:00+01:00', lateUtc, 'Europe/Berlin'), 0);
});
