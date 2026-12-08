import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatInterface } from '../ChatInterface';
import {
  createNewSession,
  getActiveSessionId,
  loadAllSessions,
  saveCurrentSession,
} from '@/lib/chat/session-storage';

vi.mock('next/dynamic', () => ({ default: () => () => null }));

describe('ChatInterface HTTP error formatting & request limit guards', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  it('extracts clean Vietnamese error messages for 429, 503, 403, HTML gateway errors, and Failed to fetch, and retries cleanly', async () => {
    let callCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        callCount += 1;
        if (callCount === 1) {
          return Response.json(
            { error: 'Bạn đang gửi tin nhắn quá nhanh. Vui lòng chờ một chút rồi thử lại.' },
            { status: 429 }
          );
        }
        if (callCount === 2) {
          return Response.json(
            { error: 'Dịch vụ AI hiện tạm thời quá tải hoặc không phản hồi. Vui lòng thử lại sau.' },
            { status: 503 }
          );
        }
        if (callCount === 3) {
          return new Response('<!DOCTYPE html><html><body><h1>502 Bad Gateway</h1></body></html>', {
            status: 502,
            headers: { 'Content-Type': 'text/html' },
          });
        }
        if (callCount === 4) {
          throw new TypeError('Failed to fetch');
        }
        return new Response('0:"Đã phản hồi lại thành công"\n', {
          headers: { 'Content-Type': 'text/plain', 'x-vercel-ai-data-stream': 'v1' },
        });
      })
    );

    render(<ChatInterface isAuthenticated={true} />);
    const input = screen.getByRole('textbox');
    const form = input.closest('form')!;

    fireEvent.change(input, { target: { value: 'Xin chào' } });
    fireEvent.submit(form);

    await screen.findByText('Bạn đang gửi tin nhắn quá nhanh. Vui lòng chờ một chút rồi thử lại.');
    expect(screen.queryByText(/\{"error":/)).not.toBeInTheDocument();

    // Retry -> 503 JSON
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await screen.findByText(
      'Dịch vụ AI hiện tạm thời quá tải hoặc không phản hồi. Vui lòng thử lại sau.'
    );
    expect(screen.queryByText(/\{"error":/)).not.toBeInTheDocument();

    // Retry -> 502 HTML
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await screen.findByText('Máy chủ hiện tạm thời không phản hồi. Vui lòng thử lại sau.');
    expect(screen.queryByText(/502 Bad Gateway/i)).not.toBeInTheDocument();

    // Retry -> TypeError: Failed to fetch
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await screen.findByText('Không thể kết nối tới máy chủ. Vui lòng kiểm tra mạng và thử lại.');
    expect(screen.queryByText(/Failed to fetch/i)).not.toBeInTheDocument();

    // Retry -> 200 success
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await screen.findByText('Đã phản hồi lại thành công');
  });

  it('blocks messages exceeding 30,000 chars before sending and allows sending once shortened', async () => {
    const fetchMock = vi.fn(async () => {
      return new Response('0:"Đã nhận tin nhắn hợp lệ"\n', {
        headers: { 'Content-Type': 'text/plain', 'x-vercel-ai-data-stream': 'v1' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<ChatInterface isAuthenticated={true} />);
    const input = screen.getByRole('textbox');
    const form = input.closest('form')!;
    const sendButton = screen.getByRole('button', { name: 'Gửi tin nhắn' });

    fireEvent.change(input, { target: { value: 'A'.repeat(30005) } });

    expect(screen.getByRole('alert')).toHaveTextContent(/30\.000/);
    expect(sendButton).toBeDisabled();

    fireEvent.submit(form);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(loadAllSessions('guest')).toHaveLength(0);

    fireEvent.change(input, { target: { value: 'Xin chào' } });
    expect(sendButton).toBeEnabled();
    fireEvent.submit(form);

    await screen.findByText('Đã nhận tin nhắn hợp lệ');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not permanently wedge the session or localStorage when POST /api/chat returns 400 or 413', async () => {
    const existing = createNewSession('guest');
    saveCurrentSession(
      {
        ...existing,
        title: 'Lịch sử ban đầu',
        messages: [
          { id: 'u-init', role: 'user', content: 'Họp hôm nay thế nào?' },
          { id: 'a-init', role: 'assistant', content: 'Hôm nay bạn chưa có cuộc họp nào.' },
        ],
      },
      'guest'
    );

    const seenPayloads: Array<Array<{ role: string; content: string }>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as {
          messages: Array<{ role: string; content: string }>;
        };
        seenPayloads.push(parsed.messages);
        if (seenPayloads.length === 1) {
          return Response.json({ error: 'Định dạng messages không hợp lệ' }, { status: 400 });
        }
        if (seenPayloads.length === 2) {
          return Response.json(
            { error: 'Hội thoại quá dài. Vui lòng bắt đầu hội thoại mới.' },
            { status: 413 }
          );
        }
        return new Response('0:"Tiếp tục hội thoại bình thường"\n', {
          headers: { 'Content-Type': 'text/plain', 'x-vercel-ai-data-stream': 'v1' },
        });
      })
    );

    const view = render(<ChatInterface isAuthenticated={true} activeSessionId={existing.id} />);
    await screen.findByText('Họp hôm nay thế nào?');

    const input = screen.getByRole('textbox');
    const form = input.closest('form')!;

    // 1st failure: 400
    fireEvent.change(input, { target: { value: 'Tin nhắn bị lỗi 400' } });
    fireEvent.submit(form);
    await screen.findByText('Định dạng messages không hợp lệ');
    expect(screen.queryByText(/\{"error":/)).not.toBeInTheDocument();

    await waitFor(() => {
      const saved = loadAllSessions('guest').find((s) => s.id === existing.id);
      expect(saved?.messages.map((m) => m.content)).toEqual([
        'Họp hôm nay thế nào?',
        'Hôm nay bạn chưa có cuộc họp nào.',
      ]);
    });

    // 2nd failure: 413
    fireEvent.change(input, { target: { value: 'Tin nhắn bị lỗi 413' } });
    fireEvent.submit(form);
    await screen.findByText('Hội thoại quá dài. Vui lòng bắt đầu hội thoại mới.');

    await waitFor(() => {
      const saved = loadAllSessions('guest').find((s) => s.id === existing.id);
      expect(saved?.messages.map((m) => m.content)).toEqual([
        'Họp hôm nay thế nào?',
        'Hôm nay bạn chưa có cuộc họp nào.',
      ]);
    });

    // Remount to confirm localStorage is clean, then send follow-up
    view.unmount();
    render(<ChatInterface isAuthenticated={true} activeSessionId={existing.id} />);
    await screen.findByText('Họp hôm nay thế nào?');

    const nextInput = screen.getByRole('textbox');
    fireEvent.change(nextInput, { target: { value: 'Xin chào' } });
    fireEvent.submit(nextInput.closest('form')!);

    await screen.findByText('Tiếp tục hội thoại bình thường');
    expect(seenPayloads[2].map((m) => m.content)).toEqual([
      'Họp hôm nay thế nào?',
      'Hôm nay bạn chưa có cuộc họp nào.',
      'Xin chào',
    ]);
  });

  it('clears transient localStorage and legacy keys when the first message in a new session fails with 400/413', async () => {
    const seenPayloads: Array<Array<{ role: string; content: string }>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as {
          messages: Array<{ role: string; content: string }>;
        };
        seenPayloads.push(parsed.messages);
        if (seenPayloads.length === 1) {
          return Response.json({ error: 'Định dạng messages không hợp lệ' }, { status: 400 });
        }
        return new Response('0:"Tin nhắn hợp lệ đầu tiên"\n', {
          headers: { 'Content-Type': 'text/plain', 'x-vercel-ai-data-stream': 'v1' },
        });
      })
    );

    const view = render(<ChatInterface isAuthenticated={true} />);
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'Tin nhắn đầu tiên bị từ chối' } });
    fireEvent.submit(input.closest('form')!);

    await screen.findByText('Định dạng messages không hợp lệ');
    expect(screen.queryByRole('button', { name: 'Thử lại' })).not.toBeInTheDocument();

    await waitFor(() => {
      expect(loadAllSessions('guest')).toHaveLength(0);
    });
    expect(localStorage.getItem('calendai_guest_chat_messages')).toBeNull();

    // Unmount and remount should not resurrect the rejected message
    view.unmount();
    render(<ChatInterface isAuthenticated={true} />);
    expect(screen.queryByText('Tin nhắn đầu tiên bị từ chối')).not.toBeInTheDocument();

    const nextInput = screen.getByRole('textbox');
    fireEvent.change(nextInput, { target: { value: 'Xin chào' } });
    fireEvent.submit(nextInput.closest('form')!);

    await screen.findByText('Tin nhắn hợp lệ đầu tiên');
    expect(seenPayloads[1].map((m) => m.content)).toEqual(['Xin chào']);
  });

  it('blocks sending when conversation reaches the 200-message limit', async () => {
    const session = createNewSession('guest');
    saveCurrentSession(
      {
        ...session,
        title: 'Hội thoại dài',
        messages: Array.from({ length: 200 }, (_, i) => ({
          id: `msg-${i}`,
          role: i % 2 === 0 ? 'user' : 'assistant',
          content: `Tin nhắn ${i}`,
        })),
      },
      'guest'
    );

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    render(<ChatInterface isAuthenticated={true} activeSessionId={session.id} />);
    await screen.findByText('Tin nhắn 199');

    expect(screen.getByRole('alert')).toHaveTextContent(/200 tin nhắn/);
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'Tin nhắn thứ 201' } });
    expect(screen.getByRole('button', { name: 'Gửi tin nhắn' })).toBeDisabled();
    fireEvent.submit(input.closest('form')!);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps a persisted empty new session valid when a retried first message returns 400 and persists the next valid message', async () => {
    const s1 = createNewSession('guest');
    saveCurrentSession(
      {
        ...s1,
        title: 'Phiên cũ',
        messages: [
          { id: 'u-old', role: 'user', content: 'Tin nhắn cũ' },
          { id: 'a-old', role: 'assistant', content: 'Phản hồi cũ' },
        ],
      },
      'guest'
    );
    const s2 = createNewSession('guest');

    let chatCall = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        chatCall += 1;
        if (chatCall === 1) {
          return Response.json(
            { error: 'Dịch vụ AI hiện tạm thời quá tải hoặc không phản hồi. Vui lòng thử lại sau.' },
            { status: 503 }
          );
        }
        if (chatCall === 2) {
          return Response.json({ error: 'Định dạng messages không hợp lệ' }, { status: 400 });
        }
        return new Response('0:"Chào bạn, tôi có thể giúp gì?"\n', {
          headers: { 'Content-Type': 'text/plain', 'x-vercel-ai-data-stream': 'v1' },
        });
      })
    );

    render(<ChatInterface isAuthenticated={true} activeSessionId={s2.id} />);
    const input = screen.getByRole('textbox');
    const form = input.closest('form')!;

    fireEvent.change(input, { target: { value: 'Tin nhắn đầu gặp 503' } });
    fireEvent.submit(form);
    await screen.findByText(
      'Dịch vụ AI hiện tạm thời quá tải hoặc không phản hồi. Vui lòng thử lại sau.'
    );

    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await screen.findByText('Định dạng messages không hợp lệ');

    await waitFor(() => {
      const sessions = loadAllSessions('guest');
      const restoredS2 = sessions.find((s) => s.id === s2.id);
      expect(restoredS2).toBeDefined();
      expect(restoredS2?.messages).toEqual([]);
      expect(restoredS2?.title).toBe('Cuộc trò chuyện mới');
      expect(getActiveSessionId('guest')).toBe(s2.id);
    });

    fireEvent.change(input, { target: { value: 'Xin chào' } });
    fireEvent.submit(form);
    await screen.findByText('Chào bạn, tôi có thể giúp gì?');

    await waitFor(() => {
      const savedS2 = loadAllSessions('guest').find((s) => s.id === s2.id);
      expect(savedS2?.messages.map((m) => m.content)).toEqual([
        'Xin chào',
        'Chào bạn, tôi có thể giúp gì?',
      ]);
      expect(savedS2?.title).toBe('Xin chào');
    });
  });
});
