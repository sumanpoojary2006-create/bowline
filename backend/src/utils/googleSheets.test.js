import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BOOKING_SHEET_HEADERS,
  groupCellsIntoBookings,
  daysInRange,
  subtractCoveredDays,
} from './googleSheets.js';

test('booking sheet schema preserves the existing meal columns', () => {
  assert.deepEqual(BOOKING_SHEET_HEADERS, [
    'Booking ID', 'Room', 'Guest Name', 'Email', 'Phone',
    'Check-in', 'Check-out', 'Adults', 'Children', 'Pets',
    'Veg Meals', 'Non-Veg Meals', 'Total Price', 'Status', 'Payment Status',
  ]);
});

test('red sheet cells become one blocked booking range', () => {
  const bookings = groupCellsIntoBookings(
    [
      { date: '2026-08-07', value: "Anagha's Program", color: '#e06666' },
      { date: '2026-08-08', value: "Anagha's Program", color: '#e06666' },
    ],
    'Pent House'
  );

  assert.equal(bookings.length, 1);
  assert.equal(bookings[0].status, 'blocked');
  assert.equal(bookings[0].startDate.toISOString().slice(0, 10), '2026-08-07');
  assert.equal(bookings[0].endDate.toISOString().slice(0, 10), '2026-08-09');
});

test('same label with different colors does not merge statuses', () => {
  const bookings = groupCellsIntoBookings(
    [
      { date: '2026-08-07', value: 'Reserved', color: '#e06666' },
      { date: '2026-08-08', value: 'Reserved', color: '#b6d7a8' },
    ],
    'Pent House'
  );

  assert.deepEqual(
    bookings.map(({ status }) => status),
    ['blocked', 'confirmed']
  );
});

test('deposit-colored sheet cells remain unavailable', () => {
  const [booking] = groupCellsIntoBookings(
    [{ date: '2026-08-07', value: 'Guest', color: '#ffe599' }],
    'Pent House'
  );

  assert.equal(booking.status, 'confirmed');
});

test('back-to-back Airbnb stays merge into one run because the guest name matches', () => {
  // Reproduces the Pent House case: two separate reservations, both labelled
  // "Airbnb Guest", read back from the calendar as a single 15th-19th run.
  const bookings = groupCellsIntoBookings(
    [
      { date: '2026-12-15', value: 'Airbnb Guest', color: '#b6d7a8' },
      { date: '2026-12-16', value: 'Airbnb Guest', color: '#b6d7a8' },
      { date: '2026-12-17', value: 'Airbnb Guest', color: '#b6d7a8' },
      { date: '2026-12-18', value: 'Airbnb Guest', color: '#b6d7a8' },
    ],
    'Pent House'
  );

  assert.equal(bookings.length, 1);
  assert.equal(bookings[0].startDate.toISOString().slice(0, 10), '2026-12-15');
  assert.equal(bookings[0].endDate.toISOString().slice(0, 10), '2026-12-19');
});

test('a run fully covered by real bookings leaves nothing for the sheet to own', () => {
  const run = { startDate: new Date('2026-12-15'), endDate: new Date('2026-12-19') };
  const covered = new Set([
    ...daysInRange(new Date('2026-12-15'), new Date('2026-12-17')),
    ...daysInRange(new Date('2026-12-17'), new Date('2026-12-19')),
  ]);

  assert.deepEqual(subtractCoveredDays(run, covered), []);
});

test('a run keeps only the days no real booking covers', () => {
  const run = { startDate: new Date('2026-12-15'), endDate: new Date('2026-12-22') };
  const covered = new Set(daysInRange(new Date('2026-12-15'), new Date('2026-12-19')));

  const owned = subtractCoveredDays(run, covered);
  assert.equal(owned.length, 1);
  assert.equal(owned[0].startDate.toISOString().slice(0, 10), '2026-12-19');
  assert.equal(owned[0].endDate.toISOString().slice(0, 10), '2026-12-22');
});

test('a run split by a booking in the middle yields both outer stretches', () => {
  const run = { startDate: new Date('2026-12-15'), endDate: new Date('2026-12-22') };
  const covered = new Set(daysInRange(new Date('2026-12-17'), new Date('2026-12-19')));

  const owned = subtractCoveredDays(run, covered);
  assert.equal(owned.length, 2);
  assert.equal(owned[0].startDate.toISOString().slice(0, 10), '2026-12-15');
  assert.equal(owned[0].endDate.toISOString().slice(0, 10), '2026-12-17');
  assert.equal(owned[1].startDate.toISOString().slice(0, 10), '2026-12-19');
  assert.equal(owned[1].endDate.toISOString().slice(0, 10), '2026-12-22');
});
