import test from 'node:test';
import assert from 'node:assert/strict';
import { createEmptyWeekSchedule, getDisplayPeriods, getNextScheduleChange, getScheduleValueColor } from './scheduleUtils.js';

test('Monday carries Sunday’s last temperature until the first change without editing the week', () => {
  const week = createEmptyWeekSchedule();
  week[6].periods = [{ start: 22, end: 24, temp: 17 }, { start: 8, end: 22, temp: 20 }];
  week[0].periods = [{ start: 6.5, end: 24, temp: 21 }];
  const before = structuredClone(week);
  assert.deepEqual(getDisplayPeriods(week, 0), [
    { start: 0, end: 6.5, temp: 17 },
    { start: 6.5, end: 24, temp: 21 },
  ]);
  assert.equal(getNextScheduleChange(week, new Date(2026, 11, 14, 3)).hour, 6.5);
  assert.deepEqual(week, before);
});

test('midnight settings take precedence and carry-over follows unsaved changes', () => {
  const week = createEmptyWeekSchedule();
  week[0].periods = [{ start: 0, end: 24, temp: 1 }];
  week[1].periods = [{ start: 5, end: 24, temp: 0 }];
  assert.deepEqual(getDisplayPeriods(week, 0), week[0].periods);
  assert.equal(getScheduleValueColor(getDisplayPeriods(week, 1)[0].temp, true), '#F97316');
  week[0].periods[0].temp = 0;
  assert.equal(getScheduleValueColor(getDisplayPeriods(week, 1)[0].temp, true), null);
});

test('an empty week has no invented readings', () => {
  assert.deepEqual(getDisplayPeriods(createEmptyWeekSchedule(), 0), []);
});
