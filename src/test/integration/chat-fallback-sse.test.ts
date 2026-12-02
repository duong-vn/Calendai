// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RetryError } from 'ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetChatRateLimit } from '@/lib/chat/rate-limit';

vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: () => undefined,
    set: vi.fn(),
    delete: vi.fn(),
  }),
}));

const TEST_SECRET = 'test_session_secret_key_minimum_32_characters_long_12345';

function makeSseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

function makeSuccessSseResponse(text: string): Response {
  const chunk1 = `data: ${JSON.stringify({
    id: 'chatcmpl-1',
    object: 'chat.completion.chunk',
    created: 1700000000,
    model: 'provider/sse-fallback',
    choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
  })}\n\n`;
  const chunk2 = `data: ${JSON.stringify({
    id: 'chatcmpl-1',
    object: 'chat.completion.chunk',
    created: 1700000000,
    model: 'provider/sse-fallback',
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
  })}\n\n`;
  return makeSseResponse([chunk1, chunk2, 'data: [DONE]\n\n']);
}

function makeErrorSseResponse(
  errorPayload: Record<string, unknown>,
  includeOpenRouterComment = true
): Response {
  const chunks: string[] = [];
  if (includeOpenRouterComment) {
    chunks.push(': OPENROUTER PROCESSING\n\n');
  }
  chunks.push(`data: ${JSON.stringify({ error: errorPayload })}\n\n`);
  chunks.push('data: [DONE]\n\n');
  return makeSseResponse(chunks);
}

function makeChatRequest(signal?: AbortSignal): Request {
  return new Request('https://calendai.tduong.online/api/chat', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://calendai.tduong.online',
      'Sec-Fetch-Site': 'same-origin',
    },
    signal,
    body: JSON.stringify({
      messages: [{ role: 'user', content: 'Xin chào' }],
    }),
  });
}

function extractRequestedModel(init?: RequestInit): string {
  const rawBody = typeof init?.body === 'string' ? init.body : '';
  const parsed = JSON.parse(rawBody) as { model?: string };
  return parsed.model ?? '';
}

describe('POST /api/chat real createOpenAI SSE & network fallback integration', () => {
  let tempDir: string;
  let configPath: string;
  let infoSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
    resetChatRateLimit();

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'calendai-chat-sse-fallback-'));
    configPath = path.join(tempDir, 'admin-config.json');

    vi.stubEnv('AI_API_KEY', 'test-ai-key');
    vi.stubEnv('AI_MODEL', 'provider/sse-primary');
    vi.stubEnv('AI_FALLBACK_MODEL', 'provider/sse-fallback');
    vi.stubEnv('AI_BASE_URL', 'https://ai.example.test/v1');
    vi.stubEnv('SESSION_SECRET', TEST_SECRET);
    vi.stubEnv('ADMIN_CONFIG_PATH', configPath);

    infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    infoSpy.mockRestore();
    warnSpy.mockRestore();
    try {
      const { resetAdminModelConfigCache } = await import('@/lib/ai/admin-config');
      resetAdminModelConfigCache();
    } catch {
      // ignore
    }
    resetChatRateLimit();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('falls back once when OpenRouter/OpenAI SSE returns error.code 502 or 429 (numeric and string)', async () => {
    const { POST } = await import('@/app/api/chat/route');

    for (const code of [502, 429, '502', '429'] as const) {
      resetChatRateLimit();
      const requestedModels: string[] = [];

      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
          const model = extractRequestedModel(init);
          requestedModels.push(model);
          if (model === 'provider/sse-primary') {
            return makeErrorSseResponse({
              message: `Upstream failure ${String(code)}`,
              code,
            });
          }
          if (model === 'provider/sse-fallback') {
            return makeSuccessSseResponse(`Phản hồi từ fallback cho mã ${String(code)}`);
          }
          throw new Error(`Unexpected model: ${model}`);
        })
      );

      const res = await POST(makeChatRequest());
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toContain(`Phản hồi từ fallback cho mã ${String(code)}`);
      expect(requestedModels).toEqual(['provider/sse-primary', 'provider/sse-fallback']);
    }
  });

  it('returns 503 with Vietnamese message and no-store when SSE 503 occurs without fallback or when fallback also fails with SSE 502', async () => {
    const { POST } = await import('@/app/api/chat/route');

    // Case 1: No fallbackModel configured
    vi.stubEnv('AI_FALLBACK_MODEL', '');
    const requestedNoFallback: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        const model = extractRequestedModel(init);
        requestedNoFallback.push(model);
        return makeErrorSseResponse({
          message: 'secret-upstream-503-diagnostic',
          code: 503,
        });
      })
    );

    const resNoFallback = await POST(makeChatRequest());
    expect(resNoFallback.status).toBe(503);
    expect(resNoFallback.headers.get('Cache-Control')).toBe('no-store');
    const bodyNoFallback = await resNoFallback.text();
    expect(bodyNoFallback).not.toContain('secret-upstream-503-diagnostic');
    expect((JSON.parse(bodyNoFallback) as { error: string }).error).toMatch(
      /quá tải|không phản hồi|thử lại/i
    );
    expect(requestedNoFallback).toEqual(['provider/sse-primary']);

    // Case 2: Both primary (503) and fallback (502) fail
    resetChatRateLimit();
    vi.stubEnv('AI_FALLBACK_MODEL', 'provider/sse-fallback');
    const requestedBothFail: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        const model = extractRequestedModel(init);
        requestedBothFail.push(model);
        if (model === 'provider/sse-primary') {
          return makeErrorSseResponse({ message: 'primary-secret-503', code: 503 });
        }
        return makeErrorSseResponse({ message: 'fallback-secret-502', code: 502 });
      })
    );

    const resBothFail = await POST(makeChatRequest());
    expect(resBothFail.status).toBe(503);
    expect(resBothFail.headers.get('Cache-Control')).toBe('no-store');
    const bodyBothFail = await resBothFail.text();
    expect(bodyBothFail).not.toContain('primary-secret-503');
    expect(bodyBothFail).not.toContain('fallback-secret-502');
    expect((JSON.parse(bodyBothFail) as { error: string }).error).toMatch(
      /quá tải|không phản hồi|thử lại/i
    );
    expect(requestedBothFail).toEqual(['provider/sse-primary', 'provider/sse-fallback']);
  });

  it('falls back once on transient network/socket errors before stream starts and returns 503 if no fallback exists', async () => {
    const { POST } = await import('@/app/api/chat/route');

    for (const code of [
      'ECONNRESET',
      'ECONNREFUSED',
      'UND_ERR_SOCKET',
      'EAI_AGAIN',
      'ENOTFOUND',
    ] as const) {
      resetChatRateLimit();
      const requestedModels: string[] = [];

      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
          const model = extractRequestedModel(init);
          requestedModels.push(model);
          if (model === 'provider/sse-primary') {
            const cause = Object.assign(new Error('socket hang up'), { code });
            throw Object.assign(new TypeError('fetch failed'), { cause });
          }
          return makeSuccessSseResponse(`Phản hồi sau lỗi mạng ${code}`);
        })
      );

      const res = await POST(makeChatRequest());
      expect(res.status).toBe(200);
      expect(await res.text()).toContain(`Phản hồi sau lỗi mạng ${code}`);
      expect(requestedModels).toEqual(['provider/sse-primary', 'provider/sse-fallback']);
    }

    // AggregateError wrapping ECONNREFUSED inside TypeError('fetch failed')
    resetChatRateLimit();
    const aggregateRequested: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        const model = extractRequestedModel(init);
        aggregateRequested.push(model);
        if (model === 'provider/sse-primary') {
          const inner = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
          const cause = new AggregateError([inner], 'All connection attempts failed');
          throw Object.assign(new TypeError('fetch failed'), { cause });
        }
        return makeSuccessSseResponse('Phản hồi sau AggregateError');
      })
    );

    const aggRes = await POST(makeChatRequest());
    expect(aggRes.status).toBe(200);
    expect(await aggRes.text()).toContain('Phản hồi sau AggregateError');
    expect(aggregateRequested).toEqual(['provider/sse-primary', 'provider/sse-fallback']);

    // ECONNRESET without fallbackModel -> 503 Vietnamese message + no-store
    resetChatRateLimit();
    vi.stubEnv('AI_FALLBACK_MODEL', '');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const cause = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        throw Object.assign(new TypeError('fetch failed'), { cause });
      })
    );

    const noFallbackNetRes = await POST(makeChatRequest());
    expect(noFallbackNetRes.status).toBe(503);
    expect(noFallbackNetRes.headers.get('Cache-Control')).toBe('no-store');
    const noFallbackNetJson = (await noFallbackNetRes.json()) as { error: string };
    expect(noFallbackNetJson.error).toMatch(/quá tải|không phản hồi|thử lại/i);
  });

  it('falls back when HTTP error code 502 or 429 is nested in cause or RetryError.lastError', async () => {
    const { POST } = await import('@/app/api/chat/route');

    // Nested cause with string code '502'
    const causeModels: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        const model = extractRequestedModel(init);
        causeModels.push(model);
        if (model === 'provider/sse-primary') {
          throw new Error('outer failure', { cause: { code: '502' } });
        }
        return makeSuccessSseResponse('Phản hồi sau cause 502');
      })
    );

    const causeRes = await POST(makeChatRequest());
    expect(causeRes.status).toBe(200);
    expect(await causeRes.text()).toContain('Phản hồi sau cause 502');
    expect(causeModels).toEqual(['provider/sse-primary', 'provider/sse-fallback']);

    // RetryError with lastError carrying numeric code 429
    resetChatRateLimit();
    const retryModels: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        const model = extractRequestedModel(init);
        retryModels.push(model);
        if (model === 'provider/sse-primary') {
          const lastError = { message: 'rate limited', code: 429 };
          throw new RetryError({
            message: 'retry exhausted',
            reason: 'maxRetriesExceeded',
            errors: [lastError],
          });
        }
        return makeSuccessSseResponse('Phản hồi sau RetryError 429');
      })
    );

    const retryRes = await POST(makeChatRequest());
    expect(retryRes.status).toBe(200);
    expect(await retryRes.text()).toContain('Phản hồi sau RetryError 429');
    expect(retryModels).toEqual(['provider/sse-primary', 'provider/sse-fallback']);
  });

  it('does not fall back on non-retryable 4xx SSE errors (400, 401, 403, 404, or string "400" with timeout wording)', async () => {
    const { POST } = await import('@/app/api/chat/route');

    const cases: Array<{ code: number | string; message: string }> = [
      { code: 400, message: 'Invalid request' },
      { code: 401, message: 'Unauthorized' },
      { code: 403, message: 'Forbidden' },
      { code: 404, message: 'Not found' },
      { code: '400', message: 'Invalid timeout parameter' },
    ];

    for (const testCase of cases) {
      resetChatRateLimit();
      const requestedModels: string[] = [];

      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
          const model = extractRequestedModel(init);
          requestedModels.push(model);
          return makeErrorSseResponse({
            message: testCase.message,
            code: testCase.code,
          });
        })
      );

      const res = await POST(makeChatRequest());
      expect(res.status).toBe(500);
      expect(requestedModels).toEqual(['provider/sse-primary']);
    }
  });

  it('does not fall back when client request is already aborted', async () => {
    const { POST } = await import('@/app/api/chat/route');

    // Case 1: SSE 502 with aborted request signal
    const requestedSse: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        const model = extractRequestedModel(init);
        requestedSse.push(model);
        return makeErrorSseResponse({ message: 'Upstream failure 502', code: 502 });
      })
    );

    const abort1 = new AbortController();
    abort1.abort();
    const res1 = await POST(makeChatRequest(abort1.signal));
    expect(res1.status).toBe(500);
    expect(requestedSse).not.toContain('provider/sse-fallback');

    // Case 2: ECONNRESET with aborted request signal
    resetChatRateLimit();
    const requestedNet: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        const model = extractRequestedModel(init);
        requestedNet.push(model);
        const cause = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        throw Object.assign(new TypeError('fetch failed'), { cause });
      })
    );

    const abort2 = new AbortController();
    abort2.abort();
    const res2 = await POST(makeChatRequest(abort2.signal));
    expect(res2.status).toBe(500);
    expect(requestedNet).not.toContain('provider/sse-fallback');
  });
});
