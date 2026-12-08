import { describe, expect, it } from 'vitest';
import { formatChatErrorMessage } from '../errors';

describe('formatChatErrorMessage', () => {
  it('extracts clean Vietnamese error messages from JSON payloads', () => {
    expect(
      formatChatErrorMessage(
        new Error(
          JSON.stringify({
            error: 'Bạn đang gửi tin nhắn quá nhanh. Vui lòng chờ một chút rồi thử lại.',
          })
        )
      )
    ).toBe('Bạn đang gửi tin nhắn quá nhanh. Vui lòng chờ một chút rồi thử lại.');

    expect(
      formatChatErrorMessage(
        new Error(
          JSON.stringify({
            success: false,
            error: 'Nguồn yêu cầu hội thoại không hợp lệ.',
          })
        )
      )
    ).toBe('Nguồn yêu cầu hội thoại không hợp lệ.');

    expect(
      formatChatErrorMessage(
        new Error(
          JSON.stringify({
            error: 'Vui lòng kết nối lại tài khoản Google.',
            code: 'AUTH_REQUIRED',
          })
        )
      )
    ).toBe('Vui lòng kết nối lại tài khoản Google.');
  });

  it('maps English JSON errors, missing error fields, and malformed JSON to clean Vietnamese messages', () => {
    expect(formatChatErrorMessage(new Error('{"error":"Unauthorized"}'))).toBe(
      'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.'
    );
    expect(formatChatErrorMessage(new Error('{"code":"SESSION_REFRESH_REQUIRED"}'))).toBe(
      'Đã có lỗi xảy ra trong quá trình phản hồi. Vui lòng thử lại.'
    );
    expect(formatChatErrorMessage(new Error('{"error":"   "}'))).toBe(
      'Đã có lỗi xảy ra trong quá trình phản hồi. Vui lòng thử lại.'
    );
    expect(formatChatErrorMessage(new Error('{"error":"truncated'))).toBe(
      'Đã có lỗi xảy ra trong quá trình phản hồi. Vui lòng thử lại.'
    );
  });

  it('maps HTML gateway pages and English network/fetch errors to friendly Vietnamese messages', () => {
    expect(
      formatChatErrorMessage(
        new Error('<!DOCTYPE html><html><head><title>502 Bad Gateway</title></head></html>')
      )
    ).toBe('Máy chủ hiện tạm thời không phản hồi. Vui lòng thử lại sau.');

    expect(formatChatErrorMessage(new TypeError('Failed to fetch'))).toBe(
      'Không thể kết nối tới máy chủ. Vui lòng kiểm tra mạng và thử lại.'
    );
    expect(formatChatErrorMessage(new Error('Network request failed'))).toBe(
      'Không thể kết nối tới máy chủ. Vui lòng kiểm tra mạng và thử lại.'
    );
    expect(formatChatErrorMessage(new Error('Load failed'))).toBe(
      'Không thể kết nối tới máy chủ. Vui lòng kiểm tra mạng và thử lại.'
    );
    expect(formatChatErrorMessage(new Error('504 Gateway Timeout'))).toBe(
      'Máy chủ hiện tạm thời không phản hồi. Vui lòng thử lại sau.'
    );
  });

  it('preserves already clean Vietnamese error messages and handles empty values', () => {
    expect(formatChatErrorMessage(new Error('Mạng bị gián đoạn'))).toBe('Mạng bị gián đoạn');
    expect(formatChatErrorMessage(null)).toBe(
      'Đã có lỗi xảy ra trong quá trình phản hồi. Vui lòng thử lại.'
    );
    expect(formatChatErrorMessage('')).toBe(
      'Đã có lỗi xảy ra trong quá trình phản hồi. Vui lòng thử lại.'
    );
  });
});
