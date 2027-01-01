import { afterEach, describe, expect, it, vi } from 'vitest';
import { CalendarPermissionError, CalendarUnauthorizedError } from '../calendar-auth';
import { CalendarLookupError, CalendarOverlapError, CalendarResolveError, CalendarStaleEventError, findCalendarConflicts, rangesOverlap, resolveCalendarConflict } from '../conflict-service';
import { ResolveConflictSchema } from '../conflict-schema';
import { MeetingProposalSchema } from '../proposal-schema';

const proposal = MeetingProposalSchema.parse({
  summary: 'Họp dự án', startDateTime: '2026-10-12T09:00:00+07:00', endDateTime: '2026-10-12T10:00:00+07:00',
});
const existing = {
  id: 'busy-1', etag: '"v1"', summary: 'Lịch bận', status: 'confirmed',
  start: { dateTime: '2026-10-12T09:30:00+07:00', timeZone: 'Asia/Ho_Chi_Minh' },
  end: { dateTime: '2026-10-12T10:30:00+07:00', timeZone: 'Asia/Ho_Chi_Minh' },
};
const cancel = ResolveConflictSchema.parse({ proposal, eventId: existing.id, etag: existing.etag, action: 'cancel' });
const reschedule = ResolveConflictSchema.parse({ ...cancel, action: 'reschedule', startDateTime: '2026-10-12T11:00:00+07:00', endDateTime: '2026-10-12T12:00:00+07:00' });
const page = (items: unknown[], extra: Record<string, unknown> = {}) => Response.json({ timeZone: 'Asia/Ho_Chi_Minh', items, ...extra });

afterEach(() => vi.unstubAllGlobals());

describe('Blocking calendar overlap lookup', () => {
  it.each([
    ['2026-10-12T08:00:00+07:00', '2026-10-12T09:00:00+07:00', false],
    ['2026-10-12T10:00:00+07:00', '2026-10-12T11:00:00+07:00', false],
    ['2026-10-12T02:00:00Z', '2026-10-12T03:00:00Z', true],
    ['2026-10-12T08:00:00+07:00', '2026-10-12T11:00:00+07:00', true],
    ['2026-10-12T09:30:00+07:00', '2026-10-12T09:30:00+07:00', false],
    ['2026-10-12T09:00:00+07:00', '2026-10-12T09:00:00+07:00', false],
    ['2026-10-12T10:00:00+07:00', '2026-10-12T10:00:00+07:00', false],
    ['2026-10-12T09:30:00+07:00', '2026-10-12T02:30:00Z', false],
  ])('uses exclusive interval boundaries %s / %s', (startDateTime, endDateTime, expected) => {
    expect(rangesOverlap(proposal, { startDateTime, endDateTime })).toBe(expected);
    expect(rangesOverlap({ startDateTime, endDateTime }, proposal)).toBe(expected);
  });

  it('normalizes a blank title without hiding the calendar conflict', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(page([{ ...existing, summary: '   ' }])));

    expect(await findCalendarConflicts('access', proposal)).toMatchObject([
      { id: existing.id, summary: '(Không có tiêu đề)', etag: existing.etag },
    ]);
  });

  it('ignores valid zero-duration timed events without failing conflict lookup', async () => {
    const zeroAtMid = {
      id: 'zero-mid', etag: '"z1"', summary: 'Mốc nhắc việc', status: 'confirmed',
      endTimeUnspecified: true,
      start: { dateTime: '2026-10-12T09:30:00+07:00', timeZone: 'Asia/Ho_Chi_Minh' },
      end: { dateTime: '2026-10-12T09:30:00+07:00', timeZone: 'Asia/Ho_Chi_Minh' },
    };
    const zeroDifferentOffset = {
      ...zeroAtMid, id: 'zero-utc', etag: '"z2"', endTimeUnspecified: undefined,
      end: { dateTime: '2026-10-12T02:30:00Z' },
    };
    const zeroBoundary = {
      ...zeroAtMid, id: 'zero-start', etag: '"z3"',
      start: { dateTime: proposal.startDateTime }, end: { dateTime: proposal.startDateTime },
    };
    const zeroOmittedEnd = {
      id: 'zero-omitted-end', etag: '"z4"', summary: 'Không có end', status: 'confirmed',
      endTimeUnspecified: true,
      start: { dateTime: '2026-10-12T09:45:00+07:00' },
    };
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(page([zeroAtMid, zeroDifferentOffset, zeroBoundary, zeroOmittedEnd]))
      .mockResolvedValueOnce(page([zeroAtMid, existing])));

    expect(await findCalendarConflicts('access', proposal)).toEqual([]);
    expect((await findCalendarConflicts('access', proposal)).map((event) => event.id)).toEqual(['busy-1']);
  });

  it('ignores non-blocking events with empty or omitted end and normalizes blocking timed end: {}', async () => {
    const nonBlockingEmptyEnds = [
      {
        id: 'free-empty-end', etag: '"n1"', summary: 'Free reminder', status: 'confirmed',
        transparency: 'transparent',
        start: { dateTime: '2026-10-12T09:15:00+07:00' },
        end: {},
      },
      {
        id: 'cancelled-empty-end', etag: '"n2"', summary: 'Cancelled', status: 'cancelled',
        start: { dateTime: '2026-10-12T09:20:00+07:00' },
        end: {},
      },
      {
        id: 'declined-empty-end', etag: '"n3"', summary: 'Declined', status: 'confirmed',
        attendees: [{ self: true, responseStatus: 'declined' }],
        start: { dateTime: '2026-10-12T09:25:00+07:00' },
        end: {},
      },
      {
        id: 'free-allday-omitted', etag: '"n4"', summary: 'Free all day', status: 'confirmed',
        transparency: 'transparent',
        start: { date: '2026-10-12' },
      },
      {
        id: 'free-timed-omitted', etag: '"n5"', summary: 'Free timed omitted', status: 'confirmed',
        transparency: 'transparent',
        start: { dateTime: '2026-10-12T09:10:00+07:00' },
      },
    ];
    const blockingTimedEmptyEnds = [
      {
        id: 'timed-empty-end', etag: '"t1"', summary: 'Mốc không có giờ kết thúc', status: 'confirmed',
        start: { dateTime: '2026-10-12T09:30:00+07:00' },
        end: {},
      },
      {
        id: 'timed-unspecified-empty-end', etag: '"t2"', summary: 'Mốc unspecified', status: 'confirmed',
        endTimeUnspecified: true,
        start: { dateTime: '2026-10-12T09:35:00+07:00' },
        end: {},
      },
      {
        id: 'timed-tz-only-end', etag: '"t3"', summary: 'Mốc tz-only end', status: 'confirmed',
        start: { dateTime: '2026-10-12T09:40:00+07:00' },
        end: { timeZone: 'Asia/Ho_Chi_Minh' },
      },
    ];

    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(page([...nonBlockingEmptyEnds, ...blockingTimedEmptyEnds]))
      .mockResolvedValueOnce(page([...nonBlockingEmptyEnds, ...blockingTimedEmptyEnds, existing])));

    expect(await findCalendarConflicts('access', proposal)).toEqual([]);
    expect((await findCalendarConflicts('access', proposal)).map((event) => event.id)).toEqual(['busy-1']);
  });

  it('paginates every page and excludes cancelled, free, declined, boundary and own events', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(page([
      { id: 'deleted', status: 'cancelled' },
      { ...existing, id: 'free', transparency: 'transparent' },
      { ...existing, id: 'declined', attendees: [{ self: true, responseStatus: 'declined' }] },
      { ...existing, id: 'own' },
      { ...existing, id: 'adjacent', start: { dateTime: proposal.endDateTime }, end: { dateTime: '2026-10-12T11:00:00+07:00' } },
    ], { nextPageToken: 'page/2' })).mockResolvedValueOnce(page([
      existing, { ...existing, id: 'other-declined', attendees: [{ self: false, responseStatus: 'declined' }] },
    ]));
    vi.stubGlobal('fetch', fetchMock);
    const conflicts = await findCalendarConflicts('access', proposal, ['own']);
    expect(conflicts.map((event) => event.id)).toEqual(['busy-1', 'other-declined']);
    expect(conflicts[0]).toEqual({ id: existing.id, summary: existing.summary, start: existing.start.dateTime, end: existing.end.dateTime, etag: existing.etag, timeZone: 'Asia/Ho_Chi_Minh', isAllDay: false });
    const url = new URL(fetchMock.mock.calls[1][0]);
    expect(url.pathname).toBe('/calendar/v3/calendars/primary/events');
    expect(url.searchParams.get('pageToken')).toBe('page/2');
    expect(url.searchParams.get('singleEvents')).toBe('true');
    expect(url.searchParams.get('timeMin')).toBe(proposal.startDateTime);
  });

  it.each([
    ['Asia/Ho_Chi_Minh', '2026-10-12', '2026-10-13', '2026-10-11T17:00:00.000Z', '2026-10-12T17:00:00.000Z'],
    ['America/New_York', '2026-03-08', '2026-03-09', '2026-03-08T05:00:00.000Z', '2026-03-09T04:00:00.000Z'],
  ])('expands all-day dates in calendar timezone including DST %s', async (timeZone, start, end, expectedStart, expectedEnd) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(page([{ ...existing, start: { date: start }, end: { date: end } }], { timeZone })));
    const conflicts = await findCalendarConflicts('access', { startDateTime: expectedStart, endDateTime: expectedEnd });
    expect(conflicts[0]).toMatchObject({ start: expectedStart, end: expectedEnd, timeZone, isAllDay: true });
  });

  it.each([
    ['omitted end with endTimeUnspecified', 'Asia/Ho_Chi_Minh', '2026-10-12', { endTimeUnspecified: true }, '2026-10-11T17:00:00.000Z', '2026-10-12T17:00:00.000Z'],
    ['omitted end without flag', 'Asia/Ho_Chi_Minh', '2026-10-12', {}, '2026-10-11T17:00:00.000Z', '2026-10-12T17:00:00.000Z'],
    ['empty end object', 'Asia/Ho_Chi_Minh', '2026-10-12', { end: {} }, '2026-10-11T17:00:00.000Z', '2026-10-12T17:00:00.000Z'],
    ['DST spring-forward day', 'America/New_York', '2026-03-08', { endTimeUnspecified: true }, '2026-03-08T05:00:00.000Z', '2026-03-09T04:00:00.000Z'],
    ['year boundary', 'Asia/Ho_Chi_Minh', '2026-12-31', { end: {} }, '2026-12-30T17:00:00.000Z', '2026-12-31T17:00:00.000Z'],
  ])('treats blocking all-day event with %s as 1 full day in %s', async (_label, timeZone, date, extra, expectedStart, expectedEnd) => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(page([{ id: 'allday-1', etag: '"a1"', summary: 'Nghỉ lễ', status: 'confirmed', start: { date }, ...extra }], { timeZone }))
      .mockResolvedValueOnce(page([{ id: 'allday-1', etag: '"a1"', summary: 'Nghỉ lễ', status: 'confirmed', start: { date }, ...extra }], { timeZone })));

    const overlapRange = date === '2026-12-31'
      ? { startDateTime: '2026-12-31T09:00:00+07:00', endDateTime: '2026-12-31T10:00:00+07:00' }
      : { startDateTime: expectedStart, endDateTime: expectedEnd };
    const conflicts = await findCalendarConflicts('access', overlapRange);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({ id: 'allday-1', start: expectedStart, end: expectedEnd, timeZone, isAllDay: true });

    const nextDayStart = new Date(Date.parse(expectedEnd)).toISOString();
    const nextDayEnd = new Date(Date.parse(expectedEnd) + 3600000).toISOString();
    expect(await findCalendarConflicts('access', { startDateTime: nextDayStart, endDateTime: nextDayEnd })).toEqual([]);
  });

  it.each([
    {},
    { timeZone: 'Asia/Ho_Chi_Minh', items: 'bad' },
    { timeZone: 'bad-zone', items: [] },
    { timeZone: 'Asia/Ho_Chi_Minh', items: [{ ...existing, etag: undefined }] },
    { timeZone: 'Asia/Ho_Chi_Minh', items: [{ ...existing, start: { dateTime: '2026-10-12T09:30:00+07:00' }, end: { dateTime: '2026-10-12T09:30:00+07:00' }, etag: undefined }] },
    { timeZone: 'Asia/Ho_Chi_Minh', items: [{ ...existing, end: { dateTime: '2026-10-12T09:00:00+07:00' } }] },
    { timeZone: 'Asia/Ho_Chi_Minh', items: [{ ...existing, start: { dateTime: '2026-10-12T09:30:00+07:00' }, end: undefined }] },
    { timeZone: 'Asia/Ho_Chi_Minh', items: [{ ...existing, start: { date: '2026-10-12' }, end: { date: '2026-10-12' } }] },
    { timeZone: 'Asia/Ho_Chi_Minh', items: [{ ...existing, start: { date: '2026-10-13' }, end: { date: '2026-10-12' } }] },
    { timeZone: 'Asia/Ho_Chi_Minh', items: [{ ...existing, end: { dateTime: 'not-a-date' } }] },
    { timeZone: 'Asia/Ho_Chi_Minh', items: [{ ...existing, end: { date: '2026-10-13' } }] },
    { timeZone: 'Asia/Ho_Chi_Minh', items: [{ ...existing, start: {} }] },
    { timeZone: 'Asia/Ho_Chi_Minh', items: [{ ...existing, end: { date: '2026-10-13', dateTime: '2026-10-12T10:30:00+07:00' } }] },
    { timeZone: 'Asia/Ho_Chi_Minh', items: [{ ...existing, start: { dateTime: '2026-10-12T09:30:00+07:00' }, end: {}, etag: undefined }] },
    { timeZone: 'Asia/Ho_Chi_Minh', items: [], error: { message: 'private diagnostic' } },
  ])('fails closed on invalid provider results %j', async (data) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(data)));
    await expect(findCalendarConflicts('access', proposal)).rejects.toBeInstanceOf(CalendarLookupError);
  });

  it('fails closed on provider failure after a successful page', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(page([], { nextPageToken: 'second' })).mockResolvedValueOnce(Response.json({ error: { message: 'private' } }, { status: 503 })));
    await expect(findCalendarConflicts('access', proposal)).rejects.toBeInstanceOf(CalendarLookupError);
  });

  it('fails closed when the pagination safety cap is reached', async () => {
    let nextPage = 0;
    const fetchMock = vi.fn().mockImplementation(async () => page([], { nextPageToken: `page-${++nextPage}` }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(findCalendarConflicts('access', proposal)).rejects.toBeInstanceOf(CalendarLookupError);
    expect(fetchMock).toHaveBeenCalledTimes(100);
  });

  it('rejects repeated pagination tokens rather than returning incomplete results or looping', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => page([], { nextPageToken: 'loop' }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(findCalendarConflicts('access', proposal)).rejects.toBeInstanceOf(CalendarLookupError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('throws CalendarUnauthorizedError when Google returns HTTP 401 on first or subsequent pages', async () => {
    const unauthorized = () => Response.json({ error: { message: 'Invalid Credentials' } }, { status: 401 });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(unauthorized()));
    await expect(findCalendarConflicts('access', proposal)).rejects.toBeInstanceOf(CalendarUnauthorizedError);

    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(page([], { nextPageToken: 'p2' })).mockResolvedValueOnce(unauthorized()));
    await expect(findCalendarConflicts('access', proposal)).rejects.toBeInstanceOf(CalendarUnauthorizedError);
  });

  it('throws CalendarPermissionError on HTTP 403 insufficientPermissions/authError and CalendarLookupError on 403 rateLimitExceeded', async () => {
    const permission403 = (reason: string) => Response.json({
      error: { code: 403, errors: [{ domain: 'global', reason, message: 'Forbidden' }] },
    }, { status: 403 });
    const rate403 = (reason: string) => Response.json({
      error: { code: 403, errors: [{ domain: 'usageLimits', reason, message: 'Rate Limit' }] },
    }, { status: 403 });

    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(permission403('insufficientPermissions')));
    const firstPageErr = await findCalendarConflicts('access', proposal).catch((e: unknown) => e);
    expect(firstPageErr).toBeInstanceOf(CalendarPermissionError);
    expect(firstPageErr).toMatchObject({
      name: 'CalendarPermissionError',
      code: 'google_calendar_permission_required',
      status: 403,
    });

    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(page([], { nextPageToken: 'p2' })).mockResolvedValueOnce(permission403('authError')));
    await expect(findCalendarConflicts('access', proposal)).rejects.toMatchObject({
      name: 'CalendarPermissionError',
      code: 'google_calendar_permission_required',
      status: 403,
    });

    for (const reason of ['rateLimitExceeded', 'userRateLimitExceeded']) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(rate403(reason)));
      await expect(findCalendarConflicts('access', proposal)).rejects.toBeInstanceOf(CalendarLookupError);
    }
  });
});

describe('Conditional conflict resolution', () => {
  it('GETs actual event and deletes with If-Match and guest updates, never creating an event', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json(existing)).mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    await resolveCalendarConflict('access', cancel);
    expect(fetchMock.mock.calls[0][1]?.method).toBeUndefined();
    expect(fetchMock.mock.calls[1][0]).toContain('/events/busy-1?sendUpdates=all');
    expect(fetchMock.mock.calls[1][1]).toMatchObject({ method: 'DELETE', headers: { 'If-Match': '"v1"' } });
    expect(fetchMock.mock.calls).toHaveLength(2);
  });

  it.each([
    { ...existing, etag: '"v2"' },
    { ...existing, transparency: 'transparent' },
    { ...existing, attendees: [{ self: true, responseStatus: 'declined' }] },
    { ...existing, start: { dateTime: proposal.endDateTime }, end: { dateTime: '2026-10-12T11:00:00+07:00' } },
    { ...existing, start: { dateTime: '2026-10-12T09:30:00+07:00' }, end: { dateTime: '2026-10-12T09:30:00+07:00' } },
    { ...existing, transparency: 'transparent', end: {} },
    { ...existing, start: { dateTime: '2026-10-12T09:30:00+07:00' }, end: {} },
  ])('does not mutate stale or nonconflicting selection %j', async (event) => {
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json(event));
    vi.stubGlobal('fetch', fetchMock);
    await expect(resolveCalendarConflict('access', cancel)).rejects.toBeInstanceOf(CalendarStaleEventError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('propagates conditional write races as stale rather than success', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(existing)).mockResolvedValueOnce(Response.json({}, { status: 412 })));
    await expect(resolveCalendarConflict('access', cancel)).rejects.toBeInstanceOf(CalendarStaleEventError);
  });

  it('PATCHes only times, excluding the selected occurrence from its own collision check', async () => {
    const moved = { ...existing, start: { dateTime: reschedule.startDateTime }, end: { dateTime: reschedule.endDateTime }, etag: '"v2"' };
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json({ ...existing, recurringEventId: 'series-1' }))
      .mockResolvedValueOnce(page([moved])).mockResolvedValueOnce(Response.json(moved));
    vi.stubGlobal('fetch', fetchMock);
    await resolveCalendarConflict('access', reschedule);
    const mutation = fetchMock.mock.calls[2][1];
    expect(mutation).toMatchObject({ method: 'PATCH', headers: { 'If-Match': existing.etag } });
    expect(JSON.parse(String(mutation.body))).toEqual({
      start: { dateTime: reschedule.startDateTime, timeZone: 'Asia/Ho_Chi_Minh', date: null },
      end: { dateTime: reschedule.endDateTime, timeZone: 'Asia/Ho_Chi_Minh', date: null },
    });
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  });

  it('converts a selected all-day occurrence to timed only with explicit dates', async () => {
    const moved = { ...existing, etag: '"v2"', start: { dateTime: reschedule.startDateTime }, end: { dateTime: reschedule.endDateTime } };
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json({ ...existing, start: { date: '2026-10-12' }, end: { date: '2026-10-13' } }))
      .mockResolvedValueOnce(page([{ ...existing, start: { date: '2026-10-12' }, end: { date: '2026-10-13' } }]))
      .mockResolvedValueOnce(page([])).mockResolvedValueOnce(Response.json(moved));
    vi.stubGlobal('fetch', fetchMock);
    await resolveCalendarConflict('access', reschedule);
    expect(fetchMock.mock.calls[1][0]).toContain('/calendars/primary/events?');
    expect(JSON.parse(String(fetchMock.mock.calls[3][1]?.body)).start).toEqual({ date: null, dateTime: reschedule.startDateTime, timeZone: 'Asia/Ho_Chi_Minh' });
  });

  it('preserves offset-only timed event timezone instead of assigning a different zone', async () => {
    const noZone = { ...existing, start: { dateTime: existing.start.dateTime }, end: { dateTime: existing.end.dateTime } };
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json(noZone)).mockResolvedValueOnce(page([]))
      .mockResolvedValueOnce(Response.json({ ...noZone, start: { dateTime: reschedule.startDateTime }, end: { dateTime: reschedule.endDateTime } }));
    vi.stubGlobal('fetch', fetchMock);
    await resolveCalendarConflict('access', reschedule);
    const body = JSON.parse(String(fetchMock.mock.calls[2][1]?.body));
    expect(body.start.timeZone).toBeUndefined();
    expect(body.end.timeZone).toBeUndefined();
  });

  it('fails closed before mutation when replacement collision lookup fails', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json(existing)).mockResolvedValueOnce(Response.json({ error: { message: 'private' } }, { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(resolveCalendarConflict('access', reschedule)).rejects.toBeInstanceOf(CalendarLookupError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each(['cancel', 'reschedule'] as const)('forbids %s on a recurring master', async (action) => {
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json({ ...existing, recurrence: ['RRULE:FREQ=DAILY'] }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(resolveCalendarConflict('access', { ...reschedule, action })).rejects.toBeInstanceOf(CalendarResolveError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refuses a replacement time that overlaps the pending proposal', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json(existing));
    vi.stubGlobal('fetch', fetchMock);
    await expect(resolveCalendarConflict('access', { ...reschedule, startDateTime: proposal.startDateTime, endDateTime: proposal.endDateTime })).rejects.toBeInstanceOf(CalendarOverlapError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refuses a replacement time overlapping another blocking event', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json(existing)).mockResolvedValueOnce(page([
      { ...existing, id: 'another', start: { dateTime: reschedule.startDateTime }, end: { dateTime: reschedule.endDateTime } },
    ]));
    vi.stubGlobal('fetch', fetchMock);
    await expect(resolveCalendarConflict('access', reschedule)).rejects.toBeInstanceOf(CalendarOverlapError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('allows rescheduling across a zero-duration event in the replacement slot', async () => {
    const moved = { ...existing, start: { dateTime: reschedule.startDateTime }, end: { dateTime: reschedule.endDateTime }, etag: '"v2"' };
    const zeroInReplacement = {
      id: 'zero-replacement', etag: '"z1"', summary: 'Deadline', status: 'confirmed', endTimeUnspecified: true,
      start: { dateTime: '2026-10-12T11:30:00+07:00' }, end: { dateTime: '2026-10-12T11:30:00+07:00' },
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json(existing))
      .mockResolvedValueOnce(page([zeroInReplacement]))
      .mockResolvedValueOnce(Response.json(moved));
    vi.stubGlobal('fetch', fetchMock);
    await resolveCalendarConflict('access', reschedule);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[2][1]?.method).toBe('PATCH');
  });

  it('allows rescheduling across transparent and blocking timed events with end: {}', async () => {
    const moved = { ...existing, start: { dateTime: reschedule.startDateTime }, end: { dateTime: reschedule.endDateTime }, etag: '"v2"' };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json(existing))
      .mockResolvedValueOnce(page([
        { id: 'free-empty', etag: '"f1"', transparency: 'transparent', start: { dateTime: '2026-10-12T11:15:00+07:00' }, end: {} },
        { id: 'timed-empty', etag: '"t1"', status: 'confirmed', start: { dateTime: '2026-10-12T11:30:00+07:00' }, end: {} },
      ]))
      .mockResolvedValueOnce(Response.json(moved));
    vi.stubGlobal('fetch', fetchMock);
    await resolveCalendarConflict('access', reschedule);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[2][1]?.method).toBe('PATCH');
  });

  it.each([
    { id: 'allday-omitted', etag: '"a1"', summary: 'Nghỉ lễ', status: 'confirmed', endTimeUnspecified: true, start: { date: '2026-10-12' } },
    { id: 'allday-empty-end', etag: '"a2"', summary: 'Nghỉ lễ', status: 'confirmed', start: { date: '2026-10-12' }, end: {} },
  ])('refuses rescheduling into a blocking all-day event %j', async (allDayEvent) => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json(existing))
      .mockResolvedValueOnce(page([allDayEvent]));
    vi.stubGlobal('fetch', fetchMock);
    await expect(resolveCalendarConflict('access', reschedule)).rejects.toBeInstanceOf(CalendarOverlapError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    { id: 'busy-1', etag: '"v1"', summary: 'Nghỉ lễ', status: 'confirmed', endTimeUnspecified: true, start: { date: '2026-10-12' } },
    { id: 'busy-1', etag: '"v1"', summary: 'Nghỉ lễ', status: 'confirmed', start: { date: '2026-10-12' }, end: {} },
  ])('cancels and reschedules a blocking all-day conflict with omitted or empty end %j', async (allDayConflict) => {
    const cancelMock = vi.fn()
      .mockResolvedValueOnce(Response.json(allDayConflict))
      .mockResolvedValueOnce(page([allDayConflict]))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', cancelMock);
    await resolveCalendarConflict('access', cancel);
    expect(cancelMock).toHaveBeenCalledTimes(3);
    expect(cancelMock.mock.calls[2][1]).toMatchObject({ method: 'DELETE', headers: { 'If-Match': allDayConflict.etag } });

    const moved = { ...allDayConflict, etag: '"v2"', start: { dateTime: '2026-10-13T11:00:00+07:00' }, end: { dateTime: '2026-10-13T12:00:00+07:00' } };
    const rescheduleMock = vi.fn()
      .mockResolvedValueOnce(Response.json(allDayConflict))
      .mockResolvedValueOnce(page([allDayConflict]))
      .mockResolvedValueOnce(page([]))
      .mockResolvedValueOnce(Response.json(moved));
    vi.stubGlobal('fetch', rescheduleMock);
    await resolveCalendarConflict('access', {
      ...reschedule,
      startDateTime: '2026-10-13T11:00:00+07:00',
      endDateTime: '2026-10-13T12:00:00+07:00',
    });
    expect(rescheduleMock).toHaveBeenCalledTimes(4);
    expect(rescheduleMock.mock.calls[3][1]).toMatchObject({ method: 'PATCH', headers: { 'If-Match': allDayConflict.etag } });
  });

  it.each([
    { startDateTime: undefined }, { endDateTime: undefined },
    { startDateTime: '2026-10-12T11:00:00' }, { startDateTime: '2026-02-30T11:00:00+07:00' },
    { endDateTime: reschedule.startDateTime }, { etag: '*' }, { eventId: '../other' },
  ])('validates mutation inputs %j', (change) => {
    expect(ResolveConflictSchema.safeParse({ ...reschedule, ...change }).success).toBe(false);
  });

  it('throws CalendarUnauthorizedError on HTTP 401 before or at DELETE/PATCH mutation', async () => {
    const unauthorized = () => Response.json({ error: { message: 'Invalid Credentials' } }, { status: 401 });

    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(unauthorized()));
    await expect(resolveCalendarConflict('access', cancel)).rejects.toBeInstanceOf(CalendarUnauthorizedError);

    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(existing)).mockResolvedValueOnce(unauthorized()));
    await expect(resolveCalendarConflict('access', reschedule)).rejects.toBeInstanceOf(CalendarUnauthorizedError);

    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(existing)).mockResolvedValueOnce(unauthorized()));
    await expect(resolveCalendarConflict('access', cancel)).rejects.toBeInstanceOf(CalendarUnauthorizedError);
  });

  it('throws CalendarPermissionError on HTTP 403 insufficientPermissions at GET, collision lookup, or DELETE/PATCH, but CalendarLookupError on rateLimitExceeded', async () => {
    const permission403 = () => Response.json({
      error: { code: 403, errors: [{ domain: 'global', reason: 'insufficientPermissions', message: 'Forbidden' }] },
    }, { status: 403 });
    const rate403 = () => Response.json({
      error: { code: 403, errors: [{ domain: 'usageLimits', reason: 'rateLimitExceeded', message: 'Rate Limit' }] },
    }, { status: 403 });

    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(permission403()));
    await expect(resolveCalendarConflict('access', cancel)).rejects.toMatchObject({
      name: 'CalendarPermissionError',
      code: 'google_calendar_permission_required',
      status: 403,
    });

    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(existing)).mockResolvedValueOnce(permission403()));
    await expect(resolveCalendarConflict('access', reschedule)).rejects.toMatchObject({
      name: 'CalendarPermissionError',
      code: 'google_calendar_permission_required',
      status: 403,
    });

    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(existing)).mockResolvedValueOnce(permission403()));
    await expect(resolveCalendarConflict('access', cancel)).rejects.toMatchObject({
      name: 'CalendarPermissionError',
      code: 'google_calendar_permission_required',
      status: 403,
    });

    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(existing)).mockResolvedValueOnce(rate403()));
    await expect(resolveCalendarConflict('access', cancel)).rejects.toBeInstanceOf(CalendarLookupError);
  });
});
