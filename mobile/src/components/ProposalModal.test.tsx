import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { ProposalCard } from './ProposalModal';
import { Action, Copy } from '../theme';
import { Switch } from 'react-native';
import { CalendarConflictError, mobileApi } from '../services/api';
import { ApiError } from '../services/transport';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('../services/api', () => ({
  CalendarConflictError: class extends Error {
    readonly conflicts: unknown[];
    constructor(conflicts: unknown[]) { super('Xung đột'); this.conflicts = conflicts; }
  },
  mobileApi: { confirm: jest.fn(), conflicts: jest.fn(), resolveConflict: jest.fn() },
}));
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }));
const draft = { proposalId: 'stable-id', summary: 'Họp nhóm', startDateTime: '2027-01-02T09:00:00+07:00', endDateTime: '2027-01-02T10:00:00+07:00', timeZone: 'Asia/Ho_Chi_Minh', attendees: [], createMeet: true };
const event = { id: 'event-id', summary: draft.summary, start: draft.startDateTime, end: draft.endDateTime };
const flush = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); };

it('creates only on explicit confirmation, guards double tap, persists exact payload first', async () => {
  const onSubmit = jest.fn().mockResolvedValue(undefined);
  const onCreated = jest.fn().mockResolvedValue(undefined);
  let resolve!: (value: typeof event) => void;
  jest.mocked(mobileApi.confirm).mockImplementation(() => new Promise(done => { resolve = done; }));
  let tree!: ReactTestRenderer;
  act(() => { tree = create(<ProposalCard proposal={draft} disabled={false} onSubmit={onSubmit} onCreated={onCreated} onEdit={jest.fn()} />); });
  expect(mobileApi.confirm).not.toHaveBeenCalled();
  const confirm = tree.root.findAllByType(Action).find(action => action.props.label === 'Xác nhận tạo lịch')!;
  act(() => { confirm.props.onPress(); confirm.props.onPress(); });
  await flush();
  expect(onSubmit).toHaveBeenCalledTimes(1);
  expect(mobileApi.confirm).toHaveBeenCalledTimes(1);
  expect(mobileApi.confirm).toHaveBeenCalledWith({ ...draft, reminderMinutes: [60, 10] }, expect.anything(), false);
  await act(async () => { resolve(event); });
  expect(onCreated).toHaveBeenCalledWith(draft.proposalId, event);
  act(() => tree.unmount());
});

it('shows conflicts and never retries with an override without explicit choice', async () => {
  const conflict = { id: 'old', summary: 'Lịch cũ', start: draft.startDateTime, end: draft.endDateTime, etag: 'v1', timeZone: draft.timeZone, isAllDay: false };
  jest.mocked(mobileApi.confirm).mockReset().mockRejectedValueOnce(new CalendarConflictError([conflict])).mockResolvedValueOnce(event);
  const onCreated = jest.fn();
  let tree!: ReactTestRenderer;
  act(() => { tree = create(<ProposalCard proposal={draft} disabled={false} onSubmit={async () => undefined} onCreated={onCreated} onEdit={jest.fn()} />); });
  act(() => tree.root.findAllByType(Action).find(action => action.props.label === 'Xác nhận tạo lịch')!.props.onPress());
  await flush();
  expect(onCreated).not.toHaveBeenCalled();
  expect(mobileApi.confirm).toHaveBeenCalledTimes(1);
  act(() => tree.root.findAllByType(Action).find(action => action.props.label === 'Vẫn tạo lịch mới, giữ lịch cũ')!.props.onPress());
  await flush();
  expect(mobileApi.confirm).toHaveBeenLastCalledWith({ ...draft, reminderMinutes: [60, 10], allowConflict: true }, expect.anything(), true);
  expect(onCreated).toHaveBeenCalledWith(draft.proposalId, event);
  act(() => tree.unmount());
});

it.each([
  { label: 'HTTP 500', failure: new ApiError('Lỗi máy chủ', 500), reopen: false },
  { label: 'network failure and reopening', failure: new Error('Mất mạng'), reopen: true },
])('retries an uncertain conflict override after $label without offering edits to old events', async ({ failure, reopen }) => {
  const conflict = { id: 'old', summary: 'Lịch cũ', start: draft.startDateTime, end: draft.endDateTime, etag: 'v1', timeZone: draft.timeZone, isAllDay: false };
  const confirm = jest.mocked(mobileApi.confirm).mockReset()
    .mockRejectedValueOnce(new CalendarConflictError([conflict]))
    .mockRejectedValueOnce(failure)
    .mockResolvedValueOnce(event);
  const props = { proposal: draft, disabled: false, onSubmit: jest.fn().mockResolvedValue(undefined), onCreated: jest.fn(), onEdit: jest.fn() };
  let tree!: ReactTestRenderer;
  const actions = () => tree.root.findAllByType(Action);
  const action = (label: string) => actions().find(node => node.props.label === label)!;

  act(() => { tree = create(<ProposalCard {...props} />); });
  try {
    act(() => action('Xác nhận tạo lịch').props.onPress());
    await flush();
    act(() => action('Vẫn tạo lịch mới, giữ lịch cũ').props.onPress());
    await flush();

    expect(tree.root.findAllByType(Copy).some(node => String(node.props.children).includes('Lịch mới chưa được tạo'))).toBe(false);
    expect(actions().map(node => node.props.label)).not.toContain('Hủy lịch cũ');
    expect(actions().map(node => node.props.label)).not.toContain('Đổi giờ lịch cũ');
    expect(action('Thử xác nhận lại').props.disabled).toBe(false);
    expect(props.onCreated).not.toHaveBeenCalled();

    const submitted = props.onSubmit.mock.calls[1][0];
    if (reopen) {
      act(() => tree.unmount());
      act(() => { tree = create(<ProposalCard {...props} submitted={submitted} reminderMinutes={[120]} />); });
    }
    act(() => action('Thử xác nhận lại').props.onPress());
    await flush();

    expect(submitted).toEqual({ ...draft, reminderMinutes: [60, 10], allowConflict: true });
    expect(confirm).toHaveBeenNthCalledWith(2, submitted, expect.anything(), true);
    expect(confirm).toHaveBeenNthCalledWith(3, submitted, expect.anything(), true);
    expect(props.onCreated).toHaveBeenCalledWith(draft.proposalId, event);
  } finally {
    act(() => tree.unmount());
  }
});

it('restores the parent-held Meet choice after a virtualized row remounts', () => {
  const onMeetChange = jest.fn();
  const props = { proposal: draft, disabled: false, onSubmit: jest.fn(), onCreated: jest.fn(), onEdit: jest.fn(), onMeetChange };
  let tree!: ReactTestRenderer;
  act(() => { tree = create(<ProposalCard {...props} />); });
  act(() => tree.root.findAllByType(Switch)[0].props.onValueChange(false));
  expect(onMeetChange).toHaveBeenCalledWith(draft.proposalId, false);
  act(() => tree.unmount());
  act(() => { tree = create(<ProposalCard {...props} meetChoice={false} />); });
  expect(tree.root.findAllByType(Switch)[0].props.value).toBe(false);
  act(() => tree.unmount());
});

it.each([{ reminderMinutes: [30, 5] }, { reminderMinutes: [] }])('freezes saved reminders before persistence and keeps them across settings changes (%j)', async ({ reminderMinutes }) => {
  jest.mocked(mobileApi.confirm).mockReset().mockRejectedValue(new Error('Mất mạng'));
  const onSubmit = jest.fn().mockResolvedValue(undefined);
  const props = { proposal: draft, disabled: false, onSubmit, onCreated: jest.fn(), onEdit: jest.fn() };
  let tree!: ReactTestRenderer;
  act(() => { tree = create(<ProposalCard {...props} reminderMinutes={reminderMinutes} />); });
  act(() => tree.root.findAllByType(Action)[0].props.onPress());
  await flush();
  const submitted = onSubmit.mock.calls[0][0];
  expect(submitted.reminderMinutes).toEqual(reminderMinutes);
  expect(onSubmit.mock.invocationCallOrder[0]).toBeLessThan(jest.mocked(mobileApi.confirm).mock.invocationCallOrder[0]);
  act(() => tree.update(<ProposalCard {...props} reminderMinutes={[90]} />));
  act(() => tree.root.findAllByType(Action)[0].props.onPress());
  await flush();
  expect(mobileApi.confirm).toHaveBeenLastCalledWith(submitted, expect.anything(), false);
  expect(onSubmit.mock.calls[1][0]).toBe(submitted);
  act(() => tree.unmount());
});

it.each([{ reminderMinutes: undefined }, { reminderMinutes: [25] }, { reminderMinutes: [] }])('retries persisted drafts without replacing reminders with current settings (%j)', async ({ reminderMinutes }) => {
  jest.mocked(mobileApi.confirm).mockReset().mockResolvedValue(event);
  const submitted = reminderMinutes === undefined ? draft : { ...draft, reminderMinutes };
  const onSubmit = jest.fn().mockResolvedValue(undefined);
  let tree!: ReactTestRenderer;
  act(() => { tree = create(<ProposalCard proposal={draft} submitted={submitted} reminderMinutes={[120]} disabled={false} onSubmit={onSubmit} onCreated={jest.fn()} onEdit={jest.fn()} />); });
  act(() => tree.root.findAllByType(Action)[0].props.onPress());
  await flush();
  expect(onSubmit).toHaveBeenCalledWith(submitted);
  expect(mobileApi.confirm).toHaveBeenCalledWith(submitted, expect.anything(), false);
  if (reminderMinutes === undefined) expect(onSubmit.mock.calls[0][0]).not.toHaveProperty('reminderMinutes');
  act(() => tree.unmount());
});

it('prioritizes explicit proposal reminders over default settings on first submit', async () => {
  jest.mocked(mobileApi.confirm).mockReset().mockResolvedValue(event);
  const onSubmit = jest.fn().mockResolvedValue(undefined);
  let tree!: ReactTestRenderer;
  act(() => { tree = create(<ProposalCard proposal={{ ...draft, reminderMinutes: [15] }} reminderMinutes={[60, 10]} disabled={false} onSubmit={onSubmit} onCreated={jest.fn()} onEdit={jest.fn()} />); });
  act(() => tree.root.findAllByType(Action)[0].props.onPress());
  await flush();
  expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ reminderMinutes: [15] }));
  expect(mobileApi.confirm).toHaveBeenCalledWith(expect.objectContaining({ reminderMinutes: [15] }), expect.anything(), false);
  act(() => tree.unmount());
});

it('aborts and ignores stale calendar responses after leaving a conversation', async () => {
  let resolve!: (value: typeof event) => void;
  jest.mocked(mobileApi.confirm).mockImplementation(() => new Promise(done => { resolve = done; }));
  const onCreated = jest.fn();
  let tree!: ReactTestRenderer;
  act(() => { tree = create(<ProposalCard proposal={draft} disabled={false} onSubmit={async () => undefined} onCreated={onCreated} onEdit={jest.fn()} />); });
  act(() => tree.root.findAllByType(Action)[0].props.onPress());
  await flush();
  const signal = jest.mocked(mobileApi.confirm).mock.calls[0][1];
  act(() => tree.unmount());
  expect(signal?.aborted).toBe(true);
  await act(async () => { resolve(event); });
  expect(onCreated).not.toHaveBeenCalled();
});

it('unlocks Meet and reminders after a first-attempt 409 CALENDAR_CONFLICT and persists edited choices on confirm', async () => {
  const conflict = { id: 'old', summary: 'Lịch cũ', start: draft.startDateTime, end: draft.endDateTime, etag: 'v1', timeZone: draft.timeZone, isAllDay: false };
  jest.mocked(mobileApi.confirm).mockReset().mockRejectedValueOnce(new CalendarConflictError([conflict])).mockResolvedValueOnce(event);
  jest.mocked(mobileApi.conflicts).mockReset().mockResolvedValueOnce([]);
  const discard = jest.fn().mockResolvedValue(true);
  const onSubmit = jest.fn().mockResolvedValue(discard);
  const onCreated = jest.fn().mockResolvedValue(undefined);
  let tree: ReactTestRenderer | undefined;
  try {
    act(() => { tree = create(<ProposalCard proposal={draft} reminderMinutes={[60, 10]} disabled={false} onSubmit={onSubmit} onCreated={onCreated} onEdit={jest.fn()} />); });

    act(() => tree!.root.findAllByType(Action).find(action => action.props.label === 'Xác nhận tạo lịch')!.props.onPress());
    await flush();

    expect(discard).toHaveBeenCalledTimes(1);
    expect(tree!.root.findAllByType(Switch)[0].props.disabled).toBe(false);
    expect(tree!.root.findAllByType(Copy).some(node => String(node.props.children).includes('Bản thảo đã gửi được giữ nguyên'))).toBe(false);
    expect(JSON.stringify(tree!.root.findAllByType(Action).map(action => action.props.label))).not.toContain('Thử xác nhận lại');

    act(() => tree!.root.findAllByType(Switch)[0].props.onValueChange(false));
    act(() => tree!.update(<ProposalCard proposal={draft} reminderMinutes={[15]} disabled={false} onSubmit={onSubmit} onCreated={onCreated} onEdit={jest.fn()} />));
    act(() => tree!.root.findAllByType(Action).find(action => action.props.label === 'Kiểm tra lại xung đột')!.props.onPress());
    await flush();
    act(() => tree!.root.findAllByType(Action).find(action => action.props.label === 'Xác nhận tạo lịch')!.props.onPress());
    await flush();

    expect(mobileApi.confirm).toHaveBeenLastCalledWith({ ...draft, createMeet: false, reminderMinutes: [15] }, expect.anything(), false);
    expect(onCreated).toHaveBeenCalledWith(draft.proposalId, event);
  } finally {
    if (tree) act(() => tree!.unmount());
  }
});

it.each([
  { label: 'HTTP 400', error: new ApiError('Không thể hoàn thành yêu cầu.', 400) },
  { label: 'HTTP 401', error: new ApiError('Phiên đăng nhập đã hết hạn.', 401, 'AUTH_REQUIRED') },
  { label: 'HTTP 403 google_calendar_permission_required', error: new ApiError('Chưa đủ quyền Google Calendar. Vui lòng đăng nhập lại và cấp quyền.', 403, 'google_calendar_permission_required') },
])('unlocks Meet and reminders on first-attempt pre-write $label rejection', async ({ error }) => {
  jest.mocked(mobileApi.confirm).mockReset().mockRejectedValueOnce(error).mockResolvedValueOnce(event);
  const discard = jest.fn().mockResolvedValue(true);
  const onSubmit = jest.fn().mockResolvedValue(discard);
  const onCreated = jest.fn().mockResolvedValue(undefined);
  let tree: ReactTestRenderer | undefined;
  try {
    act(() => { tree = create(<ProposalCard proposal={draft} reminderMinutes={[60, 10]} disabled={false} onSubmit={onSubmit} onCreated={onCreated} onEdit={jest.fn()} />); });

    act(() => tree!.root.findAllByType(Action)[0].props.onPress());
    await flush();

    expect(discard).toHaveBeenCalledTimes(1);
    expect(tree!.root.findAllByType(Switch)[0].props.disabled).toBe(false);
    expect(tree!.root.findAllByType(Copy).some(node => String(node.props.children).includes('Bản thảo đã gửi được giữ nguyên'))).toBe(false);
    expect(tree!.root.findAllByType(Copy).some(node => String(node.props.children).includes(error.message))).toBe(true);
    expect(tree!.root.findAllByType(Action)[0].props.label).toBe('Xác nhận tạo lịch');

    act(() => tree!.root.findAllByType(Switch)[0].props.onValueChange(false));
    act(() => tree!.update(<ProposalCard proposal={draft} reminderMinutes={[15]} disabled={false} onSubmit={onSubmit} onCreated={onCreated} onEdit={jest.fn()} />));
    act(() => tree!.root.findAllByType(Action)[0].props.onPress());
    await flush();

    expect(mobileApi.confirm).toHaveBeenLastCalledWith({ ...draft, createMeet: false, reminderMinutes: [15] }, expect.anything(), false);
    expect(onCreated).toHaveBeenCalledWith(draft.proposalId, event);
  } finally {
    if (tree) act(() => tree!.unmount());
  }
});

it('keeps the draft unlocked and skips network calls when local persistence fails', async () => {
  jest.mocked(mobileApi.confirm).mockReset().mockResolvedValueOnce(event);
  const onSubmit = jest.fn().mockRejectedValueOnce(new Error('Chưa lưu được bản thảo trên thiết bị.')).mockResolvedValueOnce(undefined);
  const onCreated = jest.fn().mockResolvedValue(undefined);
  let tree: ReactTestRenderer | undefined;
  try {
    act(() => { tree = create(<ProposalCard proposal={draft} reminderMinutes={[60, 10]} disabled={false} onSubmit={onSubmit} onCreated={onCreated} onEdit={jest.fn()} />); });

    act(() => tree!.root.findAllByType(Action)[0].props.onPress());
    await flush();

    expect(mobileApi.confirm).not.toHaveBeenCalled();
    expect(tree!.root.findAllByType(Switch)[0].props.disabled).toBe(false);
    expect(tree!.root.findAllByType(Copy).some(node => String(node.props.children).includes('Bản thảo đã gửi được giữ nguyên'))).toBe(false);
    expect(tree!.root.findAllByType(Action)[0].props.label).toBe('Xác nhận tạo lịch');

    act(() => tree!.root.findAllByType(Switch)[0].props.onValueChange(false));
    act(() => tree!.update(<ProposalCard proposal={draft} reminderMinutes={[15]} disabled={false} onSubmit={onSubmit} onCreated={onCreated} onEdit={jest.fn()} />));
    act(() => tree!.root.findAllByType(Action)[0].props.onPress());
    await flush();

    expect(mobileApi.confirm).toHaveBeenCalledWith({ ...draft, createMeet: false, reminderMinutes: [15] }, expect.anything(), false);
    expect(onCreated).toHaveBeenCalledWith(draft.proposalId, event);
  } finally {
    if (tree) act(() => tree!.unmount());
  }
});

it.each([
  { label: 'network failure', initialError: new Error('Mất mạng') },
  { label: 'HTTP 500', initialError: new ApiError('Lỗi máy chủ', 500) },
  { label: 'uncategorized HTTP 403', initialError: new ApiError('Bị chặn bởi proxy', 403) },
  { label: '409 PROPOSAL_CONFLICT', initialError: new Error('Bản thảo đã thay đổi hoặc lịch đã được cập nhật.') },
])('keeps frozen payload locked across later 409/400/401/403 rejections after $label', async ({ initialError }) => {
  const conflict = { id: 'old', summary: 'Lịch cũ', start: draft.startDateTime, end: draft.endDateTime, etag: 'v1', timeZone: draft.timeZone, isAllDay: false };
  jest.mocked(mobileApi.confirm).mockReset()
    .mockRejectedValueOnce(initialError)
    .mockRejectedValueOnce(new CalendarConflictError([conflict]))
    .mockRejectedValueOnce(new ApiError('Chưa đủ quyền Google Calendar. Vui lòng đăng nhập lại và cấp quyền.', 403, 'google_calendar_permission_required'))
    .mockResolvedValueOnce(event);
  const discard = jest.fn().mockResolvedValue(true);
  const onSubmit = jest.fn().mockResolvedValue(discard);
  const onCreated = jest.fn().mockResolvedValue(undefined);
  let tree: ReactTestRenderer | undefined;
  try {
    act(() => { tree = create(<ProposalCard proposal={draft} reminderMinutes={[30, 5]} disabled={false} onSubmit={onSubmit} onCreated={onCreated} onEdit={jest.fn()} />); });

    act(() => tree!.root.findAllByType(Action)[0].props.onPress());
    await flush();

    expect(discard).not.toHaveBeenCalled();
    expect(tree!.root.findAllByType(Switch)[0].props.disabled).toBe(true);
    expect(tree!.root.findAllByType(Copy).some(node => String(node.props.children).includes('Bản thảo đã gửi được giữ nguyên'))).toBe(true);
    expect(tree!.root.findAllByType(Action)[0].props.label).toBe('Thử xác nhận lại');

    act(() => tree!.update(<ProposalCard proposal={draft} reminderMinutes={[90]} disabled={false} onSubmit={onSubmit} onCreated={onCreated} onEdit={jest.fn()} />));
    act(() => tree!.root.findAllByType(Action)[0].props.onPress());
    await flush();

    expect(discard).not.toHaveBeenCalled();
    expect(tree!.root.findAllByType(Switch)[0].props.disabled).toBe(true);
    expect(mobileApi.confirm).toHaveBeenNthCalledWith(2, { ...draft, reminderMinutes: [30, 5] }, expect.anything(), false);

    act(() => tree!.root.findAllByType(Action).find(action => action.props.label === 'Vẫn tạo lịch mới, giữ lịch cũ')!.props.onPress());
    await flush();
    expect(discard).toHaveBeenCalledTimes(1);
    expect(tree!.root.findAllByType(Switch)[0].props.disabled).toBe(true);

    act(() => tree!.root.findAllByType(Action).find(action => action.props.label === 'Vẫn tạo lịch mới, giữ lịch cũ')!.props.onPress());
    await flush();
    expect(mobileApi.confirm).toHaveBeenLastCalledWith({ ...draft, reminderMinutes: [30, 5], allowConflict: true }, expect.anything(), true);
    expect(onCreated).toHaveBeenCalledWith(draft.proposalId, event);
  } finally {
    if (tree) act(() => tree!.unmount());
  }
});

it('does not bypass conflicts on normal confirm after a definite override rejection', async () => {
  const conflict = { id: 'old', summary: 'Lịch cũ', start: draft.startDateTime, end: draft.endDateTime, etag: 'v1', timeZone: draft.timeZone, isAllDay: false };
  const confirm = jest.mocked(mobileApi.confirm).mockReset()
    .mockRejectedValueOnce(new Error('Mất mạng'))
    .mockRejectedValueOnce(new CalendarConflictError([conflict]))
    .mockRejectedValueOnce(new ApiError('Chưa đủ quyền', 403, 'google_calendar_permission_required'))
    .mockResolvedValueOnce(event);
  jest.mocked(mobileApi.conflicts).mockReset().mockResolvedValueOnce([]);
  const rollback = jest.fn().mockResolvedValue(true);
  const props = { proposal: draft, disabled: false, onSubmit: jest.fn().mockResolvedValue(rollback), onCreated: jest.fn(), onEdit: jest.fn() };
  let tree!: ReactTestRenderer;
  const press = async (label: string) => {
    act(() => tree.root.findAllByType(Action).find(action => action.props.label === label)!.props.onPress());
    await flush();
  };
  act(() => { tree = create(<ProposalCard {...props} />); });
  try {
    await press('Xác nhận tạo lịch');
    await press('Thử xác nhận lại');
    await press('Vẫn tạo lịch mới, giữ lịch cũ');
    await press('Kiểm tra lại xung đột');
    await press('Thử xác nhận lại');
    expect(confirm).toHaveBeenNthCalledWith(4, { ...draft, reminderMinutes: [60, 10] }, expect.anything(), false);
  } finally {
    act(() => tree.unmount());
  }
});

it('still discards persisted draft on 401 even if session clear unmounts the card first, but not on abort', async () => {
  let rejectFirst!: (reason?: unknown) => void;
  let rejectSecond!: (reason?: unknown) => void;
  jest.mocked(mobileApi.confirm).mockReset()
    .mockImplementationOnce(() => new Promise((_, reject) => { rejectFirst = reject; }))
    .mockImplementationOnce(() => new Promise((_, reject) => { rejectSecond = reject; }));
  const discardFirst = jest.fn().mockResolvedValue(true);
  const discardSecond = jest.fn().mockResolvedValue(true);
  const onSubmit = jest.fn().mockResolvedValueOnce(discardFirst).mockResolvedValueOnce(discardSecond);

  let tree!: ReactTestRenderer;
  act(() => { tree = create(<ProposalCard proposal={draft} disabled={false} onSubmit={onSubmit} onCreated={jest.fn()} onEdit={jest.fn()} />); });
  act(() => tree.root.findAllByType(Action)[0].props.onPress());
  await flush();
  act(() => tree.unmount());
  await act(async () => { rejectFirst(new ApiError('Phiên đăng nhập đã hết hạn.', 401, 'AUTH_REQUIRED')); });
  expect(discardFirst).toHaveBeenCalledTimes(1);

  act(() => { tree = create(<ProposalCard proposal={draft} disabled={false} onSubmit={onSubmit} onCreated={jest.fn()} onEdit={jest.fn()} />); });
  act(() => tree.root.findAllByType(Action)[0].props.onPress());
  await flush();
  act(() => tree.unmount());
  await act(async () => { rejectSecond(Object.assign(new Error('Aborted'), { name: 'AbortError' })); });
  expect(discardSecond).not.toHaveBeenCalled();
});
