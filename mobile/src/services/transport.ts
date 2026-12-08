import { fetch as expoFetch } from 'expo/fetch';

export function trustedOrigin(input: string): string {
  const url = new URL(input);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Địa chỉ API phải là HTTPS origin, không có đường dẫn hoặc thông tin đăng nhập.');
  }
  return url.origin;
}

export const API_ORIGIN = trustedOrigin(process.env.EXPO_PUBLIC_API_URL || 'https://calendai.tduong.online');
export type Fetcher = typeof globalThis.fetch;

// Expo SDK 52 does not implement RequestInit.redirect. The checked-in native patch
// rejects redirects before the next request (including exchange codes and Bearer).
export const nativeFetch: Fetcher = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (new URL(url).origin !== API_ORIGIN || !url.startsWith(`${API_ORIGIN}/api/`)) {
    throw new Error('Đã chặn yêu cầu đến địa chỉ API không tin cậy.');
  }
  const method = (init?.method || 'GET').toUpperCase();
  const body = (method === 'POST' || method === 'PUT' || method === 'PATCH') && (init?.body === undefined || init?.body === null)
    ? '{}'
    : init?.body ?? undefined;
  const response = await expoFetch(url, { ...init, body, signal: init?.signal ?? undefined, credentials: 'omit' });
  if (response.status >= 300 && response.status < 400 || response.redirected || response.url && new URL(response.url).origin !== API_ORIGIN) {
    throw new Error('Máy chủ chuyển hướng yêu cầu. Vui lòng kiểm tra địa chỉ API chính thức.');
  }
  return response as unknown as Response;
};

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) { super(message); }
}

export async function readJson(response: Response): Promise<unknown> {
  let value: unknown;
  try { value = await response.json(); } catch { throw new ApiError('Máy chủ trả dữ liệu không hợp lệ. Vui lòng thử lại.', response.status); }
  if (!response.ok) {
    const code = typeof value === 'object' && value !== null && 'code' in value && typeof value.code === 'string' ? value.code : undefined;
    // Never display untrusted server bodies, which may contain auth material.
    const message = response.status === 401 ? 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.'
      : response.status === 403 ? 'Chưa đủ quyền Google Calendar. Vui lòng đăng nhập lại và cấp quyền.'
      : response.status === 409 ? 'Bản thảo đã được gửi với nội dung khác. Hãy tạo bản thảo mới.'
      : response.status === 429 ? 'Bạn đang gửi quá nhanh. Vui lòng chờ một chút rồi thử lại.'
      : 'Không thể hoàn thành yêu cầu. Kiểm tra mạng rồi thử lại.';
    throw new ApiError(message, response.status, code);
  }
  return value;
}

const DEFAULT_MOBILE_CHAT_ERROR =
  'Chưa nhận được phản hồi. Kiểm tra kết nối hoặc đăng nhập lại, rồi thử lại.';
const NETWORK_CHAT_ERROR =
  'Không thể kết nối tới máy chủ. Vui lòng kiểm tra mạng và thử lại.';
const GATEWAY_CHAT_ERROR =
  'Máy chủ hiện tạm thời không phản hồi. Vui lòng thử lại sau.';

function extractRawChatError(error: unknown): string {
  if (typeof error === 'string') return error.trim();
  if (error instanceof Error) return error.message.trim();
  if (
    typeof error === 'object' &&
    error !== null &&
    'message' in error &&
    typeof (error as { message?: unknown }).message === 'string'
  ) {
    return (error as { message: string }).message.trim();
  }
  return '';
}

function normalizeChatError(raw: string, fallback: string, depth = 0): string {
  const text = raw.trim();
  if (!text) return fallback;

  if (depth < 2 && (text.startsWith('{') || text.startsWith('['))) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        !Array.isArray(parsed) &&
        'error' in parsed &&
        typeof (parsed as { error?: unknown }).error === 'string'
      ) {
        return normalizeChatError((parsed as { error: string }).error, fallback, depth + 1);
      }
      return fallback;
    } catch {
      return fallback;
    }
  }

  if (
    text.startsWith('<') &&
    (/<(?:!doctype|html|head|body|title|h[1-6]|p|div|span|pre)\b/i.test(text) ||
      /<\/[a-z]+>/i.test(text))
  ) {
    return GATEWAY_CHAT_ERROR;
  }

  if (
    /^(?:typeerror:\s*)?(?:failed to fetch|load failed|networkerror\b|network request failed|fetch failed|the internet connection appears to be offline\.?|a server with the specified hostname could not be found\.?|unable to resolve host\b|the request timed out\.?)/i.test(
      text
    ) ||
    /\b(?:econnrefused|econnreset|etimedout|enotfound|eai_again|err_network|network error)\b/i.test(
      text
    )
  ) {
    return NETWORK_CHAT_ERROR;
  }

  if (/^(?:401\b[\s:-]*)?unauthorized$/i.test(text)) {
    return 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.';
  }
  if (/^(?:403\b[\s:-]*)?forbidden$/i.test(text)) {
    return 'Bạn không có quyền thực hiện yêu cầu này.';
  }
  if (/^(?:413\b[\s:-]*)?(?:payload too large|request entity too large)$/i.test(text)) {
    return 'Hội thoại quá dài. Vui lòng bắt đầu hội thoại mới.';
  }
  if (/^(?:429\b[\s:-]*)?too many requests$/i.test(text)) {
    return 'Bạn đang gửi tin nhắn quá nhanh. Vui lòng chờ một chút rồi thử lại.';
  }
  if (
    /^(?:(?:500|502|503|504)\b[\s:-]*)?(?:internal server error|bad gateway|service unavailable|gateway time-?out)$/i.test(
      text
    ) ||
    /^(?:failed to fetch the chat response\.?|the response body is empty\.?|function_invocation_failed|an error occurred(?:\s+with your deployment)?\.?)$/i.test(
      text
    )
  ) {
    return GATEWAY_CHAT_ERROR;
  }

  return text;
}

/**
 * Normalizes chat errors from `useChat` into clean Vietnamese messages without
 * exposing raw JSON bodies, HTML gateway pages, or English fetch failures.
 */
export function formatChatErrorMessage(
  error: unknown,
  fallback = DEFAULT_MOBILE_CHAT_ERROR
): string {
  const raw = extractRawChatError(error);
  if (!raw) return fallback;
  return normalizeChatError(raw, fallback);
}
