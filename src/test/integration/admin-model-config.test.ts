// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { APICallError, simulateReadableStream } from 'ai';
import { MockLanguageModelV1 } from 'ai/test';
import { unstable_doesMiddlewareMatch } from 'next/experimental/testing/server';
import { NextRequest } from 'next/server';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEVELOPMENT_SESSION_KEY } from '@/lib/env';
import { resetChatRateLimit } from '@/lib/chat/rate-limit';
import { GOOGLE_OAUTH_MESSAGES } from '@/lib/auth/oauth-error';
import {
  decryptSession,
  encryptMobileSession,
  encryptSession,
  OAUTH_STATE_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  SESSION_EXPIRATION_SECONDS,
} from '@/lib/auth/session';
import type { MobileSessionData, SessionData } from '@/lib/auth/types';

const TEST_SECRET = 'test_session_secret_key_minimum_32_characters_long_12345';

let activeCookieToken: string | undefined;
const cookieJar = new Map<string, string>();
const cookieSetMock = vi.fn((name: string, value: string) => {
  cookieJar.set(name, value);
  if (name === SESSION_COOKIE_NAME) {
    activeCookieToken = value;
  }
});
const cookieDeleteMock = vi.fn((name: string) => {
  cookieJar.delete(name);
  if (name === SESSION_COOKIE_NAME) {
    activeCookieToken = undefined;
  }
});
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => {
      if (name === SESSION_COOKIE_NAME && activeCookieToken !== undefined) {
        return { value: activeCookieToken };
      }
      const value = cookieJar.get(name);
      return value !== undefined ? { value } : undefined;
    },
    set: cookieSetMock,
    delete: cookieDeleteMock,
  }),
}));

function makeSession(
  email: string,
  id = 'user-1',
  options: { emailVerified?: boolean } = { emailVerified: true }
): SessionData {
  return {
    user: { id, email, name: 'Test User' },
    tokens: {
      accessToken: 'google-access-token',
      refreshToken: 'google-refresh-token',
      expiresAt: Date.now() + 3600_000,
      tokenType: 'Bearer',
      scope: 'https://www.googleapis.com/auth/calendar.events',
    },
    createdAt: Date.now(),
    ...(options.emailVerified !== undefined ? { emailVerified: options.emailVerified } : {}),
  };
}

function makeMobileSession(email: string, id = 'mobile-user-1'): MobileSessionData {
  const now = Date.now();
  return {
    kind: 'mobile',
    user: { id, email, name: 'Mobile User' },
    tokens: {
      accessToken: 'google-access-token',
      refreshToken: 'google-refresh-token',
      expiresAt: now + 3600_000,
      tokenType: 'Bearer',
      scope: 'https://www.googleapis.com/auth/calendar.events',
    },
    createdAt: now - 1000,
    expiresAt: now + 3600_000,
  };
}

function makeSuccessModel(text: string, onStream?: () => void) {
  return new MockLanguageModelV1({
    doStream: async () => {
      onStream?.();
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-delta', textDelta: text },
            { type: 'finish', finishReason: 'stop', usage: { promptTokens: 5, completionTokens: 4 } },
          ],
          initialDelayInMs: null,
          chunkDelayInMs: null,
        }),
        rawCall: { rawPrompt: null, rawSettings: {} },
      };
    },
  });
}

function makeHttpErrorModel(statusCode: number, message: string, onStream?: () => void) {
  return new MockLanguageModelV1({
    doStream: async () => {
      onStream?.();
      throw new APICallError({
        message,
        url: 'https://api.example.test/v1/chat/completions',
        requestBodyValues: {},
        statusCode,
        responseHeaders: {},
        responseBody: message,
        isRetryable: statusCode >= 500 || statusCode === 429,
      });
    },
  });
}

function makeTimeoutErrorModel(onStream?: () => void) {
  return new MockLanguageModelV1({
    doStream: async () => {
      onStream?.();
      throw Object.assign(new Error('Upstream request timed out'), { name: 'TimeoutError' });
    },
  });
}

describe('Admin model config & fallback integration', () => {
  let tempDir: string;
  let configPath: string;

  beforeEach(async () => {
    vi.resetModules();
    vi.restoreAllMocks();
    resetChatRateLimit();
    activeCookieToken = undefined;
    cookieJar.clear();
    cookieSetMock.mockClear();
    cookieDeleteMock.mockClear();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'calendai-admin-test-'));
    configPath = path.join(tempDir, 'admin-config.json');

    vi.stubEnv('AI_API_KEY', 'test-ai-key');
    vi.stubEnv('AI_MODEL', 'provider/env-primary');
    vi.stubEnv('AI_FALLBACK_MODEL', 'provider/env-fallback');
    vi.stubEnv('AI_BASE_URL', 'https://ai.example.test/v1');
    vi.stubEnv('SESSION_SECRET', TEST_SECRET);
    vi.stubEnv('ADMIN_EMAILS', 'admin@example.com, SecondAdmin@Example.com');
    vi.stubEnv('ADMIN_CONFIG_PATH', configPath);
  });

  afterEach(async () => {
    activeCookieToken = undefined;
    cookieJar.clear();
    cookieSetMock.mockClear();
    cookieDeleteMock.mockClear();
    vi.doUnmock('@/lib/ai/provider');
    vi.doUnmock('ai');
    try {
      const { resetAdminModelConfigCache } = await import('@/lib/ai/admin-config');
      resetAdminModelConfigCache();
    } catch {
      // ignore
    }
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it.each([
    ['/admin', true],
    ['/admin/settings', true],
    ['/administrator', false],
    ['/api/admin/config', false],
  ])('matches %s for the admin proxy: %s', async (url, matches) => {
    const { config } = await import('@/proxy');

    expect(unstable_doesMiddlewareMatch({ config, nextConfig: {}, url })).toBe(matches);
  });

  it('blocks guest and non-admin requests to /api/admin/config and /admin proxy with 403 and enforces POST guards', async () => {
    const { GET, POST } = await import('@/app/api/admin/config/route');
    const { proxy } = await import('@/proxy');

    // 1. Guest GET/POST -> 403
    const guestGet = await GET(new Request('https://calendai.tduong.online/api/admin/config'));
    expect(guestGet.status).toBe(403);
    expect(await guestGet.json()).toMatchObject({ isAdmin: false });

    const guestPost = await POST(
      new Request('https://calendai.tduong.online/api/admin/config', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://calendai.tduong.online',
          'Sec-Fetch-Site': 'same-origin',
        },
        body: JSON.stringify({ primaryModel: 'provider/a', fallbackModel: 'provider/b' }),
      })
    );
    expect(guestPost.status).toBe(403);

    // 2. Non-admin cookie -> proxy returns 403, API returns 403
    const userCookie = await encryptSession(makeSession('member@example.com', 'u-member'), TEST_SECRET);
    const mwGuest = await proxy(new NextRequest('https://calendai.tduong.online/admin'));
    expect(mwGuest.status).toBe(403);
    expect(mwGuest.headers.get('cache-control')).toBe('no-store');

    const mwMember = await proxy(
      new NextRequest('https://calendai.tduong.online/admin', {
        headers: { cookie: `${SESSION_COOKIE_NAME}=${userCookie}` },
      })
    );
    expect(mwMember.status).toBe(403);

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(Response.json({ data: [{ id: 'provider/a' }, { id: 'provider/b' }] }))
    );

    activeCookieToken = userCookie;
    const memberGet = await GET(new Request('https://calendai.tduong.online/api/admin/config'));
    expect(memberGet.status).toBe(403);

    const memberPost = await POST(
      new Request('https://calendai.tduong.online/api/admin/config', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://calendai.tduong.online',
          'Sec-Fetch-Site': 'same-origin',
        },
        body: JSON.stringify({ primaryModel: 'provider/a', fallbackModel: 'provider/b' }),
      })
    );
    expect(memberPost.status).toBe(403);

    // 3. Admin cookie passes proxy and enforces 415/403 CSRF guards on POST
    const adminCookie = await encryptSession(makeSession('secondadmin@example.com', 'u-admin'), TEST_SECRET);
    activeCookieToken = adminCookie;
    const mwAdmin = await proxy(
      new NextRequest('https://calendai.tduong.online/admin', {
        headers: { cookie: `${SESSION_COOKIE_NAME}=${adminCookie}` },
      })
    );
    expect(mwAdmin.status).toBe(200);

    const wrongTypeRes = await POST(
      new Request('https://calendai.tduong.online/api/admin/config', {
        method: 'POST',
        headers: {
          'Content-Type': 'text/plain',
          Origin: 'https://calendai.tduong.online',
          'Sec-Fetch-Site': 'same-origin',
        },
        body: JSON.stringify({ primaryModel: 'provider/a', fallbackModel: null }),
      })
    );
    expect(wrongTypeRes.status).toBe(415);

    const crossOriginRes = await POST(
      new Request('https://calendai.tduong.online/api/admin/config', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://evil.example',
          'Sec-Fetch-Site': 'cross-site',
        },
        body: JSON.stringify({ primaryModel: 'provider/a', fallbackModel: null }),
      })
    );
    expect(crossOriginRes.status).toBe(403);
  });

  it('validates catalog and duplicates, persists config to JSON + cache, and syncs probe/models/chat', async () => {
    activeCookieToken = await encryptSession(makeSession('admin@example.com', 'u-admin'), TEST_SECRET);
    const { GET, POST } = await import('@/app/api/admin/config/route');
    const { resetAdminModelConfigCache, getAdminModelConfig } = await import('@/lib/ai/admin-config');
    const { getChatModel } = await import('@/lib/ai/provider');

    // Initial config falls back to env
    const initialGet = await GET(new Request('https://calendai.tduong.online/api/admin/config'));
    expect(initialGet.status).toBe(200);
    expect(await initialGet.json()).toMatchObject({
      primaryModel: 'provider/env-primary',
      fallbackModel: 'provider/env-fallback',
      isAdmin: true,
    });

    const fetchMock = vi.fn(async () =>
      Response.json({
        data: [
          { id: 'provider/new-primary', name: 'New Primary' },
          { id: 'provider/new-fallback', name: 'New Fallback' },
        ],
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    // Duplicate primary & fallback -> 400
    const dupRes = await POST(
      new Request('https://calendai.tduong.online/api/admin/config', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://calendai.tduong.online',
          'Sec-Fetch-Site': 'same-origin',
        },
        body: JSON.stringify({
          primaryModel: 'provider/new-primary',
          fallbackModel: 'provider/new-primary',
        }),
      })
    );
    expect(dupRes.status).toBe(400);

    // Unknown primary -> 400
    const unknownPrimaryRes = await POST(
      new Request('https://calendai.tduong.online/api/admin/config', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://calendai.tduong.online',
          'Sec-Fetch-Site': 'same-origin',
        },
        body: JSON.stringify({
          primaryModel: 'provider/not-in-catalog',
          fallbackModel: 'provider/new-fallback',
        }),
      })
    );
    expect(unknownPrimaryRes.status).toBe(400);

    // Unknown fallback -> 400
    const unknownFallbackRes = await POST(
      new Request('https://calendai.tduong.online/api/admin/config', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://calendai.tduong.online',
          'Sec-Fetch-Site': 'same-origin',
        },
        body: JSON.stringify({
          primaryModel: 'provider/new-primary',
          fallbackModel: 'provider/not-in-catalog',
        }),
      })
    );
    expect(unknownFallbackRes.status).toBe(400);

    // Valid save -> 200 and writes JSON file
    const saveRes = await POST(
      new Request('https://calendai.tduong.online/api/admin/config', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://calendai.tduong.online',
          'Sec-Fetch-Site': 'same-origin',
        },
        body: JSON.stringify({
          primaryModel: 'provider/new-primary',
          fallbackModel: 'provider/new-fallback',
        }),
      })
    );
    expect(saveRes.status).toBe(200);
    expect(fs.existsSync(configPath)).toBe(true);
    expect(getAdminModelConfig()).toMatchObject({
      primaryModel: 'provider/new-primary',
      fallbackModel: 'provider/new-fallback',
    });
    expect(getChatModel().modelId).toBe('provider/new-primary');

    // Clear in-memory cache and verify reading back from disk
    resetAdminModelConfigCache();
    expect(getAdminModelConfig()).toMatchObject({
      primaryModel: 'provider/new-primary',
      fallbackModel: 'provider/new-fallback',
    });

    // Clearing fallback (null) persists cleanly
    const clearFallbackRes = await POST(
      new Request('https://calendai.tduong.online/api/admin/config', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://calendai.tduong.online',
          'Sec-Fetch-Site': 'same-origin',
        },
        body: JSON.stringify({
          primaryModel: 'provider/new-primary',
          fallbackModel: null,
        }),
      })
    );
    expect(clearFallbackRes.status).toBe(200);
    expect(getAdminModelConfig().fallbackModel).toBeNull();

    // GET /api/models reflects updated defaultModel
    const modelsRoute = await import('@/app/api/models/route');
    const modelsRes = await modelsRoute.GET(new Request('https://calendai.tduong.online/api/models'));
    expect(modelsRes.status).toBe(200);
    expect(modelsRes.headers.get('Cache-Control')).toBe('no-store');
    const modelsJson = await modelsRes.json();
    expect(modelsJson.defaultModel).toBe('provider/new-primary');

    // Catalog failure -> 503
    fetchMock.mockResolvedValueOnce(Response.json({ error: 'down' }, { status: 502 }));
    const catalogErrRes = await POST(
      new Request('https://calendai.tduong.online/api/admin/config', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://calendai.tduong.online',
          'Sec-Fetch-Site': 'same-origin',
        },
        body: JSON.stringify({
          primaryModel: 'provider/new-primary',
          fallbackModel: null,
        }),
      })
    );
    expect(catalogErrRes.status).toBe(503);
  });

  it('ignores client-sent model in POST /api/chat and falls back once on 500/429/timeout, returning 503 if both fail', async () => {
    const { saveAdminModelConfig } = await import('@/lib/ai/admin-config');
    saveAdminModelConfig({
      primaryModel: 'provider/admin-primary',
      fallbackModel: 'provider/admin-fallback',
      updatedBy: 'admin@example.com',
    });

    const requestedModels: string[] = [];
    let mode:
      | 'primary-ok'
      | 'primary-500-fallback-ok'
      | 'primary-429-fallback-ok'
      | 'primary-timeout-fallback-ok'
      | 'both-500' = 'primary-ok';

    vi.doMock('@/lib/ai/provider', () => ({
      getChatModel: (modelId?: string) => {
        const resolved = modelId?.trim() || 'provider/admin-primary';
        requestedModels.push(resolved);
        if (resolved === 'provider/admin-primary') {
          if (mode === 'primary-ok') return makeSuccessModel('Phản hồi từ model chính');
          if (mode === 'primary-500-fallback-ok' || mode === 'both-500') {
            return makeHttpErrorModel(500, 'upstream-secret-500');
          }
          if (mode === 'primary-429-fallback-ok') {
            return makeHttpErrorModel(429, 'rate-limit-secret');
          }
          if (mode === 'primary-timeout-fallback-ok') {
            return makeTimeoutErrorModel();
          }
        }
        if (resolved === 'provider/admin-fallback') {
          if (mode === 'both-500') return makeHttpErrorModel(502, 'fallback-secret-502');
          return makeSuccessModel('Phản hồi từ model dự phòng');
        }
        throw new Error(`Unexpected model requested: ${resolved}`);
      },
    }));

    const { POST } = await import('@/app/api/chat/route');
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const makeChatReq = (clientModel?: string, signal?: AbortSignal) =>
      new Request('https://calendai.tduong.online/api/chat', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://calendai.tduong.online',
          'Sec-Fetch-Site': 'same-origin',
        },
        signal,
        body: JSON.stringify({
          ...(clientModel ? { model: clientModel } : {}),
          messages: [{ role: 'user', content: 'Xin chào' }],
        }),
      });

    // 1. Client tries to override model with expensive/unknown ID -> ignored, uses admin-primary
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const res1 = await POST(makeChatReq('openai/expensive-hijack-model'));
    expect(res1.status).toBe(200);
    const text1 = await res1.text();
    expect(text1).toContain('Phản hồi từ model chính');
    expect(text1).not.toContain('provider/admin-primary');
    expect(requestedModels).toEqual(['provider/admin-primary']);
    expect(fetchSpy).not.toHaveBeenCalled();

    // 2. Primary returns 500 -> retries exactly once with fallback
    requestedModels.length = 0;
    mode = 'primary-500-fallback-ok';
    const res2 = await POST(makeChatReq());
    expect(res2.status).toBe(200);
    const text2 = await res2.text();
    expect(text2).toContain('Phản hồi từ model dự phòng');
    expect(text2).not.toContain('provider/admin-fallback');
    expect(requestedModels).toEqual(['provider/admin-primary', 'provider/admin-fallback']);

    // 3. Primary returns 429 -> retries exactly once with fallback
    requestedModels.length = 0;
    mode = 'primary-429-fallback-ok';
    const res3 = await POST(makeChatReq());
    expect(res3.status).toBe(200);
    expect(await res3.text()).toContain('Phản hồi từ model dự phòng');
    expect(requestedModels).toEqual(['provider/admin-primary', 'provider/admin-fallback']);

    // 4. Primary times out -> retries exactly once with fallback
    requestedModels.length = 0;
    mode = 'primary-timeout-fallback-ok';
    const res4 = await POST(makeChatReq());
    expect(res4.status).toBe(200);
    expect(await res4.text()).toContain('Phản hồi từ model dự phòng');
    expect(requestedModels).toEqual(['provider/admin-primary', 'provider/admin-fallback']);

    // 5. Both primary & fallback fail -> 503 Vietnamese message without raw upstream diagnostics
    requestedModels.length = 0;
    mode = 'both-500';
    const res5 = await POST(makeChatReq());
    expect(res5.status).toBe(503);
    const body5 = await res5.text();
    expect(body5).not.toContain('upstream-secret-500');
    expect(body5).not.toContain('fallback-secret-502');
    expect(JSON.parse(body5).error).toMatch(/quá tải|không phản hồi|thử lại/i);
    expect(requestedModels).toEqual(['provider/admin-primary', 'provider/admin-fallback']);

    // 6. Client aborts request -> does not retry with fallback
    requestedModels.length = 0;
    mode = 'primary-500-fallback-ok';
    const abortController = new AbortController();
    abortController.abort();
    const res6 = await POST(makeChatReq(undefined, abortController.signal));
    expect(res6.status).toBe(500);
    expect(requestedModels).toEqual(['provider/admin-primary']);

    // Server logged served models
    expect(infoSpy).toHaveBeenCalledWith('[chat] model served:', 'provider/admin-primary');
    expect(infoSpy).toHaveBeenCalledWith('[chat] model served (fallback):', 'provider/admin-fallback');

    infoSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it('syncs /api/health/ai/probe with the admin-selected primary model', async () => {
    const { saveAdminModelConfig } = await import('@/lib/ai/admin-config');
    saveAdminModelConfig({
      primaryModel: 'provider/probe-primary',
      fallbackModel: 'provider/probe-fallback',
      updatedBy: 'admin@example.com',
    });

    const seenModels: string[] = [];
    vi.doMock('ai', async (importOriginal) => {
      const actual = await importOriginal<typeof import('ai')>();
      return {
        ...actual,
        generateText: vi.fn(async ({ model }: { model: { modelId: string } }) => {
          seenModels.push(model.modelId);
          return { text: 'OK' };
        }),
      };
    });

    const { GET } = await import('@/app/api/health/ai/probe/route');
    const res = await GET();
    expect(res.status).toBe(200);
    expect(seenModels).toEqual(['provider/probe-primary']);
  });

  it('aborts hanging primary doStream on start timeout and succeeds on fallback', async () => {
    const { saveAdminModelConfig } = await import('@/lib/ai/admin-config');
    saveAdminModelConfig({
      primaryModel: 'provider/hanging-primary',
      fallbackModel: 'provider/healthy-fallback',
      updatedBy: 'admin@example.com',
    });

    let primarySignal: AbortSignal | undefined;
    const requestedModels: string[] = [];

    vi.doMock('@/lib/ai/provider', () => ({
      getChatModel: (modelId?: string) => {
        const resolved = modelId?.trim() || 'provider/hanging-primary';
        requestedModels.push(resolved);
        if (resolved === 'provider/hanging-primary') {
          return new MockLanguageModelV1({
            doStream: async ({ abortSignal }) => {
              primarySignal = abortSignal;
              return new Promise((_, reject) => {
                abortSignal?.addEventListener(
                  'abort',
                  () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
                  { once: true }
                );
              });
            },
          });
        }
        return makeSuccessModel('Phản hồi từ fallback sau timeout');
      },
    }));

    const { POST } = await import('@/app/api/chat/route');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);

    vi.useFakeTimers();
    try {
      const responsePromise = POST(
        new Request('https://calendai.tduong.online/api/chat', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: 'https://calendai.tduong.online',
            'Sec-Fetch-Site': 'same-origin',
          },
          body: JSON.stringify({ messages: [{ role: 'user', content: 'Xin chào' }] }),
        })
      );

      await vi.advanceTimersByTimeAsync(25_000);
      const response = await responsePromise;
      expect(response.status).toBe(200);
      expect(primarySignal).toBeInstanceOf(AbortSignal);
      expect(primarySignal?.aborted).toBe(true);
      expect(requestedModels).toEqual(['provider/hanging-primary', 'provider/healthy-fallback']);
      expect(await response.text()).toContain('Phản hồi từ fallback sau timeout');
    } finally {
      vi.useRealTimers();
      warnSpy.mockRestore();
      infoSpy.mockRestore();
    }
  });

  it('aborts primary and retries fallback when a 3: error frame is split across chunks after f: header', async () => {
    const { saveAdminModelConfig } = await import('@/lib/ai/admin-config');
    saveAdminModelConfig({
      primaryModel: 'provider/split-error-primary',
      fallbackModel: 'provider/split-error-fallback',
      updatedBy: 'admin@example.com',
    });

    const requestedModels: string[] = [];
    let primarySignal: AbortSignal | undefined;

    vi.doMock('ai', async (importOriginal) => {
      const actual = await importOriginal<typeof import('ai')>();
      return {
        ...actual,
        streamText: vi.fn(
          ({
            model,
            abortSignal,
          }: {
            model: { modelId: string };
            abortSignal?: AbortSignal;
          }) => {
            requestedModels.push(model.modelId);
            if (model.modelId === 'provider/split-error-primary') {
              primarySignal = abortSignal;
              return {
                toDataStreamResponse: ({
                  getErrorMessage,
                }: {
                  getErrorMessage?: (err: unknown) => string;
                }) => {
                  const encoder = new TextEncoder();
                  return new Response(
                    new ReadableStream<Uint8Array>({
                      start(controller) {
                        controller.enqueue(encoder.encode('f:{"messageId":"m1"}\n'));
                        controller.enqueue(encoder.encode('3'));
                        getErrorMessage?.(
                          new APICallError({
                            message: 'upstream-split-500',
                            url: 'https://api.example.test/v1/chat/completions',
                            requestBodyValues: {},
                            statusCode: 500,
                            responseHeaders: {},
                            responseBody: 'error',
                            isRetryable: true,
                          })
                        );
                        controller.enqueue(encoder.encode(':"Không thể nhận phản hồi"\n'));
                        controller.close();
                      },
                    })
                  );
                },
              };
            }
            return {
              toDataStreamResponse: () =>
                new Response('0:"Phản hồi từ fallback sau split 3:"\n', {
                  headers: { 'Content-Type': 'text/plain', 'x-vercel-ai-data-stream': 'v1' },
                }),
            };
          }
        ),
      };
    });

    vi.doMock('@/lib/ai/provider', () => ({
      getChatModel: (modelId?: string) => ({ modelId: modelId?.trim() || 'provider/split-error-primary' }),
    }));

    const { POST } = await import('@/app/api/chat/route');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);

    try {
      const response = await POST(
        new Request('https://calendai.tduong.online/api/chat', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: 'https://calendai.tduong.online',
            'Sec-Fetch-Site': 'same-origin',
          },
          body: JSON.stringify({ messages: [{ role: 'user', content: 'Xin chào' }] }),
        })
      );

      expect(response.status).toBe(200);
      expect(primarySignal?.aborted).toBe(true);
      expect(requestedModels).toEqual([
        'provider/split-error-primary',
        'provider/split-error-fallback',
      ]);
      expect(await response.text()).toContain('Phản hồi từ fallback sau split 3:');
    } finally {
      warnSpy.mockRestore();
      infoSpy.mockRestore();
    }
  });

  it('keys the 60s /api/health/ai/probe cache by active primaryModel so admin updates probe immediately', async () => {
    const { saveAdminModelConfig } = await import('@/lib/ai/admin-config');
    saveAdminModelConfig({
      primaryModel: 'provider/probe-a',
      fallbackModel: null,
      updatedBy: 'admin@example.com',
    });

    const seenModels: string[] = [];
    vi.doMock('ai', async (importOriginal) => {
      const actual = await importOriginal<typeof import('ai')>();
      return {
        ...actual,
        generateText: vi.fn(async ({ model }: { model: { modelId: string } }) => {
          seenModels.push(model.modelId);
          return { text: 'OK' };
        }),
      };
    });

    const { GET } = await import('@/app/api/health/ai/probe/route');
    expect((await GET()).status).toBe(200);
    expect(seenModels).toEqual(['provider/probe-a']);

    // Switch primary model immediately -> probe must not return stale probe-a cache
    saveAdminModelConfig({
      primaryModel: 'provider/probe-b',
      fallbackModel: null,
      updatedBy: 'admin@example.com',
    });

    expect((await GET()).status).toBe(200);
    expect(seenModels).toEqual(['provider/probe-a', 'provider/probe-b']);

    // Second call with probe-b hits probe-b's 60s cache
    expect((await GET()).status).toBe(200);
    expect(seenModels).toEqual(['provider/probe-a', 'provider/probe-b']);
  });

  it('uses os.tmpdir() for Vercel tmp fallback and does not shadow an explicit ADMIN_CONFIG_PATH', async () => {
    const tmpFallbackFile = path.join(os.tmpdir(), 'calendai-admin-config.json');
    fs.rmSync(tmpFallbackFile, { force: true });

    try {
      vi.stubEnv('VERCEL', '1');
      vi.stubEnv('ADMIN_CONFIG_PATH', '');

      const { getAdminModelConfig, resolveAdminConfigPath, saveAdminModelConfig } = await import(
        '@/lib/ai/admin-config'
      );

      expect(resolveAdminConfigPath()).toBe(path.join(os.tmpdir(), 'calendai-admin-config.json'));
      saveAdminModelConfig({
        primaryModel: 'provider/tmp-model',
        fallbackModel: null,
        updatedBy: 'admin@example.com',
      });
      expect(fs.existsSync(tmpFallbackFile)).toBe(true);
      expect(getAdminModelConfig().primaryModel).toBe('provider/tmp-model');

      // Setting an explicit ADMIN_CONFIG_PATH without resetting cache must not be shadowed by tmp cache
      const explicitPath = path.join(tempDir, 'explicit-admin-config.json');
      fs.writeFileSync(
        explicitPath,
        JSON.stringify({ primaryModel: 'provider/explicit-model', fallbackModel: null })
      );
      vi.stubEnv('ADMIN_CONFIG_PATH', explicitPath);

      expect(getAdminModelConfig().primaryModel).toBe('provider/explicit-model');
    } finally {
      fs.rmSync(tmpFallbackFile, { force: true });
    }
  });

  it('rejects unverified Google accounts during web OAuth callback and blocks /admin and /api/admin/config access', async () => {
    vi.stubEnv('GOOGLE_CLIENT_ID', 'web-client-id');
    vi.stubEnv('GOOGLE_CLIENT_SECRET', 'web-client-secret');
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://calendai.tduong.online');

    const { GET: googleAuthCallback } = await import('@/app/api/auth/google/callback/route');
    const { GET, POST } = await import('@/app/api/admin/config/route');
    const { proxy } = await import('@/proxy');

    const tokenGrant = {
      access_token: 'google-access-token',
      refresh_token: 'google-refresh-token',
      expires_in: 3600,
      token_type: 'Bearer',
      scope: 'https://www.googleapis.com/auth/calendar.events',
    };

    for (const profile of [
      { id: 'u-unverified-false', email: 'admin@example.com', name: 'Unverified Admin', verified_email: false },
      { id: 'u-unverified-missing', email: 'admin@example.com', name: 'Missing Verified Admin' },
    ]) {
      activeCookieToken = undefined;
      cookieJar.clear();
      cookieSetMock.mockClear();
      cookieJar.set(OAUTH_STATE_COOKIE_NAME, 'valid-state');

      vi.stubGlobal(
        'fetch',
        vi.fn()
          .mockResolvedValueOnce(Response.json(tokenGrant))
          .mockResolvedValueOnce(Response.json(profile))
      );

      const callbackRes = await googleAuthCallback(
        new Request('https://calendai.tduong.online/api/auth/google/callback?code=auth-code&state=valid-state')
      );
      expect(callbackRes.status).toBe(307);
      const callbackUrl = new URL(callbackRes.headers.get('location')!);
      expect(callbackUrl.pathname).toBe('/');
      expect(callbackUrl.searchParams.get('auth_error')).toBe(GOOGLE_OAUTH_MESSAGES.profileInvalid);
      expect(callbackUrl.searchParams.get('auth_success')).toBeNull();
      expect(cookieSetMock).not.toHaveBeenCalled();
      expect(activeCookieToken).toBeUndefined();

      const mwRes = await proxy(
        new NextRequest(
          'https://calendai.tduong.online/admin',
          activeCookieToken
            ? { headers: { cookie: `${SESSION_COOKIE_NAME}=${activeCookieToken}` } }
            : undefined
        )
      );
      expect(mwRes.status).toBe(403);

      const apiGet = await GET(new Request('https://calendai.tduong.online/api/admin/config'));
      expect(apiGet.status).toBe(403);
      expect(await apiGet.json()).toMatchObject({ isAdmin: false });

      const apiPost = await POST(
        new Request('https://calendai.tduong.online/api/admin/config', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: 'https://calendai.tduong.online',
            'Sec-Fetch-Site': 'same-origin',
          },
          body: JSON.stringify({ primaryModel: 'provider/hijack', fallbackModel: null }),
        })
      );
      expect(apiPost.status).toBe(403);
      expect(await apiPost.json()).toMatchObject({ isAdmin: false });
      expect(fs.existsSync(configPath)).toBe(false);
    }

    // Verified admin email completes OAuth and passes /admin + GET /api/admin/config
    activeCookieToken = undefined;
    cookieJar.clear();
    cookieSetMock.mockClear();
    cookieJar.set(OAUTH_STATE_COOKIE_NAME, 'valid-state-ok');

    vi.stubGlobal(
      'fetch',
      vi.fn()
        .mockResolvedValueOnce(Response.json(tokenGrant))
        .mockResolvedValueOnce(
          Response.json({
            id: 'u-verified-admin',
            email: 'admin@example.com',
            name: 'Verified Admin',
            verified_email: true,
          })
        )
    );

    const okCallbackRes = await googleAuthCallback(
      new Request('https://calendai.tduong.online/api/auth/google/callback?code=auth-code&state=valid-state-ok')
    );
    expect(okCallbackRes.status).toBe(307);
    const okCallbackUrl = new URL(okCallbackRes.headers.get('location')!);
    expect(okCallbackUrl.pathname).toBe('/');
    expect(okCallbackUrl.searchParams.get('auth_success')).toBe('true');
    expect(okCallbackUrl.searchParams.get('auth_error')).toBeNull();
    expect(cookieSetMock).toHaveBeenCalledWith(
      SESSION_COOKIE_NAME,
      expect.any(String),
      expect.objectContaining({ httpOnly: true })
    );
    expect(activeCookieToken).toBeDefined();

    const mwAllowed = await proxy(
      new NextRequest('https://calendai.tduong.online/admin', {
        headers: { cookie: `${SESSION_COOKIE_NAME}=${activeCookieToken}` },
      })
    );
    expect(mwAllowed.status).toBe(200);

    const apiAllowed = await GET(new Request('https://calendai.tduong.online/api/admin/config'));
    expect(apiAllowed.status).toBe(200);
    expect(await apiAllowed.json()).toMatchObject({ isAdmin: true });
  });

  it('blocks pre-fix web sessions lacking emailVerified provenance from /admin and /api/admin/config before and after token refresh while preserving nonprivileged web and verified mobile sessions', async () => {
    vi.stubEnv('GOOGLE_CLIENT_ID', 'web-client-id');
    vi.stubEnv('GOOGLE_CLIENT_SECRET', 'web-client-secret');

    const { GET: authStatusGet } = await import('@/app/api/auth/google/status/route');
    const { GET, POST } = await import('@/app/api/admin/config/route');
    const { getValidAccessToken } = await import('@/lib/auth/server-session');
    const { proxy } = await import('@/proxy');

    // 1. Pre-fix legacy web session (lacking emailVerified) with an admin email
    const preFixSession: SessionData = {
      ...makeSession('admin@example.com', 'u-legacy-admin', { emailVerified: undefined }),
      tokens: {
        accessToken: 'expired-legacy-access',
        refreshToken: 'legacy-refresh-token',
        expiresAt: Date.now() - 1000,
        tokenType: 'Bearer',
        scope: 'https://www.googleapis.com/auth/calendar.events',
      },
    };
    activeCookieToken = await encryptSession(preFixSession, TEST_SECRET);

    // Non-privileged session functionality remains intact (not logged out)
    const statusRes = await authStatusGet(new Request('https://calendai.tduong.online/api/auth/google/status'));
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({
      authenticated: true,
      user: { email: 'admin@example.com' },
    });

    // Privileged admin access is denied prior to token refresh
    expect(
      (
        await proxy(
          new NextRequest('https://calendai.tduong.online/admin', {
            headers: { cookie: `${SESSION_COOKIE_NAME}=${activeCookieToken}` },
          })
        )
      ).status
    ).toBe(403);
    const legacyGet = await GET(new Request('https://calendai.tduong.online/api/admin/config'));
    expect(legacyGet.status).toBe(403);
    expect(await legacyGet.json()).toMatchObject({ isAdmin: false });
    const legacyPost = await POST(
      new Request('https://calendai.tduong.online/api/admin/config', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://calendai.tduong.online',
          'Sec-Fetch-Site': 'same-origin',
        },
        body: JSON.stringify({ primaryModel: 'provider/hijack', fallbackModel: null }),
      })
    );
    expect(legacyPost.status).toBe(403);
    expect(fs.existsSync(configPath)).toBe(false);

    // Refreshing the legacy web session preserves access without promoting emailVerified
    cookieSetMock.mockClear();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        Response.json({
          access_token: 'refreshed-legacy-token',
          expires_in: 3600,
          token_type: 'Bearer',
          scope: 'https://www.googleapis.com/auth/calendar.events',
        })
      )
    );
    const refreshedLegacy = await getValidAccessToken(preFixSession);
    expect(refreshedLegacy.accessToken).toBe('refreshed-legacy-token');
    expect(refreshedLegacy.updatedSession?.emailVerified).toBeUndefined();
    expect(cookieSetMock).toHaveBeenCalledOnce();
    const decryptedLegacyAfterRefresh = await decryptSession(activeCookieToken!, TEST_SECRET);
    expect(decryptedLegacyAfterRefresh?.emailVerified).toBeUndefined();

    expect(
      (
        await proxy(
          new NextRequest('https://calendai.tduong.online/admin', {
            headers: { cookie: `${SESSION_COOKIE_NAME}=${activeCookieToken}` },
          })
        )
      ).status
    ).toBe(403);
    const legacyAfterRefreshGet = await GET(new Request('https://calendai.tduong.online/api/admin/config'));
    expect(legacyAfterRefreshGet.status).toBe(403);
    expect(await legacyAfterRefreshGet.json()).toMatchObject({ isAdmin: false });

    // 2. Explicit emailVerified: false web session is also denied admin access
    activeCookieToken = await encryptSession(
      makeSession('admin@example.com', 'u-unverified-flag', { emailVerified: false }),
      TEST_SECRET
    );
    expect(
      (
        await proxy(
          new NextRequest('https://calendai.tduong.online/admin', {
            headers: { cookie: `${SESSION_COOKIE_NAME}=${activeCookieToken}` },
          })
        )
      ).status
    ).toBe(403);
    expect((await GET(new Request('https://calendai.tduong.online/api/admin/config'))).status).toBe(403);

    // 3. Verified web session (emailVerified: true) retains admin access before and after refresh
    const verifiedSession: SessionData = {
      ...makeSession('admin@example.com', 'u-verified-admin', { emailVerified: true }),
      tokens: {
        accessToken: 'expired-verified-access',
        refreshToken: 'verified-refresh-token',
        expiresAt: Date.now() - 1000,
        tokenType: 'Bearer',
        scope: 'https://www.googleapis.com/auth/calendar.events',
      },
    };
    activeCookieToken = await encryptSession(verifiedSession, TEST_SECRET);
    expect(
      (
        await proxy(
          new NextRequest('https://calendai.tduong.online/admin', {
            headers: { cookie: `${SESSION_COOKIE_NAME}=${activeCookieToken}` },
          })
        )
      ).status
    ).toBe(200);
    expect((await GET(new Request('https://calendai.tduong.online/api/admin/config'))).status).toBe(200);

    cookieSetMock.mockClear();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        Response.json({
          access_token: 'refreshed-verified-token',
          expires_in: 3600,
          token_type: 'Bearer',
          scope: 'https://www.googleapis.com/auth/calendar.events',
        })
      )
    );
    const refreshedVerified = await getValidAccessToken(verifiedSession);
    expect(refreshedVerified.accessToken).toBe('refreshed-verified-token');
    expect(refreshedVerified.updatedSession?.emailVerified).toBe(true);
    expect((await decryptSession(activeCookieToken!, TEST_SECRET))?.emailVerified).toBe(true);
    expect(
      (
        await proxy(
          new NextRequest('https://calendai.tduong.online/admin', {
            headers: { cookie: `${SESSION_COOKIE_NAME}=${activeCookieToken}` },
          })
        )
      ).status
    ).toBe(200);
    const verifiedAfterRefreshGet = await GET(new Request('https://calendai.tduong.online/api/admin/config'));
    expect(verifiedAfterRefreshGet.status).toBe(200);
    expect(await verifiedAfterRefreshGet.json()).toMatchObject({ isAdmin: true });

    // 4. Already-verified mobile sessions preserve admin semantics (including pre-fix mobile JWE without emailVerified)
    activeCookieToken = undefined;
    const now = Date.now();
    const preFixMobile: MobileSessionData = {
      kind: 'mobile',
      createdAt: now,
      expiresAt: now + SESSION_EXPIRATION_SECONDS * 1000,
      user: { id: 'u-mobile-admin', email: 'admin@example.com', name: 'Mobile Admin' },
      tokens: {
        accessToken: 'mobile-access-token',
        refreshToken: 'mobile-refresh-token',
        expiresAt: now + 3600_000,
        tokenType: 'Bearer',
        scope: 'https://www.googleapis.com/auth/calendar.events',
      },
    };
    const mobileRes = await GET(
      new Request('https://calendai.tduong.online/api/admin/config', {
        headers: { Authorization: `Bearer ${await encryptMobileSession(preFixMobile, TEST_SECRET)}` },
      })
    );
    expect(mobileRes.status).toBe(200);
    expect(await mobileRes.json()).toMatchObject({ isAdmin: true });

    const unverifiedMobileRes = await GET(
      new Request('https://calendai.tduong.online/api/admin/config', {
        headers: {
          Authorization: `Bearer ${await encryptMobileSession({ ...preFixMobile, emailVerified: false }, TEST_SECRET)}`,
        },
      })
    );
    expect(unverifiedMobileRes.status).toBe(403);
    expect(await unverifiedMobileRes.json()).toMatchObject({ isAdmin: false });
  });

  it('requires admin session on GET /api/models across guest, cookie, and mobile Bearer requests with no-store', async () => {
    const { saveAdminModelConfig } = await import('@/lib/ai/admin-config');
    saveAdminModelConfig({
      primaryModel: 'secret/admin-primary',
      fallbackModel: null,
      updatedBy: 'admin@example.com',
    });

    const fetchMock = vi.fn(async () =>
      Response.json({
        data: [
          { id: 'secret/admin-primary', name: 'Admin Primary' },
          { id: 'openai/gpt-4o-mini', name: 'GPT-4o Mini' },
        ],
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const { GET } = await import('@/app/api/models/route');

    // 1. Guest without cookie or Authorization -> 403, no-store, no upstream fetch, no secret model leak
    const guestRes = await GET(new Request('https://calendai.tduong.online/api/models'));
    expect(guestRes.status).toBe(403);
    expect(guestRes.headers.get('Cache-Control')).toBe('no-store');
    const guestText = await guestRes.text();
    expect(guestText).not.toContain('secret/admin-primary');
    expect(JSON.parse(guestText)).toMatchObject({ isAdmin: false });
    expect(fetchMock).not.toHaveBeenCalled();

    // 2. Guest when AI env vars are missing -> still 403 without leaking env validation details
    vi.stubEnv('AI_API_KEY', '');
    vi.stubEnv('AI_MODEL', '');
    vi.stubEnv('OPENROUTER_API_KEY', '');
    vi.stubEnv('OPENROUTER_MODEL', '');
    const guestMissingEnvRes = await GET(new Request('https://calendai.tduong.online/api/models'));
    expect(guestMissingEnvRes.status).toBe(403);
    expect(guestMissingEnvRes.headers.get('Cache-Control')).toBe('no-store');
    const guestMissingEnvText = await guestMissingEnvRes.text();
    expect(guestMissingEnvText).not.toContain('AI_API_KEY');
    expect(guestMissingEnvText).not.toContain('AI_MODEL');
    expect(guestMissingEnvText).not.toContain('SESSION_SECRET');
    expect(fetchMock).not.toHaveBeenCalled();

    vi.stubEnv('AI_API_KEY', 'test-ai-key');
    vi.stubEnv('AI_MODEL', 'provider/env-primary');

    // 3. Non-admin web cookie -> 403
    activeCookieToken = await encryptSession(makeSession('member@example.com', 'u-member'), TEST_SECRET);
    const memberCookieRes = await GET(new Request('https://calendai.tduong.online/api/models'));
    expect(memberCookieRes.status).toBe(403);
    expect(memberCookieRes.headers.get('Cache-Control')).toBe('no-store');
    expect(fetchMock).not.toHaveBeenCalled();

    // 4. Non-admin valid mobile Bearer -> 403
    activeCookieToken = undefined;
    const memberBearer = await encryptMobileSession(makeMobileSession('member@example.com', 'm-member'), TEST_SECRET);
    const memberBearerRes = await GET(
      new Request('https://calendai.tduong.online/api/models', {
        headers: { Authorization: `Bearer ${memberBearer}` },
      })
    );
    expect(memberBearerRes.status).toBe(403);
    expect(memberBearerRes.headers.get('Cache-Control')).toBe('no-store');
    expect(fetchMock).not.toHaveBeenCalled();

    // 5. Invalid Bearer even when admin cookie exists -> 403 (never falls back to cookie)
    activeCookieToken = await encryptSession(makeSession('admin@example.com', 'u-admin'), TEST_SECRET);
    const invalidBearerRes = await GET(
      new Request('https://calendai.tduong.online/api/models', {
        headers: { Authorization: 'Bearer invalid-token' },
      })
    );
    expect(invalidBearerRes.status).toBe(403);
    expect(invalidBearerRes.headers.get('Cache-Control')).toBe('no-store');
    expect(fetchMock).not.toHaveBeenCalled();

    // 6. Admin cookie (case-insensitive) -> 200 with no-store
    activeCookieToken = await encryptSession(makeSession('secondadmin@example.com', 'u-admin2'), TEST_SECRET);
    const adminCookieRes = await GET(new Request('https://calendai.tduong.online/api/models'));
    expect(adminCookieRes.status).toBe(200);
    expect(adminCookieRes.headers.get('Cache-Control')).toBe('no-store');
    expect(await adminCookieRes.json()).toMatchObject({
      success: true,
      defaultModel: 'secret/admin-primary',
    });

    // 7. Admin mobile Bearer (without cookie) -> 200 with no-store
    activeCookieToken = undefined;
    const adminBearer = await encryptMobileSession(makeMobileSession('admin@example.com', 'm-admin'), TEST_SECRET);
    const adminBearerRes = await GET(
      new Request('https://calendai.tduong.online/api/models', {
        headers: { Authorization: `Bearer ${adminBearer}` },
      })
    );
    expect(adminBearerRes.status).toBe(200);
    expect(adminBearerRes.headers.get('Cache-Control')).toBe('no-store');
    expect(await adminBearerRes.json()).toMatchObject({
      success: true,
      defaultModel: 'secret/admin-primary',
    });
  });

  it.each(['/', '///'])('uses the provider catalog URL without extra slashes (%s)', async (suffix) => {
    vi.stubEnv('AI_BASE_URL', `https://ai.example.test/api/v1${suffix}`);
    activeCookieToken = await encryptSession(makeSession('admin@example.com', 'u-admin'), TEST_SECRET);
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      Response.json({ data: [{ id: 'provider/v1', name: 'Model V1' }] })
    );
    vi.stubGlobal('fetch', fetchMock);

    const { GET } = await import('@/app/api/models/route');
    const { fetchProviderModelIds } = await import('@/lib/ai/admin-config');

    const res = await GET(new Request('https://calendai.tduong.online/api/models'));
    expect(res.status).toBe(200);
    await expect(fetchProviderModelIds()).resolves.toEqual(new Set(['provider/v1']));
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'https://ai.example.test/api/v1/models',
      'https://ai.example.test/api/v1/models',
    ]);
  });

  it('bypasses Next.js cache with no-store and applies timeout on GET /api/models and fetchProviderModelIds', async () => {
    activeCookieToken = await encryptSession(makeSession('admin@example.com', 'u-admin'), TEST_SECRET);
    let catalogCall = 0;
    const fetchInitCalls: Array<RequestInit & { next?: unknown }> = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      fetchInitCalls.push((init ?? {}) as RequestInit & { next?: unknown });
      catalogCall += 1;
      if (catalogCall === 1) {
        return Response.json({
          data: [{ id: 'provider/v1', name: 'Model V1' }],
        });
      }
      return Response.json({
        data: [
          { id: 'provider/v1', name: 'Model V1' },
          { id: 'provider/v2', name: 'Model V2' },
        ],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const { GET } = await import('@/app/api/models/route');
    const { POST } = await import('@/app/api/admin/config/route');
    const { fetchProviderModelIds, ProviderCatalogError, PROVIDER_CATALOG_TIMEOUT_MS } = await import(
      '@/lib/ai/admin-config'
    );

    const res1 = await GET(new Request('https://calendai.tduong.online/api/models'));
    expect(res1.status).toBe(200);
    expect((await res1.json()).models.map((m: { id: string }) => m.id)).toEqual(['provider/v1']);
    expect(fetchInitCalls[0].cache).toBe('no-store');
    expect('next' in fetchInitCalls[0]).toBe(false);
    expect(fetchInitCalls[0].signal).toBeInstanceOf(AbortSignal);

    // Second reload sees newly added provider/v2 immediately and POST saves it
    const res2 = await GET(new Request('https://calendai.tduong.online/api/models'));
    expect(res2.status).toBe(200);
    expect((await res2.json()).models.map((m: { id: string }) => m.id)).toContain('provider/v2');
    expect(fetchInitCalls[1].cache).toBe('no-store');
    expect('next' in fetchInitCalls[1]).toBe(false);

    const saveV2Res = await POST(
      new Request('https://calendai.tduong.online/api/admin/config', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://calendai.tduong.online',
          'Sec-Fetch-Site': 'same-origin',
        },
        body: JSON.stringify({ primaryModel: 'provider/v2', fallbackModel: null }),
      })
    );
    expect(saveV2Res.status).toBe(200);
    expect(fetchInitCalls[2].cache).toBe('no-store');
    expect('next' in fetchInitCalls[2]).toBe(false);
    expect(fetchInitCalls[2].signal).toBeInstanceOf(AbortSignal);

    // Timeout aborts hanging fetch and surfaces ProviderCatalogError / 503
    const timeoutController = new AbortController();
    const timeoutSpy = vi
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation(() => timeoutController.signal);

    fetchMock.mockImplementationOnce(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(init.signal?.reason ?? new DOMException('Timed out', 'TimeoutError')),
            { once: true }
          );
          queueMicrotask(() => {
            timeoutController.abort(new DOMException('The operation timed out', 'TimeoutError'));
          });
        })
    );

    await expect(fetchProviderModelIds()).rejects.toBeInstanceOf(ProviderCatalogError);
    expect(timeoutSpy).toHaveBeenCalledWith(PROVIDER_CATALOG_TIMEOUT_MS);

    timeoutSpy.mockRestore();

    // Caller abort still propagates AbortError instead of ProviderCatalogError
    const callerController = new AbortController();
    fetchMock.mockImplementationOnce(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted by caller', 'AbortError')),
            { once: true }
          );
          queueMicrotask(() => callerController.abort());
        })
    );

    await expect(fetchProviderModelIds(callerController.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
  });

  it('safely filters malformed upstream catalog items in GET /api/models without crashing', async () => {
    activeCookieToken = await encryptSession(makeSession('admin@example.com', 'u-admin'), TEST_SECRET);
    const fetchMock = vi.fn(async () =>
      Response.json({
        data: [
          null,
          'bad',
          123,
          {},
          { id: '' },
          { id: '   ' },
          { id: 42 },
          {
            id: ' openai/gpt-4o-mini ',
            name: 'GPT-4o Mini',
            supported_parameters: ['tools'],
            pricing: { prompt: '0', completion: '0' },
            context_length: 128000,
          },
          { id: 'openai/gpt-4o-mini', name: 'Duplicate' },
          {
            id: 'google/gemini:free',
            name: null,
            description: 99,
            pricing: null,
            supported_parameters: 'bad',
            context_length: 'bad',
          },
        ],
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const { GET } = await import('@/app/api/models/route');
    const res = await GET(new Request('https://calendai.tduong.online/api/models'));
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const json = await res.json();
    expect(json.success).toBe(true);
    expect(json.total).toBe(2);
    expect(json.models.map((m: { id: string }) => m.id)).toEqual([
      'openai/gpt-4o-mini',
      'google/gemini:free',
    ]);
    expect(json.models[0]).toMatchObject({
      id: 'openai/gpt-4o-mini',
      supportsTools: true,
      isFree: true,
      contextLength: 128000,
    });
    expect(json.models[1]).toMatchObject({
      id: 'google/gemini:free',
      isFree: true,
      supportsTools: false,
      badge: 'Free',
    });
    expect(json.models[1].contextLength).toBeUndefined();

    // When all entries are malformed/empty -> falls back safely to configured default model
    fetchMock.mockResolvedValueOnce(Response.json({ data: [null, {}, { id: '   ' }] }));
    const emptyValidRes = await GET(new Request('https://calendai.tduong.online/api/models'));
    expect(emptyValidRes.status).toBe(200);
    expect(emptyValidRes.headers.get('Cache-Control')).toBe('no-store');
    const emptyValidJson = await emptyValidRes.json();
    expect(emptyValidJson).toMatchObject({
      success: false,
      defaultModel: 'provider/env-primary',
      total: 1,
    });
    expect(emptyValidJson.models).toHaveLength(1);
    expect(emptyValidJson.models[0].id).toBe('provider/env-primary');
  });

  it('sanitizes errors and avoids returning empty-id fallback model on GET /api/models', async () => {
    activeCookieToken = await encryptSession(makeSession('admin@example.com', 'u-admin'), TEST_SECRET);
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValueOnce(new Error('INTERNAL_UPSTREAM_SECRET_500'))
    );

    const { GET } = await import('@/app/api/models/route');
    const upstreamErrRes = await GET(new Request('https://calendai.tduong.online/api/models'));
    expect(upstreamErrRes.status).toBe(200);
    expect(upstreamErrRes.headers.get('Cache-Control')).toBe('no-store');
    const upstreamErrText = await upstreamErrRes.text();
    expect(upstreamErrText).not.toContain('INTERNAL_UPSTREAM_SECRET_500');
    expect(upstreamErrText).not.toContain('status 500');
    const upstreamErrJson = JSON.parse(upstreamErrText);
    expect(upstreamErrJson).toMatchObject({
      success: false,
      defaultModel: 'provider/env-primary',
      total: 1,
    });
    expect(upstreamErrJson.models[0].id).toBe('provider/env-primary');
    expect(upstreamErrJson.error).toBeTypeOf('string');

    // Missing AI_API_KEY & AI_MODEL -> exercise the actual getServerSession resolver without mocking it
    const adminCookie = await encryptSession(makeSession('admin@example.com', 'u-admin'), TEST_SECRET);
    const adminBearer = await encryptMobileSession(makeMobileSession('admin@example.com', 'm-admin'), TEST_SECRET);
    const memberCookie = await encryptSession(makeSession('member@example.com', 'u-member'), TEST_SECRET);
    const memberBearer = await encryptMobileSession(makeMobileSession('member@example.com', 'm-member'), TEST_SECRET);

    vi.stubEnv('AI_API_KEY', '');
    vi.stubEnv('AI_MODEL', '');
    vi.stubEnv('OPENROUTER_API_KEY', '');
    vi.stubEnv('OPENROUTER_MODEL', '');

    const missingAiFetchSpy = vi.fn();
    vi.stubGlobal('fetch', missingAiFetchSpy);

    const assertNoLeakAndNoStore = async (res: Response, expectedStatus: number) => {
      expect(res.status).toBe(expectedStatus);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      const text = await res.text();
      expect(text).not.toContain('AI_API_KEY');
      expect(text).not.toContain('AI_MODEL');
      expect(text).not.toContain('SESSION_SECRET');
      expect(text).not.toContain('EnvSchema');
      expect(text).not.toContain(TEST_SECRET);
      return JSON.parse(text) as Record<string, unknown>;
    };

    // 1. Legitimate admin web cookie resolves through actual getServerSession -> 503 (not 403)
    activeCookieToken = adminCookie;
    const adminCookieMissingEnvJson = await assertNoLeakAndNoStore(
      await GET(new Request('https://calendai.tduong.online/api/models')),
      503
    );
    expect(adminCookieMissingEnvJson).toMatchObject({
      success: false,
      defaultModel: '',
      total: 0,
      models: [],
    });

    // 2. Legitimate admin mobile Bearer resolves through actual getServerSession -> 503 (not 403)
    activeCookieToken = undefined;
    const adminBearerMissingEnvJson = await assertNoLeakAndNoStore(
      await GET(
        new Request('https://calendai.tduong.online/api/models', {
          headers: { Authorization: `Bearer ${adminBearer}` },
        })
      ),
      503
    );
    expect(adminBearerMissingEnvJson).toMatchObject({
      success: false,
      defaultModel: '',
      total: 0,
      models: [],
    });

    // 3. Non-admin web cookie -> still 403
    activeCookieToken = memberCookie;
    expect(
      await assertNoLeakAndNoStore(
        await GET(new Request('https://calendai.tduong.online/api/models')),
        403
      )
    ).toMatchObject({ isAdmin: false });

    // 4. Non-admin mobile Bearer -> still 403
    activeCookieToken = undefined;
    expect(
      await assertNoLeakAndNoStore(
        await GET(
          new Request('https://calendai.tduong.online/api/models', {
            headers: { Authorization: `Bearer ${memberBearer}` },
          })
        ),
        403
      )
    ).toMatchObject({ isAdmin: false });

    // 5. Tampered web cookie -> still 403
    activeCookieToken = 'tampered.cookie.token.value.here';
    expect(
      await assertNoLeakAndNoStore(
        await GET(new Request('https://calendai.tduong.online/api/models')),
        403
      )
    ).toMatchObject({ isAdmin: false });

    // 6. Invalid Bearer even when admin cookie is set -> still 403 (no fallback to cookie)
    activeCookieToken = adminCookie;
    expect(
      await assertNoLeakAndNoStore(
        await GET(
          new Request('https://calendai.tduong.online/api/models', {
            headers: { Authorization: 'Bearer invalid-token' },
          })
        ),
        403
      )
    ).toMatchObject({ isAdmin: false });

    // 7. Guest (no cookie or Bearer) -> still 403
    activeCookieToken = undefined;
    expect(
      await assertNoLeakAndNoStore(
        await GET(new Request('https://calendai.tduong.online/api/models')),
        403
      )
    ).toMatchObject({ isAdmin: false });

    expect(missingAiFetchSpy).not.toHaveBeenCalled();

    // 8. Invalid SESSION_SECRET in production returns 500 (not masked as 403) without leaking secrets
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('SESSION_SECRET', 'short-invalid-secret');
    activeCookieToken = adminCookie;
    const prodCookieErrJson = await assertNoLeakAndNoStore(
      await GET(new Request('https://calendai.tduong.online/api/models')),
      500
    );
    expect(prodCookieErrJson.isAdmin).toBeUndefined();
    expect(prodCookieErrJson.defaultModel).toBeUndefined();

    activeCookieToken = undefined;
    const prodBearerErrJson = await assertNoLeakAndNoStore(
      await GET(
        new Request('https://calendai.tduong.online/api/models', {
          headers: { Authorization: `Bearer ${adminBearer}` },
        })
      ),
      500
    );
    expect(prodBearerErrJson.isAdmin).toBeUndefined();
    expect(prodBearerErrJson.defaultModel).toBeUndefined();
    expect(missingAiFetchSpy).not.toHaveBeenCalled();
  });

  it('renders /admin envLoadError and distinguishes admin 500 vs 403 on /api/admin/config when AI env vars are missing or production SESSION_SECRET is invalid', async () => {
    const adminCookie = await encryptSession(makeSession('admin@example.com', 'u-admin'), TEST_SECRET);
    const adminBearer = await encryptMobileSession(makeMobileSession('admin@example.com', 'm-admin'), TEST_SECRET);
    const memberCookie = await encryptSession(makeSession('member@example.com', 'u-member'), TEST_SECRET);
    const memberBearer = await encryptMobileSession(makeMobileSession('member@example.com', 'm-member'), TEST_SECRET);

    vi.stubEnv('AI_API_KEY', '');
    vi.stubEnv('AI_MODEL', '');
    vi.stubEnv('OPENROUTER_API_KEY', '');
    vi.stubEnv('OPENROUTER_MODEL', '');

    const { proxy } = await import('@/proxy');
    const AdminPage = (await import('@/app/admin/page')).default;
    const { GET, POST } = await import('@/app/api/admin/config/route');

    const assertNoLeakAndNoStore = async (res: Response, expectedStatus: number) => {
      expect(res.status).toBe(expectedStatus);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      const text = await res.text();
      expect(text).not.toContain('AI_API_KEY');
      expect(text).not.toContain('AI_MODEL');
      expect(text).not.toContain('SESSION_SECRET');
      expect(text).not.toContain('EnvSchema');
      expect(text).not.toContain(TEST_SECRET);
      return JSON.parse(text) as Record<string, unknown>;
    };

    // 1. AdminPage renders envLoadError instead of crashing 500 when AI env vars are missing
    const mwAdmin = await proxy(
      new NextRequest('https://calendai.tduong.online/admin', {
        headers: { cookie: `${SESSION_COOKIE_NAME}=${adminCookie}` },
      })
    );
    expect(mwAdmin.status).toBe(200);

    activeCookieToken = adminCookie;
    const adminHtml = renderToStaticMarkup(await AdminPage());
    expect(adminHtml).toContain('Máy chủ chưa cấu hình AI_API_KEY hoặc AI_MODEL đầy đủ.');
    expect(adminHtml).not.toContain('403 — Không có quyền truy cập');

    // Non-admin & guest still see 403 on AdminPage
    activeCookieToken = memberCookie;
    expect(renderToStaticMarkup(await AdminPage())).toContain('403 — Không có quyền truy cập');
    activeCookieToken = undefined;
    expect(renderToStaticMarkup(await AdminPage())).toContain('403 — Không có quyền truy cập');

    // 2. GET /api/admin/config returns 500 with isAdmin: true (not 403 { isAdmin: false }) for verified admin web cookie & mobile Bearer
    activeCookieToken = adminCookie;
    const adminCookieGetJson = await assertNoLeakAndNoStore(
      await GET(new Request('https://calendai.tduong.online/api/admin/config')),
      500
    );
    expect(adminCookieGetJson.isAdmin).toBe(true);
    expect(adminCookieGetJson.error).toBe('Máy chủ chưa được cấu hình AI đầy đủ.');

    activeCookieToken = undefined;
    const adminBearerGetJson = await assertNoLeakAndNoStore(
      await GET(
        new Request('https://calendai.tduong.online/api/admin/config', {
          headers: { Authorization: `Bearer ${adminBearer}` },
        })
      ),
      500
    );
    expect(adminBearerGetJson.isAdmin).toBe(true);
    expect(adminBearerGetJson.error).toBe('Máy chủ chưa được cấu hình AI đầy đủ.');

    // Non-admin, tampered cookie, invalid Bearer, and guest still receive 403 { isAdmin: false }
    activeCookieToken = memberCookie;
    expect(
      await assertNoLeakAndNoStore(
        await GET(new Request('https://calendai.tduong.online/api/admin/config')),
        403
      )
    ).toMatchObject({ isAdmin: false });

    activeCookieToken = undefined;
    expect(
      await assertNoLeakAndNoStore(
        await GET(
          new Request('https://calendai.tduong.online/api/admin/config', {
            headers: { Authorization: `Bearer ${memberBearer}` },
          })
        ),
        403
      )
    ).toMatchObject({ isAdmin: false });

    activeCookieToken = 'tampered.cookie.token.value.here';
    expect(
      await assertNoLeakAndNoStore(
        await GET(new Request('https://calendai.tduong.online/api/admin/config')),
        403
      )
    ).toMatchObject({ isAdmin: false });

    activeCookieToken = adminCookie;
    expect(
      await assertNoLeakAndNoStore(
        await GET(
          new Request('https://calendai.tduong.online/api/admin/config', {
            headers: { Authorization: 'Bearer invalid-token' },
          })
        ),
        403
      )
    ).toMatchObject({ isAdmin: false });

    activeCookieToken = undefined;
    expect(
      await assertNoLeakAndNoStore(
        await GET(new Request('https://calendai.tduong.online/api/admin/config')),
        403
      )
    ).toMatchObject({ isAdmin: false });

    // POST /api/admin/config passes admin auth and fails at provider catalog (503) rather than false 403
    activeCookieToken = adminCookie;
    const adminPostMissingAi = await assertNoLeakAndNoStore(
      await POST(
        new Request('https://calendai.tduong.online/api/admin/config', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: 'https://calendai.tduong.online',
            'Sec-Fetch-Site': 'same-origin',
          },
          body: JSON.stringify({ primaryModel: 'provider/a', fallbackModel: null }),
        })
      ),
      503
    );
    expect(adminPostMissingAi.isAdmin).toBeUndefined();

    // 3. Invalid SESSION_SECRET in production fails closed on proxy/AdminPage and returns 500 (not 403) on GET/POST /api/admin/config
    for (const badSecret of ['short-invalid-secret', DEVELOPMENT_SESSION_KEY]) {
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('SESSION_SECRET', badSecret);

      const mwBadSecret = await proxy(
        new NextRequest('https://calendai.tduong.online/admin', {
          headers: { cookie: `${SESSION_COOKIE_NAME}=${adminCookie}` },
        })
      );
      expect(mwBadSecret.status).toBe(403);

      activeCookieToken = adminCookie;
      await expect(AdminPage()).rejects.toThrow();

      const getProdCookieErr = await assertNoLeakAndNoStore(
        await GET(new Request('https://calendai.tduong.online/api/admin/config')),
        500
      );
      expect(getProdCookieErr.isAdmin).toBeUndefined();

      const postProdCookieErr = await assertNoLeakAndNoStore(
        await POST(
          new Request('https://calendai.tduong.online/api/admin/config', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Origin: 'https://calendai.tduong.online',
              'Sec-Fetch-Site': 'same-origin',
            },
            body: JSON.stringify({ primaryModel: 'provider/a', fallbackModel: null }),
          })
        ),
        500
      );
      expect(postProdCookieErr.isAdmin).toBeUndefined();

      activeCookieToken = undefined;
      const getProdBearerErr = await assertNoLeakAndNoStore(
        await GET(
          new Request('https://calendai.tduong.online/api/admin/config', {
            headers: { Authorization: `Bearer ${adminBearer}` },
          })
        ),
        500
      );
      expect(getProdBearerErr.isAdmin).toBeUndefined();

      const postProdBearerErr = await assertNoLeakAndNoStore(
        await POST(
          new Request('https://calendai.tduong.online/api/admin/config', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Origin: 'https://calendai.tduong.online',
              'Sec-Fetch-Site': 'same-origin',
              Authorization: `Bearer ${adminBearer}`,
            },
            body: JSON.stringify({ primaryModel: 'provider/a', fallbackModel: null }),
          })
        ),
        500
      );
      expect(postProdBearerErr.isAdmin).toBeUndefined();

      // Guest (no cookie or Bearer) still gets 403 { isAdmin: false }
      const guestProdGet = await assertNoLeakAndNoStore(
        await GET(new Request('https://calendai.tduong.online/api/admin/config')),
        403
      );
      expect(guestProdGet).toMatchObject({ isAdmin: false });
    }
  });
});
