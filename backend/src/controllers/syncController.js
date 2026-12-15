import { readFile } from 'fs/promises';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import Booking from '../models/Booking.js';
import Listing from '../models/Listing.js';
import { calculateBookingPrice } from '../utils/pricing.js';
import {
  isSheetsConfigured,
  isAttendanceSheetsConfigured,
  checkSheetsConnection,
  checkAttendanceSheetsConnection,
  pushAllBookingsToSheet,
  pushAllFullBookingsToSheet,
  groupCellsIntoBookings,
  writeFullBookingToSheet,
  daysInRange,
  subtractCoveredDays,
  SHEET_ROOM_TO_LISTING,
} from '../utils/googleSheets.js';
import { buildIcsCalendar } from '../utils/ical.js';
import { syncAllAirbnbCalendars, syncListingFromAirbnb, FULL_HOUSE_SETTING_KEY } from '../utils/airbnbSync.js';
import AppSetting from '../models/AppSetting.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

// First/last 4 characters only — enough to spot a mismatched or truncated
// env var value in a diagnostic response without exposing the secret.
const fingerprint = (value) => {
  if (!value) return null;
  const str = String(value);
  if (str.length <= 8) return `${str.length} chars`;
  return `${str.slice(0, 4)}...${str.slice(-4)} (${str.length} chars)`;
};

// Escape regex metacharacters (e.g. the parentheses in "Dormitory (Open Loft)")
// so room names are matched literally, not as regex syntax.
const escapeRegex = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Maps old Excel room names → MongoDB Listing.name
const LEGACY_ROOM_MAP = {
  'Cozy 1':    'Cozy 1',
  'Cozy 2':    'Cozy 2',
  'Cozy Mini': 'Cozy Mini',
  'Dorm':      'Dormitory',
  'Penthouse': 'Pent House',
};

// ── GET /api/sync/status ────────────────────────────────────────────────────
export const getSyncStatus = async (req, res) => {
  const [connection, attendanceConnection] = await Promise.all([
    checkSheetsConnection(),
    checkAttendanceSheetsConnection(),
  ]);
  res.json({
    configured: isSheetsConfigured(),
    connected: connection.connected,
    connectionError: connection.error,
    appsScriptUrl: process.env.APPS_SCRIPT_WEB_APP_URL
      ? '(set)'
      : null,
    attendanceConfigured: isAttendanceSheetsConfigured(),
    attendanceConnected: attendanceConnection.connected,
    attendanceConnectionError: attendanceConnection.error,
    attendanceAppsScriptUrl: process.env.ATTENDANCE_APPS_SCRIPT_WEB_APP_URL
      ? '(set)'
      : null,
    // Partial fingerprints only (first/last 4 chars) — enough to confirm a
    // value matches expectations without exposing the secret itself.
    attendanceSecretFingerprint: fingerprint(process.env.ATTENDANCE_SHEETS_WEBHOOK_SECRET),
    deployedCommit: process.env.VERCEL_GIT_COMMIT_SHA || null,
  });
};

// ── POST /api/sync/push ─────────────────────────────────────────────────────
// Pushes all active room bookings from DB → Google Sheet via Apps Script
export const pushToSheet = async (req, res, next) => {
  try {
    if (!isSheetsConfigured()) {
      res.status(400);
      throw new Error('Set APPS_SCRIPT_WEB_APP_URL and SHEETS_WEBHOOK_SECRET env vars first.');
    }

    const bookings = await Booking.find({
      bookingType: 'room',
      status: { $in: ['pending', 'confirmed', 'blocked'] },
    })
      .populate('listing', 'name')
      .populate('user', 'name');

    // Blocked rooms aren't real guest bookings — color them on the calendar
    // but keep the fake "Admin Block" contact off the Bookings log sheet.
    const { pushed } = await pushAllBookingsToSheet(bookings);
    const { pushed: pushedFull } = await pushAllFullBookingsToSheet(
      bookings.filter((b) => b.status !== 'blocked')
    );
    res.json({
      message: `Pushed ${pushed} bookings to the calendar and ${pushedFull} rows to the Bookings sheet`,
      total: bookings.length,
    });
  } catch (err) {
    next(err);
  }
};

// ── POST /api/sync/inbound ──────────────────────────────────────────────────
// Called by Apps Script onEdit — receives full column data for one room
export const inboundWebhook = async (req, res, next) => {
  try {
    const secret = req.headers['x-sync-secret'] || req.body.secret;
    if (secret !== process.env.SHEETS_WEBHOOK_SECRET) {
      res.status(401);
      throw new Error('Invalid sync secret');
    }

    const { sheetName, roomName, cells } = req.body;

    if (!sheetName || !roomName || !Array.isArray(cells)) {
      res.status(400);
      throw new Error('sheetName, roomName, and cells[] are required');
    }

    const dbRoomName = SHEET_ROOM_TO_LISTING[roomName] || roomName;
    const listing = await Listing.findOne({
      name: new RegExp(`^${escapeRegex(dbRoomName)}$`, 'i'),
      type: 'room',
    });

    if (!listing) {
      res.status(404);
      throw new Error(`Room listing "${dbRoomName}" not found in database`);
    }

    const normalizedCells = cells.map((c) => ({
      date:  new Date(c.date),
      value: (c.value || '').trim(),
      color: c.color || '#ffffff',
    }));

    const sheetBookings = groupCellsIntoBookings(normalizedCells, roomName);

    // Determine month range from sheet name
    const parts = sheetName.trim().split(/\s+/);
    const MONTHS = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
    const monthIdx = MONTHS.indexOf((parts[0] || '').toLowerCase());
    const year = 2000 + parseInt(parts[1] || '26', 10);

    if (monthIdx === -1) {
      res.status(400);
      throw new Error(`Cannot parse sheet name: ${sheetName}`);
    }

    const monthStart = new Date(year, monthIdx, 1);
    const monthEnd   = new Date(year, monthIdx + 1, 1);

    const existingBookings = await Booking.find({
      listing: listing._id,
      status:  { $ne: 'cancelled' },
      startDate: { $lt: monthEnd },
      endDate:   { $gt: monthStart },
    });

    const adminUser = await import('../models/User.js').then((m) =>
      m.default.findOne({ role: 'admin' })
    );

    const results = { created: 0, updated: 0, cancelled: 0 };

    // Calendar columns are a view of website/admin/Airbnb bookings, not their
    // source of truth. Only records originally created from this sheet may be
    // edited or cancelled by the column webhook. Otherwise a harmless sheet
    // refresh can rename, downgrade, or cancel a paid web booking (and can
    // make an Airbnb record disappear/reappear forever).
    //
    // Matching a run to its booking by exact start/end used to miss that
    // mirror: consecutive cells merge into one run when they share a guest
    // name, and Airbnb names every reservation "Airbnb Guest", so a 15th–17th
    // and a 17th–19th stay read back as a single 15th–19th run that equals
    // neither. The sync then created a sheet-owned duplicate spanning both,
    // which kept holding the room after the real booking was cancelled.
    // Compare by day coverage instead.
    const mirroredDays = new Set();
    for (const booking of existingBookings) {
      if (booking.source === 'sheet') continue;
      for (const day of daysInRange(booking.startDate, booking.endDate)) mirroredDays.add(day);
    }

    const sheetOwned = sheetBookings.flatMap((sb) =>
      subtractCoveredDays(sb, mirroredDays).map((range) => ({ ...sb, ...range }))
    );

    const sheetRecords = existingBookings.filter((booking) => booking.source === 'sheet');
    const matchedIds = new Set();

    for (const sb of sheetOwned) {
      const runDays = new Set(daysInRange(sb.startDate, sb.endDate));
      const existing = sheetRecords.find(
        (booking) =>
          !matchedIds.has(String(booking._id)) &&
          daysInRange(booking.startDate, booking.endDate).some((day) => runDays.has(day))
      );

      if (existing) {
        matchedIds.add(String(existing._id));
        const newStatus = sb.status;
        const newContactName = newStatus === 'blocked' ? 'Admin Block' : sb.guestName;
        const newBlockNote = newStatus === 'blocked' ? sb.guestName : '';
        if (
          existing.status !== newStatus ||
          existing.contactName !== newContactName ||
          (existing.blockNote || '') !== newBlockNote ||
          existing.startDate.getTime() !== sb.startDate.getTime() ||
          existing.endDate.getTime() !== sb.endDate.getTime()
        ) {
          existing.status = newStatus;
          existing.contactName = newContactName;
          existing.blockNote = newBlockNote;
          existing.startDate = sb.startDate;
          existing.endDate = sb.endDate;
          if (newStatus === 'blocked') {
            existing.paymentStatus = 'paid';
          }
          await existing.save();
          if (newStatus !== 'blocked') {
            const populated = await Booking.findById(existing._id).populate('listing').populate('user', 'name email');
            await writeFullBookingToSheet(populated).catch(() => {});
          }
          results.updated++;
        }
      } else {
        const pricing = await calculateBookingPrice({
          listing,
          bookingType: 'room',
          startDate: sb.startDate,
          endDate:   sb.endDate,
          guests:    1,
        });

        const created = await Booking.create({
          bookingType:  'room',
          listing:      listing._id,
          user:         adminUser?._id,
          startDate:    sb.startDate,
          endDate:      sb.endDate,
          guests:       1,
          unitPrice:    sb.status === 'blocked' ? 0 : pricing.unitPrice,
          totalPrice:   sb.status === 'blocked' ? 0 : pricing.totalPrice,
          pricingBreakdown:
            sb.status === 'blocked'
              ? { basePrice: 0, adjustments: [] }
              : { basePrice: pricing.basePrice, adjustments: pricing.adjustments },
          status:       sb.status,
          paymentStatus: sb.status === 'blocked' ? 'paid' : 'pending',
          paymentMethod: 'manual',
          contactName:  sb.status === 'blocked' ? 'Admin Block' : sb.guestName,
          contactEmail: 'sheet-import@bowline.internal',
          contactPhone: '',
          blockNote:    sb.status === 'blocked' ? sb.guestName : '',
          specialRequests: sb.status === 'blocked' ? 'Blocked via Google Sheet' : 'Created via Google Sheet',
          source:       'sheet',
        });
        if (sb.status !== 'blocked') {
          const populated = await Booking.findById(created._id).populate('listing').populate('user', 'name email');
          await writeFullBookingToSheet(populated).catch(() => {});
        }
        results.created++;
      }
    }

    // Cancel sheet-owned bookings the calendar no longer accounts for. A run
    // that changed shape has already been matched and resized above, so what
    // is left here is genuinely gone from the sheet — or is now covered by a
    // real booking and no longer needs a sheet-owned stand-in.
    for (const booking of sheetRecords) {
      if (matchedIds.has(String(booking._id))) continue;
      booking.status = 'cancelled';
      await booking.save();
      const populated = await Booking.findById(booking._id).populate('listing').populate('user', 'name email');
      await writeFullBookingToSheet(populated).catch(() => {});
      results.cancelled++;
    }

    res.json({ ok: true, ...results });
  } catch (err) {
    next(err);
  }
};

// ── POST /api/sync/bookings-inbound ─────────────────────────────────────────
// Called by Apps Script onEdit on the "Bookings" tab — receives one full row.
// If bookingId is present, updates that booking. Otherwise creates a new one
// and returns its generated id so Apps Script can write it back into column A.
export const bookingRowInbound = async (req, res, next) => {
  try {
    const secret = req.headers['x-sync-secret'] || req.body.secret;
    if (secret !== process.env.SHEETS_WEBHOOK_SECRET) {
      res.status(401);
      throw new Error('Invalid sync secret');
    }

    const {
      bookingId,
      roomName,
      guestName,
      email,
      phone,
      checkIn,
      checkOut,
      adults,
      children,
      pets,
      totalPrice,
      status,
      paymentStatus,
    } = req.body;

    const dbRoomName = SHEET_ROOM_TO_LISTING[roomName] || roomName;

    if (bookingId) {
      const booking = await Booking.findById(bookingId).populate('listing');
      if (!booking) {
        res.status(404);
        throw new Error(`Booking ${bookingId} not found`);
      }

      if (checkIn) booking.startDate = new Date(checkIn);
      if (checkOut) booking.endDate = new Date(checkOut);
      if (guestName) booking.contactName = guestName;
      if (email) booking.contactEmail = email;
      if (phone !== undefined) booking.contactPhone = phone;
      if (adults !== undefined && adults !== '') booking.adultGuests = Number(adults);
      if (children !== undefined && children !== '') booking.childGuests = Number(children);
      if (pets !== undefined && pets !== '') booking.pets = Number(pets);
      if (totalPrice !== undefined && totalPrice !== '') booking.totalPrice = Number(totalPrice);
      if (status) booking.status = status;
      if (paymentStatus) booking.paymentStatus = paymentStatus;

      await booking.save();

      const populated = await Booking.findById(booking._id).populate('listing').populate('user', 'name email');
      if (populated.status === 'cancelled') {
        await import('../utils/googleSheets.js').then((m) => m.clearBookingFromSheet(populated).catch(() => {}));
      } else {
        await import('../utils/googleSheets.js').then((m) => m.writeBookingToSheet(populated).catch(() => {}));
      }

      return res.json({ ok: true, bookingId: String(populated._id) });
    }

    // No bookingId — create a new booking from the sheet row
    if (!dbRoomName || !checkIn || !checkOut || !guestName) {
      res.status(400);
      throw new Error('roomName, checkIn, checkOut, and guestName are required to create a booking');
    }

    const listing = await Listing.findOne({
      name: new RegExp(`^${escapeRegex(dbRoomName)}$`, 'i'),
      type: 'room',
    });

    if (!listing) {
      res.status(404);
      throw new Error(`Room listing "${dbRoomName}" not found in database`);
    }

    const startDate = new Date(checkIn);
    const endDate = new Date(checkOut);
    const normalizedAdults = adults !== undefined && adults !== '' ? Number(adults) : 1;
    const normalizedChildren = children !== undefined && children !== '' ? Number(children) : 0;
    const normalizedPets = pets !== undefined && pets !== '' ? Number(pets) : 0;

    let unitPrice, finalTotalPrice, pricingBreakdown;
    if (totalPrice !== undefined && totalPrice !== '' && Number(totalPrice) > 0) {
      finalTotalPrice = Number(totalPrice);
      unitPrice = finalTotalPrice;
      pricingBreakdown = { basePrice: finalTotalPrice, adjustments: [] };
    } else {
      const pricing = await calculateBookingPrice({
        listing,
        bookingType: 'room',
        startDate,
        endDate,
        guests: normalizedAdults + normalizedChildren,
        adultGuests: normalizedAdults,
        childGuests: normalizedChildren,
        pets: normalizedPets,
      });
      unitPrice = pricing.unitPrice;
      finalTotalPrice = pricing.totalPrice;
      pricingBreakdown = { basePrice: pricing.basePrice, adjustments: pricing.adjustments };
    }

    const adminUser = await import('../models/User.js').then((m) =>
      m.default.findOne({ role: 'admin' })
    );

    const newBooking = await Booking.create({
      bookingType: 'room',
      listing: listing._id,
      user: adminUser?._id ?? null,
      startDate,
      endDate,
      guests: normalizedAdults + normalizedChildren,
      adultGuests: normalizedAdults,
      childGuests: normalizedChildren,
      pets: normalizedPets,
      unitPrice,
      totalPrice: finalTotalPrice,
      pricingBreakdown,
      status: status === 'cancelled' ? 'pending' : (status || 'confirmed'),
      paymentStatus: paymentStatus || 'pending',
      paymentMethod: 'manual',
      contactName: guestName,
      contactEmail: email || 'sheet-import@bowline.internal',
      contactPhone: phone || '',
      specialRequests: 'Created via Google Sheet',
    });

    const populated = await Booking.findById(newBooking._id).populate('listing').populate('user', 'name email');
    await import('../utils/googleSheets.js').then((m) => m.writeBookingToSheet(populated).catch(() => {}));

    res.json({ ok: true, bookingId: String(newBooking._id) });
  } catch (err) {
    next(err);
  }
};

// ── GET /api/sync/calendar/:id.ics ──────────────────────────────────────────
// Public iCal feed of a room's busy dates — paste this URL into Airbnb's
// "Import calendar" setting so Airbnb blocks dates booked on our site.
export const getCalendarFeed = async (req, res, next) => {
  try {
    const id = req.params.id.replace(/\.ics$/i, '');
    const listing = await Listing.findById(id);

    if (!listing) {
      res.status(404);
      throw new Error('Listing not found');
    }

    // Airbnb-sourced dates are deliberately left out: Airbnb imports this
    // feed and re-exports whatever it finds as its own "not available"
    // events, so publishing its own reservations back to it creates an echo
    // that reappears here on the next sync under a fresh UID.
    const bookings = await Booking.find({
      listing: listing._id,
      source: { $ne: 'airbnb' },
      status: { $in: ['confirmed', 'blocked'] },
      $or: [{ status: 'blocked' }, { paymentStatus: { $in: ['paid', 'partially_paid'] } }],
    }).select('startDate endDate status _id');

    const events = bookings.map((b) => ({
      uid: `bowline-${b._id}@bowline.internal`,
      start: b.startDate,
      end: b.endDate,
      summary: b.status === 'confirmed' ? 'Reserved' : 'Reserved (pending)',
    }));

    const ics = buildIcsCalendar({ name: `${listing.name} - Bowline`, events });

    res.set('Content-Type', 'text/calendar; charset=utf-8');
    res.send(ics);
  } catch (err) {
    next(err);
  }
};

// ── GET /api/sync/airbnb/cron ───────────────────────────────────────────────
// Called by Vercel Cron on a schedule. Authenticated via the CRON_SECRET env
// var, which Vercel automatically sends as `Authorization: Bearer <secret>`.
export const syncAirbnbCron = async (req, res, next) => {
  try {
    const auth = req.headers.authorization || '';
    if (!process.env.CRON_SECRET || auth !== `Bearer ${process.env.CRON_SECRET}`) {
      res.status(401);
      throw new Error('Invalid cron secret');
    }

    const results = await syncAllAirbnbCalendars();
    res.json({ results });
  } catch (err) {
    next(err);
  }
};

// ── POST /api/sync/airbnb ───────────────────────────────────────────────────
// Admin-triggered manual sync. Body may include { listingId } to sync just
// one room, otherwise syncs every room with an airbnbIcalUrl configured.
export const syncAirbnb = async (req, res, next) => {
  try {
    const { listingId } = req.body;

    if (listingId) {
      const listing = await Listing.findById(listingId);
      if (!listing) {
        res.status(404);
        throw new Error('Listing not found');
      }
      const result = await syncListingFromAirbnb(listing);
      return res.json({ results: [result] });
    }

    const results = await syncAllAirbnbCalendars();
    res.json({ results });
  } catch (err) {
    next(err);
  }
};

// ── GET/PUT /api/sync/airbnb/full-house-url — the property-wide "Full House"
// Airbnb listing's iCal feed isn't tied to any one Listing document, so its
// URL is stored as a standalone AppSetting instead. ───────────────────────
export const getFullHouseAirbnbSetting = async (req, res, next) => {
  try {
    const setting = await AppSetting.findOne({ key: FULL_HOUSE_SETTING_KEY });
    res.json({ icalUrl: setting?.value || '' });
  } catch (err) {
    next(err);
  }
};

export const updateFullHouseAirbnbSetting = async (req, res, next) => {
  try {
    const { icalUrl } = req.body;
    const setting = await AppSetting.findOneAndUpdate(
      { key: FULL_HOUSE_SETTING_KEY },
      { value: String(icalUrl || '').trim() },
      { upsert: true, new: true }
    );
    res.json({ icalUrl: setting.value });
  } catch (err) {
    next(err);
  }
};

// ── POST /api/sync/import-legacy ────────────────────────────────────────────
export const importLegacy = async (req, res, next) => {
  try {
    const dataPath = join(__dirname, '../data/legacy_bookings_2026.json');
    const raw = await readFile(dataPath, 'utf8');
    const legacyBookings = JSON.parse(raw);

    const adminUser = await import('../models/User.js').then((m) =>
      m.default.findOne({ role: 'admin' })
    );
    if (!adminUser) {
      res.status(500);
      throw new Error('No admin user found — run the seed script first.');
    }

    const results = { created: 0, skipped: 0, errors: [] };

    for (const lb of legacyBookings) {
      try {
        const dbName = LEGACY_ROOM_MAP[lb.roomName] || lb.roomName;
        const listing = await Listing.findOne({
          name: new RegExp(`^${escapeRegex(dbName)}$`, 'i'),
          type: 'room',
        });

        if (!listing) {
          results.errors.push(`Room not found: "${lb.roomName}" (tried "${dbName}")`);
          continue;
        }

        const startDate = new Date(lb.startDate);
        const endDate   = new Date(lb.endDate);

        const exists = await Booking.findOne({
          listing:   listing._id,
          startDate,
          endDate,
          status:    { $ne: 'cancelled' },
        });

        if (exists) { results.skipped++; continue; }

        const pricing = await calculateBookingPrice({
          listing,
          bookingType: 'room',
          startDate,
          endDate,
          guests: 1,
        });

        await Booking.create({
          bookingType:  'room',
          listing:      listing._id,
          user:         adminUser._id,
          startDate,
          endDate,
          guests:       1,
          unitPrice:    pricing.unitPrice,
          totalPrice:   pricing.totalPrice,
          pricingBreakdown: { basePrice: pricing.basePrice, adjustments: pricing.adjustments },
          status:       lb.status === 'confirmed' ? 'confirmed' : 'pending',
          paymentStatus: 'pending',
          paymentMethod: 'manual',
          contactName:  lb.guestName,
          contactEmail: 'walkin@bowline.local',
          contactPhone: '0000000000',
          specialRequests: 'Imported from BNS 2026 spreadsheet',
        });

        results.created++;
      } catch (err) {
        results.errors.push(`${lb.roomName} ${lb.startDate}: ${err.message}`);
      }
    }

    res.json({
      message: `Import complete: ${results.created} created, ${results.skipped} already existed`,
      ...results,
      total: legacyBookings.length,
    });
  } catch (err) {
    next(err);
  }
};
