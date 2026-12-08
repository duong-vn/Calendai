export const MAX_CHAT_MESSAGE_LENGTH = 30000;
export const MAX_CHAT_MESSAGES = 200;
export const MAX_CHAT_REQUEST_BYTES = 512000;

const DEFAULT_CHAT_ERROR_MESSAGE =
  'Đã có lỗi xảy ra trong quá trình phản hồi. Vui lòng thử lại.';
const NETWORK_ERROR_MESSAGE =
  'Không thể kết nối tới máy chủ. Vui lòng kiểm tra mạng và thử lại.';
const GATEWAY_ERROR_MESSAGE =
  'Máy chủ hiện tạm thời không phản hồi. Vui lòng thử lại sau.';

function extractRawErrorText(error: unknown): string {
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

function normalizeErrorText(raw: string, fallback: string, depth = 0): string {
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
        return normalizeErrorText((parsed as { error: string }).error, fallback, depth + 1);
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
    return GATEWAY_ERROR_MESSAGE;
  }

  if (
    /^(?:typeerror:\s*)?(?:failed to fetch|load failed|networkerror\b|network request failed|fetch failed|the internet connection appears to be offline\.?|a server with the specified hostname could not be found\.?|unable to resolve host\b|the request timed out\.?)/i.test(
      text
    ) ||
    /\b(?:econnrefused|econnreset|etimedout|enotfound|eai_again|err_network|network error)\b/i.test(
      text
    )
  ) {
    return NETWORK_ERROR_MESSAGE;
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
    return GATEWAY_ERROR_MESSAGE;
  }

  return text;
}

/**
 * Extracts a clean Vietnamese error message from a chat API error, handling JSON
 * `{ error }` payloads, HTML gateway pages, and English network/HTTP errors.
 */
export function formatChatErrorMessage(
  error: unknown,
  fallback = DEFAULT_CHAT_ERROR_MESSAGE
): string {
  const raw = extractRawErrorText(error);
  if (!raw) return fallback;
  return normalizeErrorText(raw, fallback);
}
