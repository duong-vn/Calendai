import React from 'react';
import { TextEncoder, TextDecoder } from 'util';
import { ReadableStream } from 'stream/web';
import structuredClonePolyfill from '@ungap/structured-clone';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { Alert, Switch, Text, TextInput, TouchableOpacity } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { fetch as expoFetch } from 'expo/fetch';
import { formatDataStreamPart } from '@ai-sdk/ui-utils';

if (typeof globalThis.TextEncoder === 'undefined') {
  Object.assign(globalThis, { TextEncoder });
}
if (typeof globalThis.TextDecoder === 'undefined') {
  Object.assign(globalThis, { TextDecoder });
}
if (typeof globalThis.ReadableStream === 'undefined') {
  Object.assign(globalThis, { ReadableStream });
}
if (typeof globalThis.structuredClone !== 'function') {
  globalThis.structuredClone = <T,>(value: T): T => structuredClonePolyfill(value);
}

const mockSecureStoreData = new Map<string, string>();
jest.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'device-only',
  getItemAsync: jest.fn(async (key: string) => mockSecureStoreData.get(key) ?? null),
  setItemAsync: jest.fn(async (key: string, value: string) => {
    mockSecureStoreData.set(key, value);
  }),
  deleteItemAsync: jest.fn(async (key: string) => {
    mockSecureStoreData.delete(key);
  }),
}));
jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('@react-native-google-signin/google-signin', () => ({
  GoogleSignin: {
    configure: jest.fn(),
    hasPlayServices: jest.fn(async () => true),
    signIn: jest.fn(),
    signOut: jest.fn(async () => undefined),
  },
  isErrorWithCode: () => false,
  statusCodes: {},
}));
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);
jest.mock('@expo-google-fonts/plus-jakarta-sans', () => ({
  useFonts: () => [true, null],
}));
jest.mock('expo-status-bar', () => ({ StatusBar: () => null }));
jest.mock('react-native-safe-area-context', () => {
  const { View } = require('react-native');
  return { SafeAreaProvider: View, SafeAreaView: View };
});
jest.mock('expo-speech-recognition', () => ({
  ExpoSpeechRecognitionModule: {
    abort: jest.fn(),
    start: jest.fn(),
    isRecognitionAvailable: jest.fn(() => true),
    requestPermissionsAsync: jest.fn(async () => ({ granted: true })),
  },
  useSpeechRecognitionEvent: jest.fn(),
}));
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }));
jest.mock('@ronradtke/react-native-markdown-display', () => {
  const ReactMock = require('react');
  const { Text: RNText } = require('react-native');
  return ({ children }: { children: React.ReactNode }) =>
    ReactMock.createElement(RNText, null, children);
});
jest.mock('react-native/Libraries/Lists/FlatList', () => {
  const ReactMock = require('react');
  const { View } = require('react-native');
  const MockFlatList = ReactMock.forwardRef(
    (
      props: {
        data?: unknown[];
        renderItem?: (info: { item: unknown; index: number }) => React.ReactNode;
        ListEmptyComponent?: React.ReactNode;
        ListFooterComponent?: React.ReactNode;
      },
      _ref: unknown
    ) =>
      ReactMock.createElement(
        View,
        null,
        props.data && props.data.length > 0
          ? props.data.map((item, index) =>
              ReactMock.createElement(
                ReactMock.Fragment,
                { key: (item as { id?: string })?.id ?? String(index) },
                props.renderItem ? props.renderItem({ item, index }) : null
              )
            )
          : props.ListEmptyComponent ?? null,
        props.ListFooterComponent ?? null
      )
  );
  MockFlatList.displayName = 'FlatList';
  return MockFlatList;
});

import App from '../App';
import { Action, IconButton } from './theme';
import { authClient } from './services/auth';
import { API_ORIGIN } from './services/transport';
import { loadConversation, newConversation, saveConversation } from './services/history';
import * as history from './services/history';
import { ProposalCard } from './components/ProposalModal';
import { Sheet } from './components/Sheet';

jest.setTimeout(30_000);

type MockExpoResponse = Awaited<ReturnType<typeof expoFetch>>;

function jsonResponse(value: unknown, status = 200): MockExpoResponse {
  const bodyText = JSON.stringify(value);
  return {
    ok: status >= 200 && status < 300,
    status,
    redirected: false,
    url: `${API_ORIGIN}/api/mock`,
    headers: new Headers({ 'Content-Type': 'application/json' }),
    json: async () => value,
    text: async () => bodyText,
    body: null,
  } as unknown as MockExpoResponse;
}

function dataStreamResponse(parts: string[], url = `${API_ORIGIN}/api/chat`): MockExpoResponse {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) {
        controller.enqueue(encoder.encode(part));
      }
      controller.close();
    },
  });
  return {
    ok: true,
    status: 200,
    redirected: false,
    url,
    headers: new Headers({ 'Content-Type': 'text/plain; charset=utf-8' }),
    text: async () => parts.join(''),
    body,
  } as unknown as MockExpoResponse;
}

function getHeader(headers: HeadersInit | undefined, name: string): string | null {
  if (!headers) return null;
  if (headers instanceof Headers) return headers.get(name);
  if (Array.isArray(headers)) {
    const match = headers.find(([key]) => key.toLowerCase() === name.toLowerCase());
    return match ? match[1] : null;
  }
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === name.toLowerCase());
  return entry ? String(entry[1]) : null;
}

async function flush(turns = 10) {
  for (let i = 0; i < turns; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function waitFor(assertion: () => void, timeoutMs = 1_000, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      assertion();
      return;
    } catch (error) {
      if (Date.now() >= deadline) {
        throw error;
      }
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      });
    }
  }
}

function collectText(tree: ReactTestRenderer): string {
  return tree.root
    .findAllByType(Text)
    .map((node) =>
      Array.isArray(node.props.children)
        ? node.props.children.join('')
        : String(node.props.children ?? '')
    )
    .join('\n');
}

function findAlerts(tree: ReactTestRenderer): string[] {
  return tree.root
    .findAllByType(Text)
    .filter((node) => node.props.accessibilityRole === 'alert')
    .map((node) =>
      Array.isArray(node.props.children)
        ? node.props.children.join('')
        : String(node.props.children ?? '')
    )
    .filter(Boolean);
}

beforeEach(async () => {
  jest.mocked(expoFetch).mockReset();
  mockSecureStoreData.clear();
  await AsyncStorage.clear();
  await authClient.clear();
  jest.mocked(expoFetch).mockReset();
});

describe('Mobile chat request limits', () => {
  let tree: ReactTestRenderer;

  async function openConversation(messageCount: number) {
    const conversation = newConversation();
    conversation.messages = Array.from({ length: messageCount }, (_, index) => ({
      id: `existing-${index}`,
      role: index % 2 ? 'assistant' : 'user',
      content: `Nội dung đã lưu ${index + 1}`,
    }));
    await saveConversation(null, conversation);
    await act(async () => { tree = create(<App />); });
    await waitFor(() => expect(collectText(tree)).toContain('Nội dung đã lưu 1'));
    return conversation;
  }

  async function send(text: string) {
    act(() => {
      tree.root.findAllByType(TextInput)
        .find(node => node.props.accessibilityLabel === 'Tin nhắn cho Calendai')!
        .props.onChangeText(text);
    });
    await act(async () => {
      const button = tree.root.findAllByType(IconButton)
        .find(node => node.props.label === 'Gửi tin nhắn')!;
      if (!button.props.disabled) button.props.onPress();
    });
  }

  afterEach(async () => {
    jest.useRealTimers();
    if (tree) act(() => tree.unmount());
    await flush(4);
  });

  it('blocks the next request at 200 messages and advises starting a new conversation', async () => {
    await openConversation(200);
    await send('Tin nhắn thứ 201');

    expect(expoFetch).not.toHaveBeenCalled();
    expect(findAlerts(tree).join(' ')).toMatch(/200 tin nhắn.*cuộc trò chuyện mới/i);
  });

  it.each([400, 413])('keeps a delayed HTTP %i rejection out of history and allows a new send', async (status) => {
    const conversation = await openConversation(2);
    const rejected = 'Tin nhắn bị từ chối';
    const valid = 'Xin chào';
    let rejectRequest!: () => void;
    const pending = new Promise<MockExpoResponse>(resolve => {
      rejectRequest = () => resolve(jsonResponse({ error: 'Dữ liệu không hợp lệ' }, status));
    });
    const fetch = jest.mocked(expoFetch);
    fetch.mockReturnValueOnce(pending).mockImplementationOnce(async (_url, init) => {
      const { messages } = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
      if (messages.some(message => message.content === rejected)) {
        return jsonResponse({ error: 'Hội thoại vẫn không hợp lệ' }, status);
      }
      return dataStreamResponse([
        formatDataStreamPart('text', 'Đã nhận tin nhắn mới.'),
        formatDataStreamPart('finish_message', { finishReason: 'stop' }),
      ]);
    });

    jest.useFakeTimers();
    await send(rejected);
    expect(fetch).toHaveBeenCalledTimes(1);
    await act(async () => { await jest.advanceTimersByTimeAsync(700); });
    const whilePending = await loadConversation(null, conversation.id);
    await act(async () => { rejectRequest(); });
    await act(async () => { await jest.advanceTimersByTimeAsync(700); });
    jest.useRealTimers();

    expect(collectText(tree)).not.toContain(rejected);
    expect(findAlerts(tree).join(' ')).toMatch(/rút gọn|cuộc trò chuyện mới/i);
    expect(tree.root.findAllByType(Action).some(node => node.props.label === 'Thử lại phản hồi')).toBe(false);
    const contents = conversation.messages.map(message => message.content);
    expect(whilePending.messages.map(message => message.content)).toEqual(contents);
    expect((await loadConversation(null, conversation.id)).messages.map(message => message.content)).toEqual(contents);

    await send(valid);
    await waitFor(() => expect(collectText(tree)).toContain('Đã nhận tin nhắn mới.'));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect((await loadConversation(null, conversation.id)).messages.map(message => message.content)).not.toContain(rejected);
  });

  it.each([400, 413])('discards the unaccepted turn when a network retry returns HTTP %i', async (status) => {
    const conversation = await openConversation(2);
    const rejected = 'Tin nhắn chưa được chấp nhận';
    const valid = 'Tin nhắn ngắn hơn';
    const fetch = jest.mocked(expoFetch);
    fetch.mockRejectedValueOnce(new Error('Failed to fetch'))
      .mockResolvedValueOnce(jsonResponse({ error: 'Dữ liệu không hợp lệ' }, status))
      .mockImplementationOnce(async (_url, init) => {
        const { messages } = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
        if (messages.map(message => message.content).join('|') !== `Nội dung đã lưu 1|Nội dung đã lưu 2|${valid}`) {
          return jsonResponse({ error: 'Hội thoại vẫn không hợp lệ' }, status);
        }
        return dataStreamResponse([
          formatDataStreamPart('text', 'Đã nhận tin nhắn ngắn hơn.'),
          formatDataStreamPart('finish_message', { finishReason: 'stop' }),
        ]);
      });
    const retry = () => tree.root.findAllByType(Action).find(node => node.props.label === 'Thử lại phản hồi');
    const savedContents = async () => (await loadConversation(null, conversation.id)).messages.map(message => message.content);
    const previous = ['Nội dung đã lưu 1', 'Nội dung đã lưu 2'];

    jest.useFakeTimers();
    await send(rejected);
    expect(collectText(tree)).toContain(rejected);
    await act(async () => { await jest.advanceTimersByTimeAsync(700); });
    const afterNetworkFailure = await savedContents();

    await act(async () => { retry()!.props.onPress(); });
    expect(JSON.parse(String(fetch.mock.calls[1][1]?.body)).messages).toContainEqual(expect.objectContaining({ content: rejected }));
    expect(collectText(tree)).not.toContain(rejected);
    expect(retry()).toBeUndefined();
    await act(async () => { await jest.advanceTimersByTimeAsync(700); });
    expect(afterNetworkFailure).toEqual(previous);
    expect(await savedContents()).toEqual(previous);

    await send(valid);
    await act(async () => { await jest.advanceTimersByTimeAsync(700); });
    expect(collectText(tree)).toContain('Đã nhận tin nhắn ngắn hơn.');
    expect(await savedContents()).toEqual([...previous, valid, 'Đã nhận tin nhắn ngắn hơn.']);
  });

  it.each(['HTTP 503', 'network failure'])('does not restore an unaccepted turn after switching chats following %s', async (failure) => {
    await saveConversation(null, {
      ...newConversation(), title: 'Tin nhắn cuộc trò chuyện B', updatedAt: Date.now() - 1000,
      messages: [{ id: 'message-b', role: 'user', content: 'Tin nhắn cuộc trò chuyện B' }],
    });
    const conversation = await openConversation(2);
    const rejected = 'Tin nhắn chưa được máy chủ chấp nhận';
    const fetch = jest.mocked(expoFetch);
    if (failure === 'HTTP 503') fetch.mockResolvedValueOnce(jsonResponse({ error: 'Dịch vụ tạm thời gián đoạn' }, 503));
    else fetch.mockRejectedValueOnce(new Error('Failed to fetch'));
    const retry = () => tree.root.findAllByType(Action).find(node => node.props.label === 'Thử lại phản hồi');
    const savedContents = async () => (await loadConversation(null, conversation.id)).messages.map(message => message.content);
    const previous = ['Nội dung đã lưu 1', 'Nội dung đã lưu 2'];
    const openHistoryEntry = async (title: string) => {
      act(() => tree.root.findAllByType(IconButton).find(node => node.props.label === 'Mở lịch sử trò chuyện')!.props.onPress());
      await act(async () => tree.root.findAllByType(TouchableOpacity).find(node => node.props.accessibilityLabel === `Mở ${title}`)!.props.onPress());
    };

    jest.useFakeTimers();
    await send(rejected);
    expect(collectText(tree)).toContain(rejected);
    expect(retry()?.props.disabled).toBe(false);

    await openHistoryEntry('Tin nhắn cuộc trò chuyện B');
    expect(collectText(tree)).toContain('Tin nhắn cuộc trò chuyện B');
    expect(await savedContents()).toEqual(previous);

    await openHistoryEntry('Nội dung đã lưu 1');
    await act(async () => { await jest.advanceTimersByTimeAsync(700); });
    expect(await savedContents()).toEqual(previous);
    expect(collectText(tree)).toContain('Nội dung đã lưu 2');
    expect(collectText(tree)).not.toContain(rejected);
    expect(retry()).toBeUndefined();
  });
});

describe('Mobile chat transport across guest and authenticated sessions', () => {
  it('allows guest chat streaming, proposeMeeting preview, and retry via nativeFetch without Authorization while keeping calendar actions gated', async () => {
    const proposal = {
      proposalId: 'guest-proposal-1',
      summary: 'Cà phê chiều thứ Sáu',
      startDateTime: '2026-11-27T15:00:00+07:00',
      endDateTime: '2026-11-27T16:00:00+07:00',
      timeZone: 'Asia/Ho_Chi_Minh',
      attendees: [],
      createMeet: true,
    };

    let chatCallCount = 0;
    jest.mocked(expoFetch).mockImplementation(async (url) => {
      if (url === `${API_ORIGIN}/api/chat`) {
        chatCallCount += 1;
        if (chatCallCount === 1) {
          return dataStreamResponse([
            formatDataStreamPart('text', 'Mình đã chuẩn bị bản thảo hẹn cà phê cho bạn.'),
            formatDataStreamPart('tool_call', {
              toolCallId: 'call-guest-1',
              toolName: 'proposeMeeting',
              args: proposal,
            }),
            formatDataStreamPart('tool_result', {
              toolCallId: 'call-guest-1',
              result: proposal,
            }),
            formatDataStreamPart('finish_message', { finishReason: 'stop' }),
          ]);
        }
        if (chatCallCount === 2) {
          throw new Error('Mạng chập chờn tạm thời');
        }
        return dataStreamResponse([
          formatDataStreamPart('text', 'Đã khôi phục phản hồi cho khách.'),
          formatDataStreamPart('finish_message', { finishReason: 'stop' }),
        ]);
      }
      throw new Error(`Unexpected request to ${url}`);
    });

    let tree: ReactTestRenderer | undefined;
    try {
      await act(async () => {
        tree = create(<App />);
      });
      await flush();

      const input = () =>
        tree!.root
          .findAllByType(TextInput)
          .find((node) => node.props.accessibilityLabel === 'Tin nhắn cho Calendai')!;
      const sendButton = () =>
        tree!.root
          .findAllByType(IconButton)
          .find((node) => node.props.label === 'Gửi tin nhắn')!;

      act(() => {
        input().props.onChangeText('Hẹn cà phê chiều thứ Sáu lúc 15h');
      });
      await act(async () => {
        sendButton().props.onPress();
      });
      await flush();

      const chatCalls = jest
        .mocked(expoFetch)
        .mock.calls.filter(([url]) => url === `${API_ORIGIN}/api/chat`);
      expect(chatCalls).toHaveLength(1);
      const [, firstChatInit] = chatCalls[0];
      expect(firstChatInit?.method).toBe('POST');
      expect(firstChatInit?.credentials).toBe('omit');
      expect(getHeader(firstChatInit?.headers, 'authorization')).toBeNull();
      expect(getHeader(firstChatInit?.headers, 'content-type')).toBe('application/json');
      expect(JSON.parse(String(firstChatInit?.body ?? '{}'))).not.toHaveProperty('model');

      await waitFor(() => {
        const renderedText = collectText(tree!);
        expect(renderedText).toContain('Mình đã chuẩn bị bản thảo hẹn cà phê cho bạn.');
        expect(renderedText).not.toContain('Vui lòng đăng nhập Google để tiếp tục.');
        expect(tree!.root.findAllByType(ProposalCard)).toHaveLength(1);
        expect(renderedText).toContain('Cà phê chiều thứ Sáu');
      });

      // Guest tapping "Xác nhận tạo lịch" still requires Google login via authClient.fetch and unlocks draft
      await act(async () => {
        tree!.root
          .findAllByType(Action)
          .find((node) => node.props.label === 'Xác nhận tạo lịch')!
          .props.onPress();
      });
      await flush();

      expect(
        jest.mocked(expoFetch).mock.calls.some(([url]) => url === `${API_ORIGIN}/api/calendar/confirm`)
      ).toBe(false);
      expect(collectText(tree!)).toContain('Vui lòng đăng nhập Google để tiếp tục.');
      expect(tree!.root.findAllByType(Switch)[0].props.disabled).toBe(false);
      expect(
        tree!.root.findAllByType(Action).some((node) => node.props.label === 'Xác nhận tạo lịch')
      ).toBe(true);

      // Guest opening "Lịch sắp tới" never calls /api/calendar/upcoming and prompts login
      act(() => {
        tree!.root
          .findAllByType(IconButton)
          .find((node) => node.props.label === 'Lịch sắp tới')!
          .props.onPress();
      });
      await flush(4);
      expect(
        jest.mocked(expoFetch).mock.calls.some(([url]) => url === `${API_ORIGIN}/api/calendar/upcoming`)
      ).toBe(false);
      expect(collectText(tree!)).toContain('Đăng nhập Google để xem lịch thật của bạn.');
      act(() => {
        const visibleSheet = tree!.root
          .findAllByType(Sheet)
          .find((node) => node.props.visible === true)!;
        visibleSheet
          .findAllByType(IconButton)
          .find((node) => node.props.label === 'Đóng')!
          .props.onPress();
      });
      await flush(4);

      // Guest retry ("Thử lại phản hồi") after stream failure also uses nativeFetch without Authorization
      act(() => {
        input().props.onChangeText('Đổi sang 16h nhé');
      });
      await act(async () => {
        sendButton().props.onPress();
      });
      await flush();
      expect(collectText(tree!)).toContain('Mạng chập chờn tạm thời');

      await act(async () => {
        tree!.root
          .findAllByType(Action)
          .find((node) => node.props.label === 'Thử lại phản hồi')!
          .props.onPress();
      });
      await flush();

      const retriedChatCalls = jest
        .mocked(expoFetch)
        .mock.calls.filter(([url]) => url === `${API_ORIGIN}/api/chat`);
      expect(retriedChatCalls).toHaveLength(3);
      expect(getHeader(retriedChatCalls[2][1]?.headers, 'authorization')).toBeNull();
      await waitFor(() => {
        expect(collectText(tree!)).toContain('Đã khôi phục phản hồi cho khách.');
      });
    } finally {
      if (tree) {
        act(() => tree!.unmount());
      }
      await flush(4);
    }
  });

  it('aborts an active guest stream on login, attaches Bearer for signed-in chat, and never downgrades invalid Bearer to anonymous', async () => {
    const now = Date.now();
    const signedInSession = {
      session: 'jwe-mobile-session-token',
      user: { id: 'google-user-1', email: 'user1@example.com', name: 'Người dùng 1' },
      expiresAt: now + 86_400_000,
      accessTokenExpiresAt: now + 3_600_000,
    };

    let guestStreamSignal: AbortSignal | undefined;
    let releaseGuestStream!: () => void;
    let signedInChatAttempt = 0;

    jest.mocked(expoFetch).mockImplementation(async (url, init) => {
      if (url === `${API_ORIGIN}/api/auth/mobile/exchange`) {
        return jsonResponse(signedInSession);
      }
      if (url === `${API_ORIGIN}/api/auth/google/status`) {
        return jsonResponse({
          authenticated: true,
          isConfigured: true,
          user: { email: signedInSession.user.email, name: signedInSession.user.name },
        });
      }
      if (url === `${API_ORIGIN}/api/chat`) {
        const authHeader = getHeader(init?.headers, 'authorization');
        if (!authHeader) {
          guestStreamSignal = init?.signal ?? undefined;
          await new Promise<void>((resolve) => {
            releaseGuestStream = resolve;
            guestStreamSignal?.addEventListener('abort', () => resolve(), { once: true });
          });
          if (guestStreamSignal?.aborted) {
            throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
          }
          return dataStreamResponse([
            formatDataStreamPart('text', 'Phản hồi khách muộn'),
            formatDataStreamPart('finish_message', { finishReason: 'stop' }),
          ]);
        }

        signedInChatAttempt += 1;
        if (signedInChatAttempt === 1) {
          return dataStreamResponse([
            formatDataStreamPart('text', 'Xin chào tài khoản đã đăng nhập!'),
            formatDataStreamPart('finish_message', { finishReason: 'stop' }),
          ]);
        }
        return jsonResponse({ error: 'Phiên không hợp lệ.' }, 401);
      }
      throw new Error(`Unexpected request to ${url}`);
    });

    let tree: ReactTestRenderer | undefined;
    try {
      await act(async () => {
        tree = create(<App />);
      });
      await flush();

      const input = () =>
        tree!.root
          .findAllByType(TextInput)
          .find((node) => node.props.accessibilityLabel === 'Tin nhắn cho Calendai')!;
      const sendButton = () =>
        tree!.root
          .findAllByType(IconButton)
          .find((node) => node.props.label === 'Gửi tin nhắn')!;

      // Start guest stream that stays in-flight while user logs in
      act(() => {
        input().props.onChangeText('Tin nhắn của khách trước khi đăng nhập');
      });
      act(() => {
        sendButton().props.onPress();
      });
      await flush(4);
      expect(guestStreamSignal).toBeDefined();
      expect(guestStreamSignal?.aborted).toBe(false);

      // Sign in -> Workspace remounts by user.id, aborting active guest stream and isolating history
      await act(async () => {
        await authClient.exchange('server-auth-code-1');
      });
      releaseGuestStream?.();
      await flush();

      expect(guestStreamSignal?.aborted).toBe(true);
      expect(collectText(tree!)).not.toContain('Tin nhắn của khách trước khi đăng nhập');

      // Signed-in user sends a message -> attaches Authorization: Bearer <session>
      act(() => {
        input().props.onChangeText('Xem lịch họp sáng mai');
      });
      await act(async () => {
        sendButton().props.onPress();
      });
      await flush();

      const chatCallsAfterFirstSignedIn = jest
        .mocked(expoFetch)
        .mock.calls.filter(([url]) => url === `${API_ORIGIN}/api/chat`);
      expect(chatCallsAfterFirstSignedIn).toHaveLength(2);
      expect(getHeader(chatCallsAfterFirstSignedIn[1][1]?.headers, 'authorization')).toBe(
        `Bearer ${signedInSession.session}`
      );
      await waitFor(() => {
        expect(collectText(tree!)).toContain('Xin chào tài khoản đã đăng nhập!');
      });

      // Signed-in user receives 401 -> clears session without ever retrying anonymously
      act(() => {
        input().props.onChangeText('Tin nhắn khi phiên vừa bị thu hồi');
      });
      await act(async () => {
        sendButton().props.onPress();
      });
      await flush();

      const allChatCalls = jest
        .mocked(expoFetch)
        .mock.calls.filter(([url]) => url === `${API_ORIGIN}/api/chat`);
      expect(allChatCalls).toHaveLength(3);
      expect(getHeader(allChatCalls[2][1]?.headers, 'authorization')).toBe(
        `Bearer ${signedInSession.session}`
      );
      expect(authClient.getSnapshot()).toBeNull();
      expect(collectText(tree!)).not.toContain('Tin nhắn khi phiên vừa bị thu hồi');
      await waitFor(() => {
        const alerts = findAlerts(tree!);
        expect(alerts.some((msg) => /phiên đăng nhập/i.test(msg) && /đăng nhập lại/i.test(msg))).toBe(true);
      });
    } finally {
      releaseGuestStream?.();
      if (tree) {
        act(() => tree!.unmount());
      }
      await flush(4);
    }
  });

  it('never downgrades expired Bearer sessions to anonymous before fetch and aborts active signed-in streams on logout', async () => {
    const activeSession = (accessTokenTtlMs = 30_000) => {
      const currentNow = Date.now();
      return {
        session: 'jwe-active-mobile-session-token',
        user: { id: 'google-user-2', email: 'user2@example.com', name: 'Người dùng 2' },
        expiresAt: currentNow + 86_400_000,
        accessTokenExpiresAt: currentNow + accessTokenTtlMs,
      };
    };

    let signedInStreamSignal: AbortSignal | undefined;
    let releaseSignedInStream!: () => void;
    let failRefresh = false;
    let refreshedAccessTokenTtlMs = 30_000;

    jest.mocked(expoFetch).mockImplementation(async (url, init) => {
      if (url === `${API_ORIGIN}/api/auth/mobile/exchange`) {
        return jsonResponse(activeSession(refreshedAccessTokenTtlMs));
      }
      if (url === `${API_ORIGIN}/api/auth/mobile/refresh`) {
        if (failRefresh) {
          return jsonResponse({ error: 'Refresh token revoked' }, 401);
        }
        return jsonResponse({
          ...activeSession(refreshedAccessTokenTtlMs),
          session: 'jwe-refreshed-mobile-session-token',
        });
      }
      if (url === `${API_ORIGIN}/api/auth/google/status`) {
        const current = activeSession();
        return jsonResponse({
          authenticated: true,
          isConfigured: true,
          user: { email: current.user.email, name: current.user.name },
        });
      }
      if (url === `${API_ORIGIN}/api/chat`) {
        const authHeader = getHeader(init?.headers, 'authorization');
        if (authHeader) {
          signedInStreamSignal = init?.signal ?? undefined;
          await new Promise<void>((resolve) => {
            releaseSignedInStream = resolve;
            signedInStreamSignal?.addEventListener('abort', () => resolve(), { once: true });
          });
          if (signedInStreamSignal?.aborted) {
            throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
          }
          return dataStreamResponse([
            formatDataStreamPart('text', 'Phản hồi đã đăng nhập'),
            formatDataStreamPart('finish_message', { finishReason: 'stop' }),
          ]);
        }
        return dataStreamResponse([
          formatDataStreamPart('text', 'Phản hồi khách sau khi đăng xuất'),
          formatDataStreamPart('finish_message', { finishReason: 'stop' }),
        ]);
      }
      throw new Error(`Unexpected request to ${url}`);
    });

    let tree: ReactTestRenderer | undefined;
    try {
      await act(async () => {
        await authClient.exchange('server-auth-code-2');
      });
      await act(async () => {
        tree = create(<App />);
      });
      await flush();

      const input = () =>
        tree!.root
          .findAllByType(TextInput)
          .find((node) => node.props.accessibilityLabel === 'Tin nhắn cho Calendai')!;
      const sendButton = () =>
        tree!.root
          .findAllByType(IconButton)
          .find((node) => node.props.label === 'Gửi tin nhắn')!;

      expect(authClient.getSnapshot()?.user.id).toBe('google-user-2');

      // Session is within the 90s refresh window while signed-in Conversation is mounted;
      // refresh fails with 401 before /api/chat -> zero /api/chat calls (never downgraded to guest)
      failRefresh = true;
      jest.mocked(expoFetch).mockClear();
      act(() => {
        input().props.onChangeText('Tin nhắn riêng tư của tài khoản');
      });
      await act(async () => {
        sendButton().props.onPress();
      });
      await flush();

      expect(
        jest.mocked(expoFetch).mock.calls.filter(([url]) => url === `${API_ORIGIN}/api/auth/mobile/refresh`)
      ).toHaveLength(1);
      expect(
        jest.mocked(expoFetch).mock.calls.filter(([url]) => url === `${API_ORIGIN}/api/chat`)
      ).toHaveLength(0);
      expect(authClient.getSnapshot()).toBeNull();
      await waitFor(() => {
        const alerts = findAlerts(tree!);
        expect(alerts.some((msg) => /phiên đăng nhập/i.test(msg) && /đăng nhập lại/i.test(msg))).toBe(true);
      });

      // Re-login with working refresh, start an active signed-in stream, then logout -> stream aborts & guest chat works
      failRefresh = false;
      refreshedAccessTokenTtlMs = 3_600_000;
      await act(async () => {
        await authClient.exchange('server-auth-code-3');
      });
      await flush();

      act(() => {
        input().props.onChangeText('Đang stream khi đăng xuất');
      });
      act(() => {
        sendButton().props.onPress();
      });
      await flush(4);
      expect(signedInStreamSignal).toBeDefined();
      expect(signedInStreamSignal?.aborted).toBe(false);

      await act(async () => {
        await authClient.clear();
      });
      releaseSignedInStream?.();
      await flush();

      expect(signedInStreamSignal?.aborted).toBe(true);
      expect(collectText(tree!)).not.toContain('Đang stream khi đăng xuất');
      expect(findAlerts(tree!)).toEqual([]);

      act(() => {
        input().props.onChangeText('Xin chào ở chế độ khách');
      });
      await act(async () => {
        sendButton().props.onPress();
      });
      await flush();

      const guestChatCalls = jest
        .mocked(expoFetch)
        .mock.calls.filter(
          ([url, reqInit]) =>
            url === `${API_ORIGIN}/api/chat` && !getHeader(reqInit?.headers, 'authorization')
        );
      expect(guestChatCalls).toHaveLength(1);
      await waitFor(() => {
        expect(collectText(tree!)).toContain('Phản hồi khách sau khi đăng xuất');
      });
    } finally {
      releaseSignedInStream?.();
      if (tree) {
        act(() => tree!.unmount());
      }
      await flush(4);
    }
  });

  it('recovers from an interrupted tool_call_streaming_start without args across unmount/remount and follow-up chat', async () => {
    let chatCallCount = 0;
    jest.mocked(expoFetch).mockImplementation(async (url) => {
      if (url === `${API_ORIGIN}/api/chat`) {
        chatCallCount += 1;
        if (chatCallCount === 1) {
          return dataStreamResponse([
            formatDataStreamPart('tool_call_streaming_start', {
              toolCallId: 'tc-partial-mob-1',
              toolName: 'proposeMeeting',
            }),
            formatDataStreamPart('tool_call_delta', {
              toolCallId: 'tc-partial-mob-1',
              argsTextDelta: '  ',
            }),
          ]);
        }
        return dataStreamResponse([
          formatDataStreamPart('text', 'Đã tiếp tục cuộc trò chuyện trên Mobile.'),
          formatDataStreamPart('finish_message', { finishReason: 'stop' }),
        ]);
      }
      throw new Error(`Unexpected request to ${url}`);
    });

    let tree: ReactTestRenderer | undefined;
    try {
      await act(async () => {
        tree = create(<App />);
      });
      await flush();

      const input = () =>
        tree!.root
          .findAllByType(TextInput)
          .find((node) => node.props.accessibilityLabel === 'Tin nhắn cho Calendai')!;
      const sendButton = () =>
        tree!.root
          .findAllByType(IconButton)
          .find((node) => node.props.label === 'Gửi tin nhắn')!;

      act(() => {
        input().props.onChangeText('Đặt lịch họp sáng mai 9h');
      });
      await act(async () => {
        sendButton().props.onPress();
      });
      await flush();

      await waitFor(() => {
        expect(collectText(tree!)).toContain('Chưa hoàn tất tạo bản thảo cuộc họp.');
      });

      // Unmount triggers stop() + persist() to AsyncStorage
      act(() => tree!.unmount());
      tree = undefined;
      await flush(12);

      // Verify AsyncStorage actually contains the persisted partial-call without args
      const allKeys = await AsyncStorage.getAllKeys();
      const sessionStorageKey = allKeys.find((k) => k.includes(':session:'));
      expect(sessionStorageKey).toBeDefined();
      const persistedRaw = await AsyncStorage.getItem(sessionStorageKey!);
      expect(persistedRaw).not.toBeNull();
      const persistedSession = JSON.parse(persistedRaw!);
      const persistedTool = persistedSession.messages?.[1]?.toolInvocations?.[0];
      expect(persistedTool).toMatchObject({
        state: 'partial-call',
        toolCallId: 'tc-partial-mob-1',
        toolName: 'proposeMeeting',
      });
      expect('args' in persistedTool).toBe(false);

      // Remount <App /> and restoreHistory()
      await act(async () => {
        tree = create(<App />);
      });
      await flush();

      await waitFor(() => {
        const rendered = collectText(tree!);
        expect(rendered).not.toContain('Không đọc được lịch sử. Dữ liệu cũ được giữ nguyên; hãy thử đọc lại.');
        expect(rendered).toContain('Chưa hoàn tất tạo bản thảo cuộc họp.');
      });

      // Follow-up message continues normally
      act(() => {
        input().props.onChangeText('Thử lại giúp mình nhé');
      });
      await act(async () => {
        sendButton().props.onPress();
      });
      await flush();

      await waitFor(() => {
        expect(collectText(tree!)).toContain('Đã tiếp tục cuộc trò chuyện trên Mobile.');
      });
    } finally {
      if (tree) {
        act(() => tree!.unmount());
      }
      await flush(4);
    }
  });

  it('displays clean Vietnamese messages instead of raw JSON, HTML, or English network errors on /api/chat HTTP failures', async () => {
    let attempt = 0;
    jest.mocked(expoFetch).mockImplementation(async (url) => {
      if (url === `${API_ORIGIN}/api/chat`) {
        attempt += 1;
        if (attempt === 1) {
          return jsonResponse(
            { error: 'Bạn đang gửi tin nhắn quá nhanh. Vui lòng chờ một chút rồi thử lại.' },
            429
          );
        }
        if (attempt === 2) {
          return jsonResponse(
            { error: 'Dịch vụ AI hiện tạm thời quá tải hoặc không phản hồi. Vui lòng thử lại sau.' },
            503
          );
        }
        if (attempt === 3) {
          return {
            ok: false,
            status: 502,
            redirected: false,
            url: `${API_ORIGIN}/api/chat`,
            headers: new Headers({ 'Content-Type': 'text/html' }),
            text: async () => '<!DOCTYPE html><html><body><h1>502 Bad Gateway</h1></body></html>',
            body: null,
          } as unknown as MockExpoResponse;
        }
        if (attempt === 4) {
          throw new Error('Failed to fetch');
        }
        return dataStreamResponse([
          formatDataStreamPart('text', 'Đã khôi phục phản hồi sau lỗi HTTP.'),
          formatDataStreamPart('finish_message', { finishReason: 'stop' }),
        ]);
      }
      throw new Error(`Unexpected request to ${url}`);
    });

    let tree: ReactTestRenderer | undefined;
    try {
      await act(async () => {
        tree = create(<App />);
      });
      await flush();

      const input = () =>
        tree!.root
          .findAllByType(TextInput)
          .find((node) => node.props.accessibilityLabel === 'Tin nhắn cho Calendai')!;
      const sendButton = () =>
        tree!.root
          .findAllByType(IconButton)
          .find((node) => node.props.label === 'Gửi tin nhắn')!;
      const retryButton = () =>
        tree!.root
          .findAllByType(Action)
          .find((node) => node.props.label === 'Thử lại phản hồi')!;

      act(() => {
        input().props.onChangeText('Xem lịch hôm nay');
      });
      await act(async () => {
        sendButton().props.onPress();
      });
      await flush();

      await waitFor(() => {
        const rendered = collectText(tree!);
        expect(rendered).toContain('Bạn đang gửi tin nhắn quá nhanh. Vui lòng chờ một chút rồi thử lại.');
        expect(rendered).not.toContain('{"error"');
      });

      await act(async () => {
        retryButton().props.onPress();
      });
      await flush();
      await waitFor(() => {
        const rendered = collectText(tree!);
        expect(rendered).toContain('Dịch vụ AI hiện tạm thời quá tải hoặc không phản hồi. Vui lòng thử lại sau.');
        expect(rendered).not.toContain('{"error"');
      });

      await act(async () => {
        retryButton().props.onPress();
      });
      await flush();
      await waitFor(() => {
        const rendered = collectText(tree!);
        expect(rendered).toContain('Máy chủ hiện tạm thời không phản hồi. Vui lòng thử lại sau.');
        expect(rendered).not.toContain('502 Bad Gateway');
      });

      await act(async () => {
        retryButton().props.onPress();
      });
      await flush();
      await waitFor(() => {
        const rendered = collectText(tree!);
        expect(rendered).toContain('Không thể kết nối tới máy chủ. Vui lòng kiểm tra mạng và thử lại.');
        expect(rendered).not.toContain('Failed to fetch');
      });

      await act(async () => {
        retryButton().props.onPress();
      });
      await flush();
      await waitFor(() => {
        expect(collectText(tree!)).toContain('Đã khôi phục phản hồi sau lỗi HTTP.');
      });
    } finally {
      if (tree) {
        act(() => tree!.unmount());
      }
      await flush(4);
    }
  });

  it('restores the earlier submitted draft in history when a conflict override is rejected', async () => {
    const proposal = {
      proposalId: 'proposal-rollback', summary: 'Họp xác nhận', startDateTime: '2026-12-10T09:00:00+07:00',
      endDateTime: '2026-12-10T10:00:00+07:00', timeZone: 'Asia/Ho_Chi_Minh', attendees: [], createMeet: true,
    };
    const conflict = { id: 'old', summary: 'Lịch cũ', start: proposal.startDateTime, end: proposal.endDateTime, etag: 'v1', timeZone: proposal.timeZone, isAllDay: false };
    const session = newConversation();
    session.messages = [{ id: 'proposal-message', role: 'assistant', content: '', toolInvocations: [{
      toolCallId: 'call-rollback', toolName: 'proposeMeeting', args: proposal, result: proposal, state: 'result',
    }] }];
    const user = { id: 'rollback-user', email: 'rollback@example.com', name: 'Người dùng' };
    await saveConversation(user.id, session);
    const readDraft = () => loadConversation(user.id, session.id).then(saved => saved.submitted[proposal.proposalId]);
    let storedOverride: unknown;
    const confirm = jest.fn()
      .mockRejectedValueOnce(new Error('Mất kết nối'))
      .mockResolvedValueOnce(jsonResponse({ success: false, code: 'CALENDAR_CONFLICT', conflicts: [conflict] }, 409))
      .mockImplementationOnce(async () => {
        storedOverride = await readDraft();
        return jsonResponse({ success: false, code: 'google_calendar_permission_required', error: 'Chưa đủ quyền.' }, 403);
      });
    jest.mocked(expoFetch).mockImplementation(async (url, init) => {
      if (url === `${API_ORIGIN}/api/auth/mobile/exchange`) {
        return jsonResponse({ session: 'jwe-test-mobile-rollback-session', user, expiresAt: Date.now() + 86_400_000, accessTokenExpiresAt: Date.now() + 3_600_000 });
      }
      if (url === `${API_ORIGIN}/api/auth/google/status`) return jsonResponse({ authenticated: true, isConfigured: true, user });
      if (url === `${API_ORIGIN}/api/calendar/confirm`) return confirm(init);
      throw new Error(`Unexpected request to ${url}`);
    });
    await authClient.exchange('code-rollback');

    let tree!: ReactTestRenderer;
    const press = async (label: string) => {
      await act(async () => tree.root.findAllByType(Action).find(node => node.props.label === label)!.props.onPress());
      await flush();
    };
    await act(async () => { tree = create(<App />); });
    try {
      await waitFor(() => expect(tree.root.findAllByType(ProposalCard)).toHaveLength(1));
      await press('Xác nhận tạo lịch');
      const original = await readDraft();
      expect(original).toMatchObject({ ...proposal, reminderMinutes: [60, 10] });
      expect(original).not.toHaveProperty('allowConflict');
      await press('Thử xác nhận lại');
      await press('Vẫn tạo lịch mới, giữ lịch cũ');
      expect(confirm).toHaveBeenCalledTimes(3);
      expect(storedOverride).toMatchObject({ allowConflict: true });
      expect(await readDraft()).toEqual(original);
    } finally {
      act(() => tree.unmount());
      await flush(4);
    }
  });

  it.each(['saved before switching', 'queued behind the canceled read'])('preserves the confirmed conversation when its confirmation is %s', async (timing) => {
    const user = { id: 'snapshot-user', email: 'snapshot@example.com' };
    const proposal = {
      proposalId: 'proposal-snapshot', summary: 'Họp giữ lại', startDateTime: '2026-12-10T09:00:00+07:00',
      endDateTime: '2026-12-10T10:00:00+07:00', timeZone: 'Asia/Ho_Chi_Minh', attendees: [], createMeet: false,
    };
    const event = { id: 'created-event', summary: proposal.summary, start: proposal.startDateTime, end: proposal.endDateTime };
    const messages = [
      { id: 'request-a', role: 'user' as const, content: 'Lịch A' },
      { id: 'proposal-a', role: 'assistant' as const, content: '', toolInvocations: [{
        toolCallId: 'call-snapshot', toolName: 'proposeMeeting', args: proposal, result: proposal, state: 'result' as const,
      }] },
    ];
    await saveConversation(user.id, { ...newConversation(), id: 'chat-a', title: 'Lịch A', messages });
    await saveConversation(user.id, {
      ...newConversation(), id: 'chat-b', title: 'Lịch B', updatedAt: Date.now() - 1000,
      messages: [{ id: 'request-b', role: 'user', content: 'Lịch B' }],
    });
    jest.mocked(expoFetch).mockImplementation(async (url) => {
      if (url === `${API_ORIGIN}/api/auth/mobile/exchange`) {
        return jsonResponse({ session: 'jwe-test-mobile-snapshot', user, expiresAt: Date.now() + 86_400_000, accessTokenExpiresAt: Date.now() + 3_600_000 });
      }
      if (url === `${API_ORIGIN}/api/auth/google/status`) return jsonResponse({ authenticated: true, isConfigured: true, user });
      if (url === `${API_ORIGIN}/api/calendar/confirm`) return jsonResponse({ success: true, event });
      throw new Error(`Unexpected request to ${url}`);
    });
    await authClient.exchange('code-snapshot');

    const read = jest.mocked(AsyncStorage.getItem).getMockImplementation()!;
    let finishConfirmSave!: () => void;
    const pendingConfirmSave = new Promise<void>(resolve => { finishConfirmSave = resolve; });
    let queuedConfirmedSave = false;
    const saveActual = history.saveConversation;
    const save = jest.spyOn(history, 'saveConversation').mockImplementation(async (userId, session) => {
      if (timing === 'queued behind the canceled read' && session.confirmed[proposal.proposalId] && !queuedConfirmedSave) {
        queuedConfirmedSave = true;
        await pendingConfirmSave;
      }
      return saveActual(userId, session);
    });
    let finishLoad!: () => void;
    const pendingLoad = new Promise<void>(resolve => { finishLoad = resolve; });
    let loadingB = false;
    jest.mocked(AsyncStorage.getItem).mockImplementation(async key => {
      if (key.endsWith(':session:chat-b')) {
        loadingB = true;
        await pendingLoad;
      }
      return read(key);
    });
    const alert = jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
      buttons?.find(button => button.text === 'Xóa')?.onPress?.();
    });

    let tree!: ReactTestRenderer;
    const icon = (label: string) => tree.root.findAllByType(IconButton).find(node => node.props.label === label);
    const expected = { messages, confirmed: { [proposal.proposalId]: event }, submitted: { [proposal.proposalId]: { ...proposal, reminderMinutes: [60, 10] } } };
    try {
      await act(async () => { tree = create(<App />); });
      await waitFor(() => expect(tree.root.findAllByType(ProposalCard)).toHaveLength(1));
      const confirm = tree.root.findAllByType(Action).find(node => node.props.label === 'Xác nhận tạo lịch')!;
      await act(async () => confirm.props.onPress());
      if (timing === 'queued behind the canceled read') {
        expect(queuedConfirmedSave).toBe(true);
        expect(await loadConversation(user.id, 'chat-a')).toMatchObject({ confirmed: {} });
      } else {
        expect(await loadConversation(user.id, 'chat-a')).toMatchObject(expected);
      }

      act(() => icon('Mở lịch sử trò chuyện')!.props.onPress());
      await act(async () => tree.root.findAllByType(TouchableOpacity).find(node => node.props.accessibilityLabel === 'Mở Lịch B')!.props.onPress());
      expect(loadingB).toBe(true);
      await act(async () => finishConfirmSave());
      act(() => icon('Mở lịch sử trò chuyện')!.props.onPress());
      act(() => icon('Xóa Lịch B')!.props.onPress());
      expect(icon('Xóa Lịch B')?.props.disabled).toBe(true);
      act(() => tree.root.findAllByType(Sheet).find(node => node.props.title === 'Cuộc trò chuyện')!.props.onClose());
      await act(async () => finishLoad());

      // Let the resumed conversation's autosave run before checking persisted data.
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 700)); });
      expect(await loadConversation(user.id, 'chat-a')).toMatchObject(expected);
      expect(collectText(tree)).toContain('Đã tạo trên Google Calendar');
      expect(tree.root.findAllByType(ProposalCard)[0]?.props.submitted).toMatchObject(expected.submitted[proposal.proposalId]);
    } finally {
      finishLoad();
      finishConfirmSave();
      if (tree) act(() => tree.unmount());
      save.mockRestore();
      jest.mocked(AsyncStorage.getItem).mockImplementation(read);
      alert.mockRestore();
      await flush(4);
    }
  });

  it('shows App-level alert when confirming meeting, resolving conflict, or loading upcoming calendar hits 401, while keeping voluntary logout silent', async () => {
    const now = Date.now();
    const makeSession = (token = 'jwe-confirm-401-token') => ({
      session: token,
      user: { id: 'google-user-401', email: 'user401@example.com', name: 'Người dùng 401' },
      expiresAt: now + 86_400_000,
      accessTokenExpiresAt: now + 3_600_000,
    });
    const proposal = {
      proposalId: 'proposal-401-1',
      summary: 'Họp duyệt ngân sách',
      startDateTime: '2026-12-10T09:00:00+07:00',
      endDateTime: '2026-12-10T10:00:00+07:00',
      timeZone: 'Asia/Ho_Chi_Minh',
      attendees: [],
      createMeet: true,
    };
    const conflict = {
      id: 'existing-conflict-1',
      summary: 'Lịch trùng có sẵn',
      start: proposal.startDateTime,
      end: proposal.endDateTime,
      etag: 'etag-1',
      timeZone: proposal.timeZone,
      isAllDay: false,
    };

    let confirmMode: '401' | 'conflict_then_resolve_401' = '401';
    let upcomingStatus = 200;

    jest.mocked(expoFetch).mockImplementation(async (url) => {
      if (url === `${API_ORIGIN}/api/auth/mobile/exchange`) {
        return jsonResponse(makeSession());
      }
      if (url === `${API_ORIGIN}/api/auth/google/status`) {
        const s = makeSession();
        return jsonResponse({
          authenticated: true,
          isConfigured: true,
          user: { email: s.user.email, name: s.user.name },
        });
      }
      if (url === `${API_ORIGIN}/api/chat`) {
        return dataStreamResponse([
          formatDataStreamPart('text', 'Đã tạo bản thảo họp duyệt ngân sách.'),
          formatDataStreamPart('tool_call', {
            toolCallId: 'call-401-1',
            toolName: 'proposeMeeting',
            args: proposal,
          }),
          formatDataStreamPart('tool_result', {
            toolCallId: 'call-401-1',
            result: proposal,
          }),
          formatDataStreamPart('finish_message', { finishReason: 'stop' }),
        ]);
      }
      if (url === `${API_ORIGIN}/api/calendar/confirm`) {
        if (confirmMode === '401') {
          return jsonResponse({ code: 'AUTH_REQUIRED', error: 'Session expired' }, 401);
        }
        return jsonResponse({ success: false, code: 'CALENDAR_CONFLICT', conflicts: [conflict] }, 409);
      }
      if (url === `${API_ORIGIN}/api/calendar/resolve`) {
        return jsonResponse({ code: 'AUTH_REQUIRED', error: 'Session expired' }, 401);
      }
      if (url === `${API_ORIGIN}/api/calendar/upcoming`) {
        if (upcomingStatus === 401) {
          return jsonResponse({ code: 'AUTH_REQUIRED', error: 'Session expired' }, 401);
        }
        return jsonResponse({ success: true, mode: 'google', events: [] });
      }
      throw new Error(`Unexpected request to ${url}`);
    });

    let tree: ReactTestRenderer | undefined;
    try {
      await act(async () => {
        await authClient.exchange('code-401-1');
      });
      await act(async () => {
        tree = create(<App />);
      });
      await flush();

      const input = () =>
        tree!.root
          .findAllByType(TextInput)
          .find((node) => node.props.accessibilityLabel === 'Tin nhắn cho Calendai')!;
      const sendButton = () =>
        tree!.root
          .findAllByType(IconButton)
          .find((node) => node.props.label === 'Gửi tin nhắn')!;

      // 1. Confirm meeting hits 401 -> session cleared, isolated to guest, App-level alert shown
      act(() => {
        input().props.onChangeText('Đặt lịch họp duyệt ngân sách');
      });
      await act(async () => {
        sendButton().props.onPress();
      });
      await flush();
      await waitFor(() => {
        expect(tree!.root.findAllByType(ProposalCard)).toHaveLength(1);
      });

      jest.mocked(expoFetch).mockClear();
      await act(async () => {
        tree!.root
          .findAllByType(Action)
          .find((node) => node.props.label === 'Xác nhận tạo lịch')!
          .props.onPress();
      });
      await flush();

      expect(authClient.getSnapshot()).toBeNull();
      expect(
        jest.mocked(expoFetch).mock.calls.filter(([url]) => url === `${API_ORIGIN}/api/calendar/confirm`)
      ).toHaveLength(1);
      expect(collectText(tree!)).not.toContain('Họp duyệt ngân sách');
      await waitFor(() => {
        const alerts = findAlerts(tree!);
        expect(alerts.some((msg) => /phiên đăng nhập/i.test(msg) && /chưa hoàn tất/i.test(msg) && /đăng nhập lại/i.test(msg))).toBe(true);
      });

      // Dismiss alert
      act(() => {
        tree!.root
          .findAllByType(IconButton)
          .find((node) => node.props.label === 'Đóng thông báo')!
          .props.onPress();
      });
      await flush(4);
      expect(findAlerts(tree!)).toEqual([]);

      // 2. Resolving conflict hits 401 -> App-level alert shown
      confirmMode = 'conflict_then_resolve_401';
      await act(async () => {
        await authClient.exchange('code-401-2');
      });
      await flush();
      await waitFor(() => {
        expect(tree!.root.findAllByType(ProposalCard)).toHaveLength(1);
      });
      await act(async () => {
        tree!.root
          .findAllByType(Action)
          .find((node) => node.props.label === 'Xác nhận tạo lịch')!
          .props.onPress();
      });
      await flush();
      await waitFor(() => {
        expect(collectText(tree!)).toContain('Lịch trùng có sẵn');
      });
      act(() => {
        tree!.root
          .findAllByType(Action)
          .find((node) => node.props.label === 'Hủy lịch cũ')!
          .props.onPress();
      });
      await act(async () => {
        tree!.root
          .findAllByType(Action)
          .find((node) => node.props.label === 'Xác nhận hủy lịch cũ')!
          .props.onPress();
      });
      await flush();

      expect(authClient.getSnapshot()).toBeNull();
      await waitFor(() => {
        const alerts = findAlerts(tree!);
        expect(alerts.some((msg) => /phiên đăng nhập/i.test(msg) && /đăng nhập lại/i.test(msg))).toBe(true);
      });

      // 3. Re-login clears alert; opening Lịch sắp tới with 401 shows App-level alert
      await act(async () => {
        await authClient.exchange('code-401-3');
      });
      await flush();
      expect(findAlerts(tree!)).toEqual([]);

      upcomingStatus = 401;
      await act(async () => {
        tree!.root
          .findAllByType(IconButton)
          .find((node) => node.props.label === 'Lịch sắp tới')!
          .props.onPress();
      });
      await flush();

      expect(authClient.getSnapshot()).toBeNull();
      await waitFor(() => {
        const alerts = findAlerts(tree!);
        expect(alerts.some((msg) => /phiên đăng nhập/i.test(msg) && /đăng nhập lại/i.test(msg))).toBe(true);
      });

      // 4. Voluntary logout via UI ("Đăng xuất trên thiết bị") clears session WITHOUT showing an error alert
      upcomingStatus = 200;
      await act(async () => {
        await authClient.exchange('code-401-4');
      });
      await flush();
      act(() => {
        tree!.root
          .findAllByType(IconButton)
          .find((node) => node.props.label === 'Cài đặt & tài khoản Google')!
          .props.onPress();
      });
      await flush(4);
      await act(async () => {
        tree!.root
          .findAllByType(Action)
          .find((node) => node.props.label === 'Đăng xuất trên thiết bị')!
          .props.onPress();
      });
      await flush();

      expect(authClient.getSnapshot()).toBeNull();
      expect(findAlerts(tree!)).toEqual([]);
    } finally {
      if (tree) {
        act(() => tree!.unmount());
      }
      await flush(4);
    }
  });
});
