import { AuthClient, CALENDAR_PERMISSION_EXPIRED_NOTICE, SESSION_EXPIRED_NOTICE } from './auth';
import { ApiError, API_ORIGIN } from './transport';
import type { MobileSession } from '../types';

jest.mock('expo-secure-store', () => ({ WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'device-only' }));
jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('@react-native-google-signin/google-signin', () => ({ GoogleSignin: { configure: jest.fn() }, isErrorWithCode: () => false, statusCodes: {} }));

it('requests only event access when configuring Google Sign-In', () => {
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID: 'test-web.apps.googleusercontent.com',
    EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID: 'test-ios.apps.googleusercontent.com',
  });
  try {
    jest.isolateModules(() => {
      const { configureGoogle } = jest.requireActual<typeof import('./auth')>('./auth');
      const { GoogleSignin } = jest.requireMock<typeof import('@react-native-google-signin/google-signin')>('@react-native-google-signin/google-signin');
      configureGoogle();
      expect(GoogleSignin.configure).toHaveBeenCalledWith(expect.objectContaining({
        scopes: ['https://www.googleapis.com/auth/calendar.events'],
      }));
    });
  } finally {
    env.restore();
  }
});

const NOW = 1_800_000_000_000;
const session = (overrides: Partial<MobileSession> = {}): MobileSession => ({
  session: 'encrypted-session-not-a-real-value', user: { id: 'account-a', email: 'a@example.com' },
  expiresAt: NOW + 86_400_000, accessTokenExpiresAt: NOW + 3_600_000, ...overrides,
});
const response = (value: unknown, status = 200): Response => ({
  ok: status >= 200 && status < 300, status, json: async () => value,
  clone: () => { throw new Error('Not implemented'); }, body: null,
} as unknown as Response);
function setup(value: MobileSession | null = null) {
  let stored = value ? JSON.stringify({ origin: API_ORIGIN, ...value }) : null;
  const store = {
    getItemAsync: jest.fn(async () => stored),
    setItemAsync: jest.fn(async (_key: string, next: string) => { stored = next; }),
    deleteItemAsync: jest.fn(async () => { stored = null; }),
  };
  const fetcher = jest.fn();
  const client = new AuthClient(store, fetcher, () => NOW);
  return { client, store, fetcher, stored: () => stored };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe('native session lifecycle', () => {
  it.each(['unauthorized', 'refresh-required', 'retry', 'error-body', 'success'] as const)(
    'ignores a stale %s response after signing in to the same account again', async phase => {
      const { client, fetcher, stored } = setup(session());
      await client.restore();
      const started = deferred<void>();
      const delayed = deferred<Response>();
      const body = deferred<unknown>();
      const staleResponse = phase === 'success' ? response({ success: true })
        : response(phase === 'refresh-required' ? { code: 'SESSION_REFRESH_REQUIRED' } : { error: 'Unauthorized' }, 401);
      const resource = () => { started.resolve(); return delayed.promise; };
      if (phase === 'retry') {
        fetcher.mockResolvedValueOnce(response({ code: 'SESSION_REFRESH_REQUIRED' }, 401))
          .mockResolvedValueOnce(response(session({ session: 'refreshed-old-session-not-real' })))
          .mockImplementationOnce(resource);
      } else if (phase === 'error-body') {
        fetcher.mockResolvedValueOnce({ ...staleResponse, json: () => { started.resolve(); return body.promise; } });
      } else {
        fetcher.mockImplementationOnce(resource);
      }
      const pending = client.fetch(`${API_ORIGIN}/api/calendar/confirm`, { method: 'POST', body: '{}' });
      await started.promise;
      await client.clear();
      const next = session({ session: 'new-login-session-not-real' });
      fetcher.mockResolvedValueOnce(response(next));
      await client.exchange('new-login-code');
      const callsBeforeResponse = fetcher.mock.calls.length;
      fetcher.mockResolvedValue(response(next));
      delayed.resolve(staleResponse);
      body.resolve({ code: 'SESSION_REFRESH_REQUIRED' });
      await expect(pending).rejects.toBeInstanceOf(ApiError);
      expect(client.getSnapshot()).toEqual(next);
      expect(JSON.parse(stored()!)).toEqual({ origin: API_ORIGIN, ...next });
      expect(fetcher).toHaveBeenCalledTimes(callsBeforeResponse);
    },
  );
  it('does not send an old request if login changes while authorization resolves', async () => {
    const { client, fetcher, stored } = setup(session());
    await client.restore();
    const pending = client.fetch(`${API_ORIGIN}/api/calendar/confirm`, { method: 'POST', body: '{}' });
    await client.clear();
    const next = session({ session: 'new-login-session-not-real' });
    fetcher.mockResolvedValueOnce(response(next));
    await client.exchange('new-login-code');
    await expect(pending).rejects.toBeInstanceOf(ApiError);
    expect(client.getSnapshot()).toEqual(next);
    expect(JSON.parse(stored()!)).toEqual({ origin: API_ORIGIN, ...next });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each([false, true])('clears a current-session 401 (after retry: %s) without another mutation retry', async retry => {
    const { client, fetcher, stored } = setup(session());
    await client.restore();
    if (retry) {
      fetcher.mockResolvedValueOnce(response({ code: 'SESSION_REFRESH_REQUIRED' }, 401))
        .mockResolvedValueOnce(response(session()));
    }
    fetcher.mockResolvedValueOnce(response({ error: 'Unauthorized' }, 401));
    expect((await client.fetch(`${API_ORIGIN}/api/calendar/confirm`, { method: 'POST', body: '{}' })).status).toBe(401);
    expect(client.getSnapshot()).toBeNull();
    expect(stored()).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(retry ? 3 : 1);
  });
  it('restores a server session only from SecureStore and clears it on logout', async () => {
    const { client, store } = setup(session());
    await client.restore();
    expect(client.getSnapshot()?.user.id).toBe('account-a');
    expect(await client.authorization()).toBe(session().session);
    await client.clear();
    expect(client.getSnapshot()).toBeNull();
    expect(client.getNotice()).toBe('');
    expect(store.deleteItemAsync).toHaveBeenCalledTimes(1);
  });
  it('exchanges only the server auth code, not a client profile', async () => {
    const { client, fetcher, store } = setup();
    fetcher.mockResolvedValue(response(session()));
    await client.exchange('one-use-code');
    const [url, request] = fetcher.mock.calls[0];
    expect(url).toBe(`${API_ORIGIN}/api/auth/mobile/exchange`);
    expect(JSON.parse(request.body)).toEqual({ code: 'one-use-code' });
    expect(store.setItemAsync).toHaveBeenCalled();
  });
  it('refreshes once before Google expiry for concurrent API requests', async () => {
    const { client, fetcher } = setup(session({ accessTokenExpiresAt: NOW + 5_000 }));
    await client.restore();
    fetcher.mockResolvedValue(response(session({ session: 'encrypted-new-session-not-real' })));
    const result = await Promise.all([client.authorization(), client.authorization(), client.authorization()]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(result).toEqual(Array(3).fill('encrypted-new-session-not-real'));
    expect(client.getSnapshot()?.expiresAt).toBe(session().expiresAt);
  });
  it('does not resurrect a session after logout during refresh', async () => {
    const { client, fetcher, stored } = setup(session({ accessTokenExpiresAt: NOW + 10 }));
    await client.restore();
    let resolve!: (value: Response) => void;
    fetcher.mockImplementation(() => new Promise<Response>(done => { resolve = done; }));
    const pending = client.authorization();
    await client.clear();
    resolve(response(session()));
    await expect(pending).rejects.toBeInstanceOf(ApiError);
    expect(client.getSnapshot()).toBeNull();
    expect(stored()).toBeNull();
  });
  it('keeps the existing session on network failure so a retry is possible', async () => {
    const { client, fetcher, store } = setup(session({ accessTokenExpiresAt: NOW + 10 }));
    await client.restore();
    fetcher.mockRejectedValue(new Error('offline'));
    await expect(client.authorization()).rejects.toThrow('offline');
    expect(client.getSnapshot()).not.toBeNull();
    expect(store.deleteItemAsync).not.toHaveBeenCalled();
  });
  it('clears revoked refresh sessions and does not leak server error details', async () => {
    const { client, fetcher } = setup(session({ accessTokenExpiresAt: NOW + 10 }));
    await client.restore();
    fetcher.mockResolvedValue(response({ error: 'private provider payload' }, 401));
    await expect(client.authorization()).rejects.not.toThrow('private provider payload');
    expect(client.getSnapshot()).toBeNull();
  });
  it('rejects refresh responses for a different account', async () => {
    const { client, fetcher } = setup(session({ accessTokenExpiresAt: NOW + 10 }));
    await client.restore();
    fetcher.mockResolvedValue(response(session({ user: { id: 'account-b', email: 'b@example.com' } })));
    await expect(client.authorization()).rejects.toBeInstanceOf(ApiError);
    expect(client.getSnapshot()).toBeNull();
  });
  it('retries only explicit pre-side-effect refresh-required, not arbitrary failures', async () => {
    const { client, fetcher } = setup(session());
    await client.restore();
    fetcher.mockResolvedValueOnce(response({ code: 'SESSION_REFRESH_REQUIRED' }, 401))
      .mockResolvedValueOnce(response(session()))
      .mockResolvedValueOnce(response({ success: true }));
    await client.fetch(`${API_ORIGIN}/api/calendar/confirm`, { method: 'POST', body: '{}' });
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(fetcher.mock.calls[1][0]).toContain('/api/auth/mobile/refresh');
  });
  it('clears session when refresh fails with 401 google_calendar_permission_required, but preserves session on Calendar 403/500/502 responses', async () => {
    const { client, fetcher, store } = setup(session());
    await client.restore();
    fetcher.mockResolvedValueOnce(response({ success: false, error: 'Rate limited' }, 502))
      .mockResolvedValueOnce(response({ success: false, code: 'google_calendar_permission_required' }, 403));
    expect((await client.fetch(`${API_ORIGIN}/api/calendar/conflicts`, { method: 'POST', body: '{}' })).status).toBe(502);
    expect((await client.fetch(`${API_ORIGIN}/api/calendar/confirm`, { method: 'POST', body: '{}' })).status).toBe(403);
    expect(client.getSnapshot()).not.toBeNull();
    expect(store.deleteItemAsync).not.toHaveBeenCalled();

    const expiring = setup(session({ accessTokenExpiresAt: NOW + 10 }));
    await expiring.client.restore();
    expiring.fetcher.mockResolvedValueOnce(response({ code: 'google_calendar_permission_required', error: 'Missing scope' }, 401));
    await expect(expiring.client.authorization()).rejects.toMatchObject({ status: 401, code: 'google_calendar_permission_required' });
    expect(expiring.client.getSnapshot()).toBeNull();
    expect(expiring.client.getNotice()).toBe(CALENDAR_PERMISSION_EXPIRED_NOTICE);
    expect(expiring.store.deleteItemAsync).toHaveBeenCalledTimes(1);
  });

  it('sets a session-expired notice on automatic 401 expiry/revocation and clears it on dismiss, exchange, or voluntary clear', async () => {
    const expired = setup(session({ expiresAt: NOW - 1 }));
    await expect(expired.client.restore()).rejects.toThrow();
    expect(expired.client.getNotice()).toBe('');

    const localExpired = setup(session({ expiresAt: NOW + 100 }));
    await localExpired.client.restore();
    // Advance past expiresAt by using custom clock
    let clock = NOW;
    const store = {
      getItemAsync: jest.fn(async () => JSON.stringify({ origin: API_ORIGIN, ...session({ expiresAt: NOW + 50 }) })),
      setItemAsync: jest.fn(async () => undefined),
      deleteItemAsync: jest.fn(async () => undefined),
    };
    const fetcher = jest.fn();
    const timedClient = new AuthClient(store, fetcher, () => clock);
    await timedClient.restore();
    clock = NOW + 100;
    await expect(timedClient.authorization()).rejects.toMatchObject({ status: 401 });
    expect(timedClient.getSnapshot()).toBeNull();
    expect(timedClient.getNotice()).toBe(SESSION_EXPIRED_NOTICE);

    timedClient.clearNotice();
    expect(timedClient.getNotice()).toBe('');

    // Fetch 401 sets notice, and exchange() clears it
    fetcher.mockResolvedValueOnce(response(session({ expiresAt: NOW + 86_400_000, accessTokenExpiresAt: NOW + 3_600_000 })));
    await timedClient.exchange('code-1');
    fetcher.mockResolvedValueOnce(response({ error: 'Unauthorized' }, 401));
    expect((await timedClient.fetch(`${API_ORIGIN}/api/calendar/confirm`, { method: 'POST', body: '{}' })).status).toBe(401);
    expect(timedClient.getSnapshot()).toBeNull();
    expect(timedClient.getNotice()).toBe(SESSION_EXPIRED_NOTICE);

    fetcher.mockResolvedValueOnce(response(session({ expiresAt: NOW + 86_400_000, accessTokenExpiresAt: NOW + 3_600_000 })));
    await timedClient.exchange('code-2');
    expect(timedClient.getNotice()).toBe('');

    // Voluntary clear() never sets a notice
    await timedClient.clear();
    expect(timedClient.getNotice()).toBe('');
  });
});
