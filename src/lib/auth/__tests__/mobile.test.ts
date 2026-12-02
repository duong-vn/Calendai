// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as exchange } from '@/app/api/auth/mobile/exchange/route';
import { POST as refresh } from '@/app/api/auth/mobile/refresh/route';
import { GET as status } from '@/app/api/auth/google/status/route';
import { POST as logout } from '@/app/api/auth/google/logout/route';
import { POST as calendarConfirm } from '@/app/api/calendar/confirm/route';
import { POST as calendarConflicts } from '@/app/api/calendar/conflicts/route';
import { POST as calendarResolve } from '@/app/api/calendar/resolve/route';
import { GET as calendarUpcoming } from '@/app/api/calendar/upcoming/route';
import { AuthError, authErrorResponse, getServerSession, getValidAccessToken, setServerSession } from '../server-session';
import { GoogleOAuthError } from '../google-oauth';
import { mobileSessionResponse } from '../mobile';
import {
  decryptMobileSession,
  decryptSession,
  encryptMobileSession,
  encryptSession,
  SESSION_COOKIE_NAME,
  SESSION_EXPIRATION_SECONDS,
} from '../session';
import { DEVELOPMENT_SESSION_KEY, EnvSchema } from '../../env';
import type { MobileSessionData, SessionData } from '../types';

const cookieMocks = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), delete: vi.fn() }));
vi.mock('next/headers', () => ({ cookies: vi.fn(async () => cookieMocks) }));

const key = 'test-key-1234567890-abcdefghijklmnopqrstuvwxyz';
const scope = 'https://www.googleapis.com/auth/calendar.events';

function sampleSession(): MobileSessionData {
  const now = Date.now();
  return {
    kind: 'mobile', createdAt: now, expiresAt: now + SESSION_EXPIRATION_SECONDS * 1000,
    user: { id: 'google-user', email: 'user@example.com', name: 'Người dùng' },
    tokens: { accessToken: 'google-access', refreshToken: 'google-refresh', tokenType: 'Bearer', expiresAt: now + 3600000, scope },
  };
}

async function bearerRequest(path: string, session = sampleSession(), method = 'POST') {
  return new Request(`https://app.example.com${path}`, {
    method, headers: { Authorization: `Bearer ${await encryptMobileSession(session, key)}` },
  });
}

function exchangeRequest(body: unknown) {
  return new Request('https://app.example.com/api/auth/mobile/exchange', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
}

function googleGrant(access = 'google-access') {
  return { access_token: access, refresh_token: 'google-refresh', token_type: 'Bearer', expires_in: 3600, scope };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('AI_API_KEY', 'test-ai-key');
  vi.stubEnv('AI_MODEL', 'test-model');
  vi.stubEnv('GOOGLE_CLIENT_ID', 'web-client');
  vi.stubEnv('GOOGLE_CLIENT_SECRET', 'server-key');
  vi.stubEnv('SESSION_SECRET', key);
  cookieMocks.get.mockReturnValue(undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('Request-aware auth resolver', () => {
  it('preserves web cookies and prefers valid mobile Bearer without touching cookies', async () => {
    const { kind: _kind, expiresAt: _expiry, ...web } = sampleSession();
    cookieMocks.get.mockReturnValue({ value: await encryptSession(web, key) });
    expect(await getServerSession()).toEqual(web);
    cookieMocks.get.mockClear();
    const mobile = sampleSession();
    expect(await getServerSession(await bearerRequest('/api/auth/google/status', mobile, 'GET'))).toEqual(mobile);
    expect(cookieMocks.get).not.toHaveBeenCalled();
  });

  it.each(['Bearer invalid', '', 'Basic YWJj', 'Bearer one two'])('fails closed for explicit invalid Authorization %s', async (value) => {
    cookieMocks.get.mockReturnValue({ value: await encryptSession({ ...sampleSession(), kind: undefined }, key) });
    const request = new Request('https://app.example.com/api', { headers: { Authorization: value } });
    await expect(getServerSession(request)).rejects.toBeInstanceOf(AuthError);
    expect(cookieMocks.get).not.toHaveBeenCalled();
  });

  it('resolves valid web cookie and mobile Bearer sessions when AI env vars are missing while preserving denials', async () => {
    vi.stubEnv('AI_API_KEY', '');
    vi.stubEnv('AI_MODEL', '');
    vi.stubEnv('OPENROUTER_API_KEY', '');
    vi.stubEnv('OPENROUTER_MODEL', '');

    const { kind: _kind, expiresAt: _expiry, ...web } = sampleSession();
    cookieMocks.get.mockReturnValue({ value: await encryptSession(web, key) });
    expect(await getServerSession()).toEqual(web);

    const mobile = sampleSession();
    expect(await getServerSession(await bearerRequest('/api/models', mobile, 'GET'))).toEqual(mobile);

    await expect(
      getServerSession(new Request('https://app.example.com/api/models', { headers: { Authorization: 'Bearer invalid' } }))
    ).rejects.toBeInstanceOf(AuthError);

    cookieMocks.get.mockReturnValue({ value: 'tampered.cookie.token.data.here' });
    expect(await getServerSession()).toBeNull();
  });

  it('persists sessions, handles mobile exchange/refresh, and serves Auth & Calendar routes (including web token refresh) without AI env vars', async () => {
    vi.stubEnv('AI_API_KEY', '');
    vi.stubEnv('AI_MODEL', '');
    vi.stubEnv('OPENROUTER_API_KEY', '');
    vi.stubEnv('OPENROUTER_MODEL', '');

    const mobile = sampleSession();
    const web: SessionData = { user: mobile.user, tokens: { ...mobile.tokens }, createdAt: mobile.createdAt };

    // 1. setServerSession and mobileSessionResponse succeed without AI env vars
    await setServerSession(web);
    expect(cookieMocks.set).toHaveBeenCalledOnce();
    expect(cookieMocks.set.mock.calls[0][0]).toBe(SESSION_COOKIE_NAME);
    expect(await decryptSession(cookieMocks.set.mock.calls[0][1], key)).toEqual(web);

    const mobileRes = await mobileSessionResponse(mobile);
    expect(mobileRes.status).toBe(200);
    expect(mobileRes.headers.get('Cache-Control')).toBe('no-store');
    const mobilePayload = await mobileRes.json();
    expect(await decryptMobileSession(mobilePayload.session, key)).toEqual(mobile);

    // 2. Mobile OAuth exchange & refresh succeed without AI env vars
    vi.stubGlobal(
      'fetch',
      vi.fn()
        .mockResolvedValueOnce(Response.json(googleGrant('exchanged-access')))
        .mockResolvedValueOnce(
          Response.json({ id: 'google-user', email: 'user@example.com', name: 'Người dùng', verified_email: true })
        )
    );
    const exchangeRes = await exchange(exchangeRequest({ code: 'native-sdk-code' }));
    expect(exchangeRes.status).toBe(200);
    const exchangeJson = await exchangeRes.json();
    expect(await decryptMobileSession(exchangeJson.session, key)).toMatchObject({
      kind: 'mobile',
      tokens: { accessToken: 'exchanged-access' },
    });

    const staleMobile = sampleSession();
    staleMobile.tokens.expiresAt = Date.now() - 1000;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(googleGrant('refreshed-mobile-access'))));
    const refreshRes = await refresh(await bearerRequest('/api/auth/mobile/refresh', staleMobile));
    expect(refreshRes.status).toBe(200);
    const refreshJson = await refreshRes.json();
    expect(await decryptMobileSession(refreshJson.session, key)).toMatchObject({
      kind: 'mobile',
      tokens: { accessToken: 'refreshed-mobile-access' },
    });

    // 3. Auth status & logout succeed for web cookie and mobile Bearer without AI env vars
    cookieMocks.get.mockReturnValue({ value: await encryptSession(web, key) });
    const webStatusRes = await status(new Request('https://calendai.tduong.online/api/auth/google/status'));
    expect(webStatusRes.status).toBe(200);
    expect(await webStatusRes.json()).toMatchObject({ authenticated: true, user: web.user });

    const mobileStatusRes = await status(await bearerRequest('/api/auth/google/status', mobile, 'GET'));
    expect(mobileStatusRes.status).toBe(200);
    expect(await mobileStatusRes.json()).toMatchObject({ authenticated: true, user: mobile.user });

    const bearerLogoutRes = await logout(await bearerRequest('/api/auth/google/logout', mobile));
    expect(bearerLogoutRes.status).toBe(200);

    // 4. All 4 Calendar routes work without AI env vars, including web token refresh calling setServerSession
    const proposalBody = {
      proposalId: 'prop-no-ai-env',
      summary: 'Họp không cần AI env',
      startDateTime: '2026-10-12T09:00:00+07:00',
      endDateTime: '2026-10-12T10:00:00+07:00',
      createMeet: false,
    };
    const conflictEvent = {
      id: 'busy-no-ai',
      etag: '"v1"',
      summary: 'Lịch bận',
      status: 'confirmed',
      start: { dateTime: proposalBody.startDateTime },
      end: { dateTime: proposalBody.endDateTime },
    };

    const expiredWeb: SessionData = {
      user: mobile.user,
      tokens: { ...mobile.tokens, expiresAt: Date.now() - 1000 },
      createdAt: mobile.createdAt,
    };
    cookieMocks.get.mockReturnValue({ value: await encryptSession(expiredWeb, key) });
    cookieMocks.set.mockClear();

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes('oauth2.googleapis.com/token')) {
          return Response.json(googleGrant('refreshed-web-access'));
        }
        if (init?.method === 'DELETE') {
          return new Response(null, { status: 204 });
        }
        if (init?.method === 'POST') {
          return Response.json({ ...JSON.parse(String(init.body)), id: 'created-no-ai' });
        }
        if (url.includes('/events/busy-no-ai')) {
          return Response.json(conflictEvent);
        }
        if (!url.includes('?')) {
          return Response.json({}, { status: 404 });
        }
        return Response.json({ timeZone: 'Asia/Ho_Chi_Minh', items: [] });
      })
    );

    expect((await calendarUpcoming(new Request('https://calendai.tduong.online/api/calendar/upcoming'))).status).toBe(200);
    expect(cookieMocks.set).toHaveBeenCalledOnce();

    expect(
      (
        await calendarConflicts(
          new Request('https://calendai.tduong.online/api/calendar/conflicts', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(proposalBody),
          })
        )
      ).status
    ).toBe(200);

    expect(
      (
        await calendarConfirm(
          new Request('https://calendai.tduong.online/api/calendar/confirm', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(proposalBody),
          })
        )
      ).status
    ).toBe(200);

    expect(
      (
        await calendarResolve(
          new Request('https://calendai.tduong.online/api/calendar/resolve', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              proposal: proposalBody,
              eventId: conflictEvent.id,
              etag: conflictEvent.etag,
              action: 'cancel',
            }),
          })
        )
      ).status
    ).toBe(200);

    // Mobile Bearer on all 4 Calendar routes without AI env vars
    expect((await calendarUpcoming(await bearerRequest('/api/calendar/upcoming', mobile, 'GET'))).status).toBe(200);
    expect(
      (
        await calendarConflicts(
          new Request('https://calendai.tduong.online/api/calendar/conflicts', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await encryptMobileSession(mobile, key)}` },
            body: JSON.stringify(proposalBody),
          })
        )
      ).status
    ).toBe(200);
    expect(
      (
        await calendarConfirm(
          new Request('https://calendai.tduong.online/api/calendar/confirm', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await encryptMobileSession(mobile, key)}` },
            body: JSON.stringify(proposalBody),
          })
        )
      ).status
    ).toBe(200);
    expect(
      (
        await calendarResolve(
          new Request('https://calendai.tduong.online/api/calendar/resolve', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await encryptMobileSession(mobile, key)}` },
            body: JSON.stringify({
              proposal: proposalBody,
              eventId: conflictEvent.id,
              etag: conflictEvent.etag,
              action: 'cancel',
            }),
          })
        )
      ).status
    ).toBe(200);
  });

  it.each([
    ['missing', ''],
    ['development default', DEVELOPMENT_SESSION_KEY],
    ['too short', 'too-short'],
    ['low entropy', 'a'.repeat(40)],
  ])('fails closed in production when SESSION_SECRET is %s (%s)', async (_label, badSecret) => {
    const mobile = sampleSession();
    const web: SessionData = { user: mobile.user, tokens: { ...mobile.tokens }, createdAt: mobile.createdAt };
    const validWebCookie = await encryptSession(web, key);
    const validMobileBearer = await encryptMobileSession(mobile, key);

    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('SESSION_SECRET', badSecret);
    cookieMocks.set.mockClear();

    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    await expect(setServerSession(web)).rejects.toThrow();
    expect(cookieMocks.set).not.toHaveBeenCalled();

    await expect(mobileSessionResponse(mobile)).rejects.toThrow();

    const exchangeRes = await exchange(exchangeRequest({ code: 'native-sdk-code' }));
    expect(exchangeRes.status).toBe(500);
    expect(fetchSpy).not.toHaveBeenCalled();
    const exchangeText = await exchangeRes.text();
    expect(exchangeText).not.toContain('SESSION_SECRET');
    if (badSecret) expect(exchangeText).not.toContain(badSecret);

    const refreshRes = await refresh(
      new Request('https://app.example.com/api/auth/mobile/refresh', {
        method: 'POST',
        headers: { Authorization: `Bearer ${validMobileBearer}` },
      })
    );
    expect(refreshRes.status).toBe(500);
    expect(fetchSpy).not.toHaveBeenCalled();
    const refreshText = await refreshRes.text();
    expect(refreshText).not.toContain('SESSION_SECRET');
    if (badSecret) expect(refreshText).not.toContain(badSecret);

    cookieMocks.get.mockReturnValue({ value: validWebCookie });
    const webStatusErr = await status(new Request('https://app.example.com/api/auth/google/status'));
    expect(webStatusErr.status).toBe(500);
    expect(await webStatusErr.text()).not.toContain('SESSION_SECRET');

    cookieMocks.get.mockReturnValue(undefined);
    const bearerStatusErr = await status(
      new Request('https://app.example.com/api/auth/google/status', {
        headers: { Authorization: `Bearer ${validMobileBearer}` },
      })
    );
    expect(bearerStatusErr.status).toBe(500);
    expect(await bearerStatusErr.text()).not.toContain('SESSION_SECRET');
  });

  it('does not accept a web JWE as a Bearer credential', async () => {
    const web = await encryptSession({ ...sampleSession(), kind: undefined }, key);
    await expect(getServerSession(new Request('https://app.example.com/api', { headers: { Authorization: `Bearer ${web}` } }))).rejects.toBeInstanceOf(AuthError);
  });

  it('does not auto-refresh mobile access or write cookies and signals expired access', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const mobile = sampleSession();
    mobile.tokens.expiresAt = Date.now() + 1000;
    expect(await getValidAccessToken(mobile)).toEqual({ accessToken: mobile.tokens.accessToken });
    mobile.tokens.expiresAt = Date.now() - 1000;
    await expect(getValidAccessToken(mobile)).rejects.toMatchObject({ code: 'SESSION_REFRESH_REQUIRED' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(cookieMocks.set).not.toHaveBeenCalled();
  });

  it('still refreshes a web access grant and updates only the web cookie', async () => {
    const mobile = sampleSession();
    const web: SessionData = { user: mobile.user, tokens: { ...mobile.tokens, expiresAt: Date.now() - 1000 }, createdAt: mobile.createdAt };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(googleGrant('renewed-web-access'))));
    expect(await getValidAccessToken(web)).toMatchObject({ accessToken: 'renewed-web-access' });
    expect(cookieMocks.set).toHaveBeenCalledOnce();
  });

  it('preserves emailVerified provenance on web token refresh without promoting pre-fix cookies', async () => {
    const mobile = sampleSession();
    const legacyWeb: SessionData = {
      user: mobile.user,
      tokens: { ...mobile.tokens, expiresAt: Date.now() - 1000 },
      createdAt: mobile.createdAt,
    };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(googleGrant('renewed-legacy'))));
    const legacyResult = await getValidAccessToken(legacyWeb);
    expect(legacyResult.updatedSession?.emailVerified).toBeUndefined();
    expect(cookieMocks.set).toHaveBeenCalledOnce();
    expect(cookieMocks.set.mock.calls[0][0]).toBe(SESSION_COOKIE_NAME);
    expect((await decryptSession(cookieMocks.set.mock.calls[0][1], key))?.emailVerified).toBeUndefined();

    cookieMocks.set.mockClear();
    const verifiedWeb: SessionData = { ...legacyWeb, emailVerified: true };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(googleGrant('renewed-verified'))));
    const verifiedResult = await getValidAccessToken(verifiedWeb);
    expect(verifiedResult.updatedSession?.emailVerified).toBe(true);
    expect(cookieMocks.set).toHaveBeenCalledOnce();
    expect((await decryptSession(cookieMocks.set.mock.calls[0][1], key))?.emailVerified).toBe(true);
  });

  it('maps only known auth failures to sanitized no-store responses', async () => {
    const response = authErrorResponse(new AuthError());
    expect(response?.status).toBe(401);
    expect(response?.headers.get('Cache-Control')).toBe('no-store');
    expect(authErrorResponse(new Error('private-internal-message'))).toBeNull();
  });
});

describe('Native exchange endpoint', () => {
  it('returns only JWE, profile and expiries without Google grants or cookies', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json(googleGrant()))
      .mockResolvedValueOnce(Response.json({ id: 'google-user', email: 'user@example.com', name: 'Người dùng', verified_email: true })));
    const response = await exchange(exchangeRequest({ code: 'native-sdk-code' }));
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const payload = await response.json();
    expect(Object.keys(payload).sort()).toEqual(['accessTokenExpiresAt', 'expiresAt', 'session', 'user']);
    expect(payload.expiresAt - payload.accessTokenExpiresAt).toBeGreaterThan(28 * 86400000);
    const decrypted = await decryptMobileSession(payload.session, key);
    expect(decrypted?.user.id).toBe('google-user');
    expect(decrypted?.emailVerified).toBe(true);
    expect((payload.user as Record<string, unknown>).emailVerified).toBeUndefined();
    expect(JSON.stringify(payload)).not.toContain('google-refresh');
    expect(JSON.stringify(payload)).not.toContain('google-access');
    expect(cookieMocks.set).not.toHaveBeenCalled();
    expect(response.headers.get('set-cookie')).toBeNull();
  });

  it.each([{ code: '' }, { code: 'x', user: { id: 'attacker' } }, { code: 'x'.repeat(4097) }])('rejects untrusted exchange payloads', async (body) => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect((await exchange(exchangeRequest(body))).status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('limits actual streamed body size and requires JSON', async () => {
    expect((await exchange(exchangeRequest({ code: 'x'.repeat(9000) }))).status).toBe(413);
    expect((await exchange(new Request('https://app.example.com/api', { method: 'POST', body: 'code=x' }))).status).toBe(415);
  });

  it('returns safe errors for replayed codes and never Google error detail', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error: 'invalid_grant', error_description: 'private-code-value' }, { status: 400 })));
    const response = await exchange(exchangeRequest({ code: 'replayed-code' }));
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain('private-code-value');
    expect(cookieMocks.set).not.toHaveBeenCalled();
  });
});

describe('Native refresh and profile endpoints', () => {
  it('reissues mobile JWE without extending absolute expiry or writing cookies', async () => {
    const original = sampleSession();
    original.tokens.expiresAt = Date.now() - 1000;
    const request = await bearerRequest('/api/auth/mobile/refresh', original);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(googleGrant('new-google-access'))));
    const response = await refresh(request);
    expect(response.status).toBe(200);
    const payload = await response.json();
    const updated = await decryptMobileSession(payload.session, key);
    expect(updated?.createdAt).toBe(original.createdAt);
    expect(updated?.expiresAt).toBe(original.expiresAt);
    expect(payload.expiresAt).toBe(original.expiresAt);
    expect(updated?.tokens.accessToken).toBe('new-google-access');
    expect(payload.accessTokenExpiresAt).toBeGreaterThan(original.tokens.expiresAt);
    expect(cookieMocks.set).not.toHaveBeenCalled();
    expect(cookieMocks.get).not.toHaveBeenCalled();
    expect(response.headers.get('set-cookie')).toBeNull();
  });

  it('rejects missing Bearer or revoked Google grant, without web cookie fallback', async () => {
    expect((await refresh(new Request('https://app.example.com/api', { method: 'POST' }))).status).toBe(401);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error: 'invalid_grant' }, { status: 400 })));
    expect((await refresh(await bearerRequest('/api/auth/mobile/refresh'))).status).toBe(401);
    expect(cookieMocks.get).not.toHaveBeenCalled();
    expect(cookieMocks.set).not.toHaveBeenCalled();
  });

  it('rejects mobile and web token refresh when Calendar events scope is missing or narrowed', async () => {
    // 1. Mobile refresh with narrowed scope from Google returns 401 google_calendar_permission_required
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({
      ...googleGrant('narrowed-mobile-access'),
      scope: 'openid email profile',
    })));
    const narrowedRes = await refresh(await bearerRequest('/api/auth/mobile/refresh'));
    expect(narrowedRes.status).toBe(401);
    expect(narrowedRes.headers.get('Cache-Control')).toBe('no-store');
    const narrowedBody = await narrowedRes.json();
    expect(narrowedBody).toMatchObject({
      code: 'google_calendar_permission_required',
      error: 'Vui lòng cấp quyền quản lý sự kiện Google Calendar rồi đăng nhập lại.',
    });
    expect(JSON.stringify(narrowedBody)).not.toContain('narrowed-mobile-access');

    // 2. Mobile refresh with omitted Google scope when stored session lacked calendar.events also fails
    const legacyMobile = sampleSession();
    legacyMobile.tokens.scope = 'openid email';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({
      access_token: 'omitted-scope-access',
      token_type: 'Bearer',
      expires_in: 3600,
    })));
    const omittedScopeRes = await refresh(await bearerRequest('/api/auth/mobile/refresh', legacyMobile));
    expect(omittedScopeRes.status).toBe(401);
    expect(await omittedScopeRes.json()).toMatchObject({ code: 'google_calendar_permission_required' });

    // 3. Web getValidAccessToken refuses to overwrite session cookie when refreshed scope lacks calendar.events
    cookieMocks.set.mockClear();
    const web: SessionData = {
      user: sampleSession().user,
      tokens: { ...sampleSession().tokens, expiresAt: Date.now() - 1000 },
      createdAt: Date.now(),
    };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({
      ...googleGrant('narrowed-web-access'),
      scope: 'openid email profile',
    })));
    await expect(getValidAccessToken(web)).rejects.toMatchObject({
      status: 401,
      code: 'google_calendar_permission_required',
    });
    expect(cookieMocks.set).not.toHaveBeenCalled();
  });

  it('returns sanitized mobile status and rejects invalid Bearer rather than anonymous status', async () => {
    const response = await status(await bearerRequest('/api/auth/google/status', sampleSession(), 'GET'));
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const payload = await response.json();
    expect(payload.authenticated).toBe(true);
    expect(payload.user.id).toBe('google-user');
    expect(payload.tokens).toBeUndefined();
    expect((await status(new Request('https://app.example.com/api', { headers: { Authorization: 'Bearer invalid' } }))).status).toBe(401);
  });

  it('mobile logout never clears a separate web cookie', async () => {
    expect((await logout(await bearerRequest('/api/auth/google/logout'))).status).toBe(200);
    expect(cookieMocks.delete).not.toHaveBeenCalled();
    expect((await logout(new Request('https://app.example.com/api/auth/google/logout', { method: 'POST' }))).status).toBe(200);
    expect(cookieMocks.delete).toHaveBeenCalledOnce();
  });

  it.each<Record<string, string>>([
    { Origin: 'https://attacker.example' },
    { Origin: 'https://other.tduong.online', 'Sec-Fetch-Site': 'same-site' },
    { 'Sec-Fetch-Site': 'same-site' },
    { Origin: 'null' },
    { Origin: '' },
    { 'Sec-Fetch-Site': 'cross-site' },
    { Authorization: 'Bearer some-token', 'Sec-Fetch-Site': 'cross-site' },
  ])('rejects cross-origin and cross-site logout requests %j', async (headers) => {
    const response = await logout(new Request('https://calendai.tduong.online/api/auth/google/logout', {
      method: 'POST',
      headers,
    }));
    expect(response.status).toBe(403);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(cookieMocks.delete).not.toHaveBeenCalled();
  });

  it('allows same-origin web logout without JSON body or Content-Type', async () => {
    const response = await logout(new Request('https://calendai.tduong.online/api/auth/google/logout', {
      method: 'POST',
      headers: {
        Origin: 'https://calendai.tduong.online',
        'Sec-Fetch-Site': 'same-origin',
      },
    }));
    expect(response.status).toBe(200);
    expect(cookieMocks.delete).toHaveBeenCalledOnce();
  });

  it('production env refuses default session key even if other configuration exists', () => {
    vi.stubEnv('NODE_ENV', 'production');
    expect(EnvSchema.safeParse({ AI_API_KEY: 'key', AI_MODEL: 'model' }).success).toBe(false);
    expect(EnvSchema.safeParse({ AI_API_KEY: 'key', AI_MODEL: 'model', SESSION_SECRET: key }).success).toBe(true);
  });

  it('force-refreshes web sessions on demand and enforces auth recovery across Calendar routes', async () => {
    const mobile = sampleSession();
    const web: SessionData = { user: mobile.user, tokens: { ...mobile.tokens }, createdAt: mobile.createdAt };

    // forceRefresh on mobile never calls Google OAuth and signals SESSION_REFRESH_REQUIRED
    const noFetch = vi.fn();
    vi.stubGlobal('fetch', noFetch);
    await expect(getValidAccessToken(mobile, undefined, { forceRefresh: true }))
      .rejects.toMatchObject({ code: 'SESSION_REFRESH_REQUIRED' });
    expect(noFetch).not.toHaveBeenCalled();

    // forceRefresh on web without refreshToken throws AuthError with google_reauthorization_required
    await expect(
      getValidAccessToken({ ...web, tokens: { ...web.tokens, refreshToken: undefined } }, undefined, { forceRefresh: true })
    ).rejects.toMatchObject({ code: 'google_reauthorization_required' });

    // forceRefresh on web with revoked refresh grant throws GoogleOAuthError 401 google_reauthorization_required
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      Response.json({ error: 'invalid_grant', error_description: 'revoked-secret' }, { status: 400 })
    ));
    await expect(getValidAccessToken(web, undefined, { forceRefresh: true }))
      .rejects.toSatisfy((err: unknown) => err instanceof GoogleOAuthError && err.status === 401 && err.code === 'google_reauthorization_required');

    // End-to-end route tests with real JWE sessions:
    const proposalBody = {
      proposalId: 'prop-e2e-401',
      summary: 'Họp đồng bộ',
      startDateTime: '2026-10-12T09:00:00+07:00',
      endDateTime: '2026-10-12T10:00:00+07:00',
      createMeet: false,
    };
    const conflictEvent = {
      id: 'busy-1',
      etag: '"v1"',
      summary: 'Lịch bận',
      status: 'confirmed',
      start: { dateTime: proposalBody.startDateTime },
      end: { dateTime: proposalBody.endDateTime },
    };
    const unauthorizedGoogle = () => Response.json({ error: { code: 401, message: 'Invalid Credentials' } }, { status: 401 });

    // 1. Mobile Bearer gets 401 SESSION_REFRESH_REQUIRED on all 4 Calendar routes
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => unauthorizedGoogle()));
    for (const [label, res] of [
      ['confirm', await calendarConfirm(new Request('https://app.example.com/api/calendar/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await encryptMobileSession(mobile, key)}` },
        body: JSON.stringify(proposalBody),
      }))],
      ['upcoming', await calendarUpcoming(await bearerRequest('/api/calendar/upcoming', mobile, 'GET'))],
      ['conflicts', await calendarConflicts(new Request('https://app.example.com/api/calendar/conflicts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await encryptMobileSession(mobile, key)}` },
        body: JSON.stringify(proposalBody),
      }))],
      ['resolve', await calendarResolve(new Request('https://app.example.com/api/calendar/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await encryptMobileSession(mobile, key)}` },
        body: JSON.stringify({ proposal: proposalBody, eventId: conflictEvent.id, etag: conflictEvent.etag, action: 'cancel' }),
      }))],
    ] as const) {
      expect(res.status, label).toBe(401);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      expect(res.headers.get('WWW-Authenticate')).toBe('Bearer');
      const json = await res.json();
      expect(json.code, label).toBe('SESSION_REFRESH_REQUIRED');
      expect(JSON.stringify(json)).not.toContain('Invalid Credentials');
    }

    // 2. Web cookie with early-invalidated access token refreshes cookie once and succeeds
    cookieMocks.get.mockReturnValue({ value: await encryptSession(web, key) });
    cookieMocks.set.mockClear();
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('oauth2.googleapis.com/token')) {
        return Response.json(googleGrant('refreshed-web-token'));
      }
      const auth = new Headers(init?.headers).get('Authorization');
      if (auth !== 'Bearer refreshed-web-token') {
        return unauthorizedGoogle();
      }
      if (init?.method === 'POST') {
        return Response.json({ ...JSON.parse(String(init.body)), id: 'created-after-401-refresh' });
      }
      if (!url.includes('?')) {
        return Response.json({}, { status: 404 });
      }
      return Response.json({ timeZone: 'Asia/Ho_Chi_Minh', items: [] });
    }));
    const confirmRecovered = await calendarConfirm(new Request('https://app.example.com/api/calendar/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...proposalBody, allowConflict: true }),
    }));
    expect(confirmRecovered.status).toBe(200);
    expect((await confirmRecovered.json()).event.id).toBe('created-after-401-refresh');
    expect(cookieMocks.set).toHaveBeenCalledOnce();

    // Subsequent upcoming request with the stale cookie also refreshes once and returns 200
    expect((await calendarUpcoming(new Request('https://app.example.com/api/calendar/upcoming'))).status).toBe(200);

    // 3. Web cookie with revoked Google grant returns 401 google_reauthorization_required across all 4 routes
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('oauth2.googleapis.com/token')) {
        return Response.json({ error: 'invalid_grant', error_description: 'revoked-secret' }, { status: 400 });
      }
      return unauthorizedGoogle();
    }));
    for (const [label, res] of [
      ['confirm', await calendarConfirm(new Request('https://app.example.com/api/calendar/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(proposalBody),
      }))],
      ['upcoming', await calendarUpcoming(new Request('https://app.example.com/api/calendar/upcoming'))],
      ['conflicts', await calendarConflicts(new Request('https://app.example.com/api/calendar/conflicts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(proposalBody),
      }))],
      ['resolve', await calendarResolve(new Request('https://app.example.com/api/calendar/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ proposal: proposalBody, eventId: conflictEvent.id, etag: conflictEvent.etag, action: 'cancel' }),
      }))],
    ] as const) {
      expect(res.status, label).toBe(401);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      expect(res.headers.get('WWW-Authenticate')).toBe('Bearer');
      const json = await res.json();
      expect(json.code, label).toBe('google_reauthorization_required');
      expect(JSON.stringify(json)).not.toContain('Invalid Credentials');
      expect(JSON.stringify(json)).not.toContain('revoked-secret');
    }

    // 4. Google Calendar 403 insufficientPermissions / authError maps to 403 google_calendar_permission_required,
    //    while 403 rateLimitExceeded / userRateLimitExceeded stays 500/502 across all 4 Calendar routes.
    cookieMocks.get.mockReturnValue({ value: await encryptSession(web, key) });
    for (const reason of ['insufficientPermissions', 'authError'] as const) {
      vi.stubGlobal('fetch', vi.fn(async () => Response.json({
        error: {
          code: 403,
          message: `Secret diagnostic for ${reason}`,
          errors: [{ domain: 'global', reason, message: 'Insufficient Permission' }],
        },
      }, { status: 403 })));

      for (const [label, res] of [
        ['web-confirm', await calendarConfirm(new Request('https://app.example.com/api/calendar/confirm', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(proposalBody),
        }))],
        ['web-upcoming', await calendarUpcoming(new Request('https://app.example.com/api/calendar/upcoming'))],
        ['web-conflicts', await calendarConflicts(new Request('https://app.example.com/api/calendar/conflicts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(proposalBody),
        }))],
        ['web-resolve', await calendarResolve(new Request('https://app.example.com/api/calendar/resolve', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ proposal: proposalBody, eventId: conflictEvent.id, etag: conflictEvent.etag, action: 'cancel' }),
        }))],
        ['mobile-confirm', await calendarConfirm(new Request('https://app.example.com/api/calendar/confirm', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await encryptMobileSession(mobile, key)}` },
          body: JSON.stringify({ ...proposalBody, allowConflict: true }),
        }))],
        ['mobile-resolve-mutation', await (async () => {
          vi.stubGlobal('fetch', vi.fn()
            .mockResolvedValueOnce(Response.json(conflictEvent))
            .mockResolvedValueOnce(Response.json({
              error: {
                code: 403,
                message: `Mutation diagnostic ${reason}`,
                errors: [{ domain: 'global', reason, message: 'Insufficient Permission' }],
              },
            }, { status: 403 })));
          return calendarResolve(new Request('https://app.example.com/api/calendar/resolve', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await encryptMobileSession(mobile, key)}` },
            body: JSON.stringify({ proposal: proposalBody, eventId: conflictEvent.id, etag: conflictEvent.etag, action: 'cancel' }),
          }));
        })()],
      ] as const) {
        expect(res.status, `${label}:${reason}`).toBe(403);
        expect(res.headers.get('Cache-Control'), `${label}:${reason}`).toBe('no-store');
        const json = await res.json();
        expect(json, `${label}:${reason}`).toMatchObject({
          success: false,
          code: 'google_calendar_permission_required',
        });
        expect(typeof json.error).toBe('string');
        expect(JSON.stringify(json)).not.toContain('diagnostic');
      }
    }

    for (const reason of ['rateLimitExceeded', 'userRateLimitExceeded'] as const) {
      vi.stubGlobal('fetch', vi.fn(async () => Response.json({
        error: {
          code: 403,
          status: 'PERMISSION_DENIED',
          message: `Quota diagnostic ${reason}`,
          errors: [{ domain: 'usageLimits', reason, message: 'Rate Limit Exceeded' }],
        },
      }, { status: 403 })));

      const confirmRateRes = await calendarConfirm(new Request('https://app.example.com/api/calendar/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(proposalBody),
      }));
      expect(confirmRateRes.status, `confirm:${reason}`).toBe(500);
      expect((await confirmRateRes.json()).code).toBeUndefined();

      const upcomingRateRes = await calendarUpcoming(new Request('https://app.example.com/api/calendar/upcoming'));
      expect(upcomingRateRes.status, `upcoming:${reason}`).toBe(500);
      expect((await upcomingRateRes.json()).code).toBeUndefined();

      const conflictsRateRes = await calendarConflicts(new Request('https://app.example.com/api/calendar/conflicts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(proposalBody),
      }));
      expect(conflictsRateRes.status, `conflicts:${reason}`).toBe(502);
      expect((await conflictsRateRes.json()).code).toBeUndefined();

      const resolveRateRes = await calendarResolve(new Request('https://app.example.com/api/calendar/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ proposal: proposalBody, eventId: conflictEvent.id, etag: conflictEvent.etag, action: 'cancel' }),
      }));
      expect(resolveRateRes.status, `resolve:${reason}`).toBe(502);
      expect((await resolveRateRes.json()).code).toBeUndefined();
    }
  });
});
