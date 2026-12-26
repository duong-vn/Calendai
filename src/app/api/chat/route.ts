import { APICallError, RetryError, streamText } from 'ai';
import { z } from 'zod';
import { getAdminModelConfig } from '@/lib/ai/admin-config';
import { getChatModel } from '@/lib/ai/provider';
import { buildSystemPrompt } from '@/lib/ai/system-prompt';
import { createCalendarTools } from '@/lib/ai/tools';
import { requireJsonContentType, requireSameOrigin } from '@/lib/auth/request-guards';
import { authErrorResponse, getServerSession, getValidAccessToken } from '@/lib/auth/server-session';
import { isBearerSessionRequest } from '@/lib/calendar/calendar-auth';
import { checkChatRateLimit } from '@/lib/chat/rate-limit';
import {
  MAX_CHAT_MESSAGE_LENGTH,
  MAX_CHAT_MESSAGES,
  MAX_CHAT_REQUEST_BYTES,
} from '@/lib/chat/errors';
import { getServerEnv } from '@/lib/env';

const ToolCallBaseSchema = z.object({
  toolCallId: z.string(),
  toolName: z.string(),
  step: z.number().int().nonnegative().optional(),
});
const ToolCallSchema = ToolCallBaseSchema.extend({
  args: z.record(z.unknown()),
});
const CompletedToolInvocationSchema = ToolCallSchema.extend({
  state: z.literal('result'),
  result: z.unknown(),
});
const ToolInvocationSchema = z.discriminatedUnion('state', [
  ToolCallBaseSchema.extend({
    state: z.literal('partial-call'),
    args: z.unknown().optional(),
  }),
  ToolCallSchema.extend({ state: z.literal('call') }),
  CompletedToolInvocationSchema,
]);
const MessagePartSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({ type: z.literal('tool-invocation'), toolInvocation: ToolInvocationSchema }),
  z.object({ type: z.literal('step-start') }),
  z.object({
    type: z.literal('reasoning'),
    reasoning: z.string(),
    details: z.array(z.discriminatedUnion('type', [
      z.object({ type: z.literal('text'), text: z.string(), signature: z.string().optional() }),
      z.object({ type: z.literal('redacted'), data: z.string() }),
    ])),
  }),
  z.object({
    type: z.literal('source'),
    source: z.object({ sourceType: z.literal('url'), id: z.string(), url: z.string(), title: z.string().optional() }),
  }),
]);

const ChatRequestSchema = z.object({
  messages: z.array(z.object({
    role: z.enum(['user', 'assistant']),
    content: z.string().max(MAX_CHAT_MESSAGE_LENGTH),
    // Attachments and file parts are unsupported; never let the SDK download client URLs.
    experimental_attachments: z.never().optional(),
    toolInvocations: z.array(ToolInvocationSchema).optional(),
    parts: z.array(MessagePartSchema).optional(),
  })).min(1).max(MAX_CHAT_MESSAGES),
});

const MODEL_STREAM_START_TIMEOUT_MS = 25_000;
const AI_UNAVAILABLE_MESSAGE = 'Dịch vụ AI hiện tạm thời quá tải hoặc không phản hồi. Vui lòng thử lại sau.';

class ModelStreamAttemptError extends Error {
  constructor(
    public readonly causeError: unknown,
    public readonly timedOut = false
  ) {
    super('Model stream attempt failed');
    this.name = 'ModelStreamAttemptError';
  }
}

const TRANSIENT_NETWORK_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'UND_ERR_SOCKET',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ECONNABORTED',
  'UND_ERR_CLOSED',
  'UND_ERR_DESTROYED',
  'UND_ERR_BODY_TIMEOUT',
]);

function parseHttpErrorStatusCode(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 400 && value <= 599 ? value : undefined;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^[45]\d{2}$/.test(trimmed)) {
      return Number(trimmed);
    }
  }
  return undefined;
}

function getNestedErrors(error: unknown): unknown[] {
  if (!error || typeof error !== 'object') return [];
  const record = error as Record<string, unknown>;
  const nested: unknown[] = [];
  if (RetryError.isInstance(error) && error.lastError) {
    nested.push(error.lastError);
  }
  if (record.lastError) nested.push(record.lastError);
  if (record.cause) nested.push(record.cause);
  if (record.error) nested.push(record.error);
  if (record.data) nested.push(record.data);
  if (Array.isArray(record.errors)) {
    nested.push(...record.errors);
  }
  return nested;
}

function getErrorStatusCode(error: unknown, seen = new Set<object>()): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  if (seen.has(error)) return undefined;
  seen.add(error);

  if (APICallError.isInstance(error)) {
    const apiStatus = parseHttpErrorStatusCode(error.statusCode);
    if (apiStatus !== undefined) return apiStatus;
  }

  const record = error as Record<string, unknown>;
  const direct =
    parseHttpErrorStatusCode(record.statusCode) ??
    parseHttpErrorStatusCode(record.status) ??
    parseHttpErrorStatusCode(record.code);
  if (direct !== undefined) return direct;

  for (const nested of getNestedErrors(error)) {
    const status = getErrorStatusCode(nested, seen);
    if (status !== undefined) return status;
  }
  return undefined;
}

function isTimeoutLikeError(error: unknown, seen = new Set<object>()): boolean {
  if (!error || typeof error !== 'object') return false;
  if (seen.has(error)) return false;
  seen.add(error);

  const record = error as Record<string, unknown>;
  const name = typeof record.name === 'string' ? record.name : '';
  const code = typeof record.code === 'string' ? record.code.trim().toUpperCase() : '';
  const message = typeof record.message === 'string' ? record.message : '';
  if (
    name === 'TimeoutError' ||
    code === 'ETIMEDOUT' ||
    code === 'UND_ERR_HEADERS_TIMEOUT' ||
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    code === 'UND_ERR_BODY_TIMEOUT' ||
    /timeout|timed out/i.test(message)
  ) {
    return true;
  }
  for (const nested of getNestedErrors(error)) {
    if (isTimeoutLikeError(nested, seen)) return true;
  }
  return false;
}

function isAbortLikeError(error: unknown, seen = new Set<object>()): boolean {
  if (!error || typeof error !== 'object') return false;
  if (seen.has(error)) return false;
  seen.add(error);

  const record = error as Record<string, unknown>;
  const name = typeof record.name === 'string' ? record.name : '';
  const code = typeof record.code === 'string' ? record.code.trim().toUpperCase() : '';
  if (name === 'AbortError' || code === 'ABORT_ERR') {
    return true;
  }
  for (const nested of getNestedErrors(error)) {
    if (isAbortLikeError(nested, seen)) return true;
  }
  return false;
}

function isTransientNetworkError(error: unknown, seen = new Set<object>()): boolean {
  if (!error || typeof error !== 'object') return false;
  if (seen.has(error)) return false;
  seen.add(error);

  const record = error as Record<string, unknown>;
  const code = typeof record.code === 'string' ? record.code.trim().toUpperCase() : '';
  const message = typeof record.message === 'string' ? record.message : '';
  if (code && TRANSIENT_NETWORK_ERROR_CODES.has(code)) {
    return true;
  }
  if (/socket hang up|other side closed/i.test(message)) {
    return true;
  }

  const nestedErrors = getNestedErrors(error);
  for (const nested of nestedErrors) {
    if (isTransientNetworkError(nested, seen)) return true;
  }

  if (
    error instanceof TypeError &&
    /^fetch failed$/i.test(message.trim()) &&
    nestedErrors.length === 0
  ) {
    return true;
  }

  return false;
}

function isFallbackEligibleError(error: unknown, timedOut: boolean, requestAborted: boolean): boolean {
  if (requestAborted) return false;
  if (timedOut) return true;
  const statusCode = getErrorStatusCode(error);
  if (statusCode !== undefined) {
    return statusCode === 429 || (statusCode >= 500 && statusCode <= 599);
  }
  if (isAbortLikeError(error)) return false;
  return isTimeoutLikeError(error) || isTransientNetworkError(error);
}

async function readChunkWithTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number
): Promise<{ result: ReadableStreamReadResult<Uint8Array>; timedOut: boolean }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reader.read().then((result) => ({ result, timedOut: false })),
      new Promise<{ result: ReadableStreamReadResult<Uint8Array>; timedOut: boolean }>((resolve) => {
        timer = setTimeout(() => {
          resolve({ result: { done: true, value: undefined }, timedOut: true });
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function runModelStream(
  modelId: string,
  system: string,
  messages: SanitizedChatMessage[],
  tools: ReturnType<typeof createCalendarTools>,
  abortSignal: AbortSignal
): Promise<Response> {
  const model = getChatModel(modelId);
  const attemptController = new AbortController();
  let abortLinkCleaned = false;
  const onExternalAbort = () => {
    attemptController.abort(abortSignal.reason);
  };
  const cleanupAbortLink = () => {
    if (abortLinkCleaned) return;
    abortLinkCleaned = true;
    abortSignal.removeEventListener('abort', onExternalAbort);
  };

  if (abortSignal.aborted) {
    attemptController.abort(abortSignal.reason);
    abortLinkCleaned = true;
  } else {
    abortSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  let capturedError: unknown = null;
  let dataResponse: Response;
  try {
    const result = streamText({
      model,
      system,
      messages,
      tools,
      maxSteps: 3, // Bounded multi-step execution
      maxTokens: 4000,
      maxRetries: 0,
      abortSignal: attemptController.signal,
    });

    dataResponse = result.toDataStreamResponse({
      getErrorMessage: (err) => {
        capturedError = err;
        return 'Không thể nhận phản hồi AI. Vui lòng thử lại.';
      },
    });
  } catch (error) {
    attemptController.abort(error);
    cleanupAbortLink();
    throw error;
  }

  if (!dataResponse.body) {
    cleanupAbortLink();
    return dataResponse;
  }

  const reader = dataResponse.body.getReader();
  const decoder = new TextDecoder();
  const bufferedChunks: Uint8Array[] = [];
  let linePrefix = '';
  let streamDone = false;
  const startDeadline = Date.now() + MODEL_STREAM_START_TIMEOUT_MS;

  try {
    while (true) {
      const remainingMs = startDeadline - Date.now();
      if (remainingMs <= 0) {
        const timeoutErr = new Error('Model response timed out');
        attemptController.abort(timeoutErr);
        cleanupAbortLink();
        await reader.cancel().catch(() => undefined);
        throw new ModelStreamAttemptError(timeoutErr, true);
      }

      const { result: readResult, timedOut } = await readChunkWithTimeout(reader, remainingMs);

      if (timedOut) {
        const timeoutErr = new Error('Model response timed out');
        attemptController.abort(timeoutErr);
        cleanupAbortLink();
        await reader.cancel().catch(() => undefined);
        throw new ModelStreamAttemptError(timeoutErr, true);
      }

      if (capturedError !== null) {
        attemptController.abort(capturedError);
        cleanupAbortLink();
        await reader.cancel().catch(() => undefined);
        throw new ModelStreamAttemptError(capturedError, false);
      }

      if (readResult.done) {
        const tail = decoder.decode();
        const finalCombined = linePrefix + tail;
        const finalLines = finalCombined.split('\n');
        if (
          finalLines.some((line) => line.startsWith('3:')) ||
          linePrefix.startsWith('3:') ||
          capturedError !== null
        ) {
          const streamErr = capturedError ?? new Error('Stream error');
          attemptController.abort(streamErr);
          cleanupAbortLink();
          throw new ModelStreamAttemptError(streamErr, false);
        }
        streamDone = true;
        cleanupAbortLink();
        break;
      }

      const chunk = readResult.value;
      const text = decoder.decode(chunk, { stream: true });
      const combined = linePrefix + text;
      const lines = combined.split('\n');
      linePrefix = lines.pop() ?? '';

      const hasErrorPart = lines.some((line) => line.startsWith('3:')) || linePrefix.startsWith('3:');
      if (hasErrorPart || capturedError !== null) {
        const streamErr = capturedError ?? new Error('Stream error');
        attemptController.abort(streamErr);
        cleanupAbortLink();
        await reader.cancel().catch(() => undefined);
        throw new ModelStreamAttemptError(streamErr, false);
      }

      bufferedChunks.push(chunk);

      // Buffer step-start header frames (`f:...`) and partial `f:`/`3:` prefixes so pre-content errors are still caught.
      const hasContentOrData = lines.some(
        (line) => line.length > 0 && !line.startsWith('f:') && !line.startsWith('3:')
      );
      const prefixReady =
        linePrefix.length >= 2 && !linePrefix.startsWith('f:') && !linePrefix.startsWith('3:');
      if (hasContentOrData || prefixReady) {
        break;
      }
    }
  } catch (error) {
    if (error instanceof ModelStreamAttemptError) {
      throw error;
    }
    attemptController.abort(error);
    cleanupAbortLink();
    await reader.cancel().catch(() => undefined);
    throw new ModelStreamAttemptError(error, false);
  }

  const combinedStream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of bufferedChunks) {
        controller.enqueue(chunk);
      }
      if (streamDone) {
        controller.close();
      }
    },
    async pull(controller) {
      if (streamDone) {
        controller.close();
        return;
      }
      try {
        const { done, value } = await reader.read();
        if (done) {
          cleanupAbortLink();
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        attemptController.abort(error);
        cleanupAbortLink();
        controller.error(error);
      }
    },
    cancel(reason) {
      attemptController.abort(reason);
      cleanupAbortLink();
      return reader.cancel(reason);
    },
  });

  return new Response(combinedStream, {
    status: dataResponse.status,
    statusText: dataResponse.statusText,
    headers: dataResponse.headers,
  });
}

type CompletedToolInvocation = z.infer<typeof CompletedToolInvocationSchema>;
type ChatMessageInput = z.infer<typeof ChatRequestSchema>['messages'][number];
type ChatMessagePart = NonNullable<ChatMessageInput['parts']>[number];
type SanitizedMessagePart =
  | Exclude<ChatMessagePart, { type: 'tool-invocation' }>
  | { type: 'tool-invocation'; toolInvocation: CompletedToolInvocation };
type SanitizedChatMessage = Omit<ChatMessageInput, 'toolInvocations' | 'parts'> & {
  toolInvocations?: CompletedToolInvocation[];
  parts?: SanitizedMessagePart[];
};

function isCompletedToolInvocation(
  tool: z.infer<typeof ToolInvocationSchema>
): tool is CompletedToolInvocation {
  return tool.state === 'result';
}

function isSanitizedMessagePart(part: ChatMessagePart): part is SanitizedMessagePart {
  return part.type !== 'tool-invocation' || isCompletedToolInvocation(part.toolInvocation);
}

function hasRenderableAssistantPart(parts: SanitizedMessagePart[]): boolean {
  return parts.some(
    (part) =>
      (part.type === 'text' && part.text.length > 0) ||
      (part.type === 'reasoning' && part.details.length > 0) ||
      part.type === 'tool-invocation'
  );
}

function sanitizeMessagesForStream(messages: ChatMessageInput[]): SanitizedChatMessage[] {
  const sanitized: SanitizedChatMessage[] = [];

  for (const message of messages) {
    const completedTools = message.toolInvocations?.filter(isCompletedToolInvocation);
    const filteredParts = message.parts?.filter(isSanitizedMessagePart);

    if (message.role !== 'assistant') {
      sanitized.push({
        role: message.role,
        content: message.content,
        ...(completedTools ? { toolInvocations: completedTools } : {}),
        ...(filteredParts ? { parts: filteredParts } : {}),
      });
      continue;
    }

    const hasIncompleteTool =
      message.toolInvocations?.some((tool) => !isCompletedToolInvocation(tool)) ?? false;
    const hasIncompletePart =
      message.parts?.some((part) => !isSanitizedMessagePart(part)) ?? false;

    if (!hasIncompleteTool && !hasIncompletePart) {
      sanitized.push({
        role: message.role,
        content: message.content,
        ...(completedTools ? { toolInvocations: completedTools } : {}),
        ...(filteredParts ? { parts: filteredParts } : {}),
      });
      continue;
    }

    const nextToolInvocations =
      completedTools && completedTools.length > 0 ? completedTools : undefined;
    const nextParts =
      filteredParts && hasRenderableAssistantPart(filteredParts) ? filteredParts : undefined;

    if (!message.content && !nextToolInvocations && !nextParts) {
      continue;
    }

    sanitized.push({
      role: message.role,
      content: message.content,
      ...(nextToolInvocations ? { toolInvocations: nextToolInvocations } : {}),
      ...(nextParts ? { parts: nextParts } : {}),
    });
  }

  if (sanitized.length === 0) {
    return [{ role: 'assistant', content: '' }];
  }

  return sanitized;
}

export async function POST(req: Request) {
  try {
    const contentTypeError = requireJsonContentType(req);
    if (contentTypeError) return contentTypeError;
    const originError = requireSameOrigin(req, 'Nguồn yêu cầu hội thoại không hợp lệ.', {
      'Cache-Control': 'no-store',
    });
    if (originError) return originError;

    const body = await req.text();
    if (new TextEncoder().encode(body).length > MAX_CHAT_REQUEST_BYTES) {
      return Response.json({ error: 'Hội thoại quá dài. Vui lòng bắt đầu hội thoại mới.' }, { status: 413 });
    }
    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      return Response.json({ error: 'Yêu cầu JSON không hợp lệ.' }, { status: 400 });
    }
    const parsed = ChatRequestSchema.safeParse(json);
    if (!parsed.success) {
      return new Response(
        JSON.stringify({ error: 'Định dạng messages không hợp lệ' }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      );
    }

    const { messages: rawMessages } = parsed.data;
    const messages = sanitizeMessagesForStream(rawMessages);

    // Kiểm tra cấu hình API Key
    try {
      getServerEnv();
    } catch {
      const msg = 'Máy chủ chưa được cấu hình AI đầy đủ.';
      return new Response(
        JSON.stringify({ error: msg }),
        { status: 500, headers: { 'Content-Type': 'application/json' } }
      );
    }

    const session = await getServerSession(req);
    let activeSession = session;
    let validAccessToken: string | null = null;
    let initialAccessError: unknown;
    if (session) {
      try {
        const { accessToken, updatedSession } = await getValidAccessToken(session, req);
        validAccessToken = accessToken;
        if (updatedSession) {
          activeSession = updatedSession;
        }
      } catch (error) {
        if (isBearerSessionRequest(session, req)) {
          const authResponse = authErrorResponse(error);
          if (authResponse) return authResponse;
          return Response.json({ error: 'Vui lòng kết nối lại tài khoản Google.', code: 'AUTH_REQUIRED' }, { status: 401 });
        }
        // Keep Web chat available and report the error only if Calendar is queried.
        initialAccessError = error;
      }
    }

    const rateLimit = checkChatRateLimit(req, Boolean(activeSession));
    if (!rateLimit.allowed) {
      return Response.json(
        { error: 'Bạn đang gửi tin nhắn quá nhanh. Vui lòng chờ một chút rồi thử lại.' },
        {
          status: 429,
          headers: {
            'Cache-Control': 'no-store',
            'Retry-After': String(rateLimit.retryAfterSeconds),
          },
        }
      );
    }

    const systemPrompt = buildSystemPrompt(activeSession?.user?.email);
    const tools = createCalendarTools(activeSession, validAccessToken, { request: req, initialAccessError });
    const { primaryModel, fallbackModel } = getAdminModelConfig();

    try {
      const response = await runModelStream(primaryModel, systemPrompt, messages, tools, req.signal);
      console.info('[chat] model served:', primaryModel);
      return response;
    } catch (primaryError) {
      const causeError =
        primaryError instanceof ModelStreamAttemptError ? primaryError.causeError : primaryError;
      const timedOut =
        primaryError instanceof ModelStreamAttemptError ? primaryError.timedOut : false;

      if (!isFallbackEligibleError(causeError, timedOut, req.signal.aborted)) {
        throw causeError;
      }

      if (!fallbackModel || fallbackModel === primaryModel) {
        return Response.json(
          { error: AI_UNAVAILABLE_MESSAGE },
          { status: 503, headers: { 'Cache-Control': 'no-store' } }
        );
      }

      console.warn('[chat] primary model failed, retrying with fallback:', primaryModel, '->', fallbackModel);

      try {
        const fallbackResponse = await runModelStream(
          fallbackModel,
          systemPrompt,
          messages,
          tools,
          req.signal
        );
        console.info('[chat] model served (fallback):', fallbackModel);
        return fallbackResponse;
      } catch {
        return Response.json(
          { error: AI_UNAVAILABLE_MESSAGE },
          { status: 503, headers: { 'Cache-Control': 'no-store' } }
        );
      }
    }
  } catch (error) {
    const authResponse = authErrorResponse(error);
    if (authResponse) return authResponse;
    const message = 'Lỗi máy chủ khi xử lý hội thoại AI. Vui lòng thử lại.';
    return new Response(
      JSON.stringify({ error: message }),
      { status: 500, headers: { 'Content-Type': 'application/json' } }
    );
  }
}
