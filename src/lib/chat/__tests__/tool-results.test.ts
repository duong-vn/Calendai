import { describe, expect, it } from 'vitest';
import { parseUpcomingEventsResult } from '../tool-results';

const start = '2026-10-12T09:00:00+07:00';
const namedEvent = { id: 'named', summary: 'Họp dự án', start };

describe('parseUpcomingEventsResult', () => {
  it.each(['', ' \t\n '])('keeps valid saved chat events alongside a blank title %j', (summary) => {
    expect(parseUpcomingEventsResult({
      success: true,
      mode: 'google',
      events: [namedEvent, { id: 'blank', summary, start }],
    })).toMatchObject({
      status: 'ok',
      events: [namedEvent, { id: 'blank', summary: '(Không có tiêu đề)', start }],
    });
  });

  it.each([undefined, 42])('still rejects a non-string saved event title %j', (summary) => {
    expect(parseUpcomingEventsResult({
      success: true,
      events: [namedEvent, { id: 'invalid', summary, start }],
    })).toEqual({ status: 'invalid' });
  });
});
