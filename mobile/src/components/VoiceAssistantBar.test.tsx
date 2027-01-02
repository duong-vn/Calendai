import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { AppState, TextInput, type AppStateStatus } from 'react-native';
import { PermissionStatus } from 'expo-modules-core';
import { ExpoSpeechRecognitionModule } from 'expo-speech-recognition';
import { MicOff } from 'lucide-react-native';
import { VoiceAssistantBar } from './VoiceAssistantBar';
import { Copy, IconButton } from '../theme';

const mockEvents: Record<string, (event: unknown) => void> = {};
jest.mock('expo-speech-recognition', () => ({
  ExpoSpeechRecognitionModule: {
    abort: jest.fn(), start: jest.fn(), isRecognitionAvailable: jest.fn(() => true),
    requestPermissionsAsync: jest.fn(async () => ({ granted: true })),
  },
  useSpeechRecognitionEvent: (name: string, callback: (event: unknown) => void) => { mockEvents[name] = callback; },
}));
function setup() {
  const onChange = jest.fn(); const onSend = jest.fn();
  let tree!: ReactTestRenderer;
  act(() => { tree = create(<VoiceAssistantBar value="" onChange={onChange} onSend={onSend} isLoading={false} disabled={false} onStop={jest.fn()} />); });
  const mic = () => tree.root.findAllByType(IconButton).find(button => String(button.props.label).includes('giọng nói'))!;
  return { tree, onChange, onSend, mic };
}
it('requests permission only on tap, adds Vietnamese speech to draft without sending', async () => {
  const { tree, onChange, onSend, mic } = setup();
  expect(ExpoSpeechRecognitionModule.requestPermissionsAsync).not.toHaveBeenCalled();
  await act(async () => { mic().props.onPress(); });
  expect(ExpoSpeechRecognitionModule.start).toHaveBeenCalledWith(expect.objectContaining({ lang: 'vi-VN' }));
  act(() => mockEvents.result({ isFinal: false, results: [{ transcript: 'Họp nhóm sáng mai', confidence: -1, segments: [] }] }));
  expect(onChange).toHaveBeenCalledWith('Họp nhóm sáng mai');
  expect(onSend).not.toHaveBeenCalled();
  act(() => tree.unmount());
  expect(ExpoSpeechRecognitionModule.abort).toHaveBeenCalled();
});
it.each(['start', 'error', 'end', 'cancel'] as const)('keeps the draft locked during native startup until %s', async event => {
  const { tree, mic } = setup();
  const editable = () => tree.root.findAllByType(TextInput)[0].props.editable;
  const status = () => tree.root.findAllByType(Copy).find(copy => copy.props.accessibilityLiveRegion === 'polite')?.props.children;

  try {
    await act(async () => { mic().props.onPress(); });
    expect(ExpoSpeechRecognitionModule.start).toHaveBeenCalledTimes(1);
    expect(editable()).toBe(false);
    expect(mic().props.label).toBe('Dừng nhận diện giọng nói');
    expect(mic().props.icon).toBe(MicOff);
    expect(status()).toBe('Đang khởi động mic…');

    act(() => {
      if (event === 'cancel') mic().props.onPress();
      else if (event === 'error') mockEvents.error({ error: 'no-speech', message: 'No speech' });
      else mockEvents[event](null);
    });

    if (event === 'start') {
      expect(editable()).toBe(false);
      expect(status()).toBe('Đang nghe tiếng Việt… Bấm mic để dừng.');
    } else {
      expect(editable()).toBe(true);
      expect(mic().props.label).toBe('Nhập bằng giọng nói tiếng Việt');
      expect(status()).toBeUndefined();
    }
    if (event === 'cancel') expect(ExpoSpeechRecognitionModule.abort).toHaveBeenCalledTimes(1);
  } finally {
    act(() => tree.unmount());
  }
});

it.each(['denied', 'throws'] as const)('unlocks the draft if startup %s before a native event', async failure => {
  if (failure === 'denied') {
    jest.mocked(ExpoSpeechRecognitionModule.requestPermissionsAsync).mockResolvedValueOnce({
      granted: false, status: PermissionStatus.DENIED, expires: 'never', canAskAgain: true,
    });
  } else {
    jest.mocked(ExpoSpeechRecognitionModule.start).mockImplementationOnce(() => { throw new Error('Không mở được mic.'); });
  }
  const { tree, mic } = setup();
  try {
    await act(async () => { mic().props.onPress(); });
    expect(tree.root.findAllByType(TextInput)[0].props.editable).toBe(true);
    expect(mic().props.label).toBe('Nhập bằng giọng nói tiếng Việt');
    const alert = tree.root.findAllByType(Copy).find(copy => copy.props.accessibilityRole === 'alert');
    expect(alert?.props.children).toBe(failure === 'denied' ? 'Vui lòng cho phép mic và nhận diện giọng nói trong Cài đặt.' : 'Không mở được mic.');
  } finally {
    act(() => tree.unmount());
  }
});

it('sends a private draft without logging its contents', () => {
  const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
  const onSend = jest.fn();
  let tree!: ReactTestRenderer;
  act(() => { tree = create(<VoiceAssistantBar value="Cuộc hẹn riêng tư" onChange={jest.fn()} onSend={onSend} isLoading={false} disabled={false} onStop={jest.fn()} />); });
  act(() => tree.root.findAllByType(IconButton).find(button => button.props.label === 'Gửi tin nhắn')!.props.onPress());
  expect(onSend).toHaveBeenCalledTimes(1);
  expect(log).not.toHaveBeenCalled();
  act(() => tree.unmount());
  log.mockRestore();
});
it('does not start after permission resolves if app goes to background', async () => {
  let background!: (state: AppStateStatus) => void;
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, listener) => { background = listener; return { remove: jest.fn() }; });
  let resolve!: (value: { granted: boolean }) => void;
  jest.mocked(ExpoSpeechRecognitionModule.requestPermissionsAsync).mockImplementationOnce(() => new Promise(done => { resolve = done as typeof resolve; }));
  const { tree, mic } = setup();
  act(() => mic().props.onPress());
  act(() => background('background'));
  await act(async () => resolve({ granted: true }));
  expect(ExpoSpeechRecognitionModule.start).not.toHaveBeenCalled();
  act(() => tree.unmount());
});
