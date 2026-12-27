import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Switch, View } from 'react-native';
import { Calendar, Check, Edit3 } from 'lucide-react-native';
import type { CalendarEvent, MeetingProposal, SubmittedMeetingDraft } from '../types';
import { Action, Copy, Panel, useTheme } from '../theme';
import { CalendarConflictError, mobileApi, type CalendarConflict } from '../services/api';
import { ApiError } from '../services/transport';
import { CalendarConflictChoices } from './CalendarConflictChoices';
import { AgendaCard, formatDateTime } from './AgendaCard';
import { DEFAULT_REMINDER_MINUTES } from '../types';

// Inline ticket, not an interrupting modal: the draft stays next to its conversation.
export function ProposalCard({ proposal, submitted, event, disabled, meetChoice, onMeetChange, onSubmit, onCreated, onEdit, compact = false, reminderMinutes = DEFAULT_REMINDER_MINUTES }: {
  proposal: MeetingProposal;
  compact?: boolean;
  reminderMinutes?: number[];
  submitted?: SubmittedMeetingDraft;
  event?: CalendarEvent;
  disabled: boolean;
  meetChoice?: boolean;
  onMeetChange?: (id: string, value: boolean) => void;
  onSubmit: (proposal: SubmittedMeetingDraft) => Promise<(() => Promise<boolean>) | void>;
  onCreated: (proposalId: string, event: CalendarEvent) => Promise<void>;
  onEdit: () => void;
}) {
  const { colors } = useTheme();
  const [createMeet, setCreateMeet] = useState(proposal.createMeet);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const busy = useRef(false);
  const controller = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; controller.current?.abort(); }, []);
  const sentDraft = useRef<SubmittedMeetingDraft | undefined>(submitted);
  const draft = submitted || sentDraft.current || { ...proposal, createMeet: meetChoice ?? createMeet, reminderMinutes: proposal.reminderMinutes ?? [...reminderMinutes] };
  const locked = Boolean(submitted || sentDraft.current);
  const [conflicts, setConflicts] = useState<CalendarConflict[]>([]);
  const [conflictRevision, setConflictRevision] = useState(0);
  const refreshConflicts = async () => {
    if (busy.current || disabled || event) return;
    busy.current = true;
    setLoading(true);
    setError('');
    const abort = new AbortController();
    controller.current = abort;
    try {
      const current = await mobileApi.conflicts(draft, abort.signal);
      if (mounted.current) { setConflicts(current); setConflictRevision(value => value + 1); }
    } catch {
      if (mounted.current && !abort.signal.aborted) setError('Chưa kiểm tra được lịch. Vui lòng thử lại.');
    } finally { busy.current = false; if (mounted.current) setLoading(false); }
  };
  const confirm = async (allowConflict = false) => {
    if (busy.current || disabled || event) return;
    busy.current = true;
    setLoading(true);
    setError('');
    const abort = new AbortController();
    controller.current = abort;
    const previous = submitted || sentDraft.current;
    const targetDraft: SubmittedMeetingDraft = allowConflict ? { ...draft, allowConflict: true } : draft;
    const canRollback = !previous || (targetDraft.allowConflict && !previous.allowConflict);
    let discard: (() => Promise<boolean>) | undefined;
    try {
      const result = await onSubmit(targetDraft);
      discard = typeof result === 'function' ? result : undefined;
      if (!mounted.current || abort.signal.aborted) {
        if (canRollback) {
          await discard?.().catch(() => undefined);
        }
        return;
      }
      // Freeze only after persistence succeeds so storage failures never lock the draft.
      sentDraft.current = targetDraft;
      if (targetDraft.allowConflict && conflicts.length > 0) setConflicts([]);
      const created = await mobileApi.confirm(targetDraft, abort.signal, targetDraft.allowConflict === true);
      if (mounted.current) await onCreated(targetDraft.proposalId, created);
    } catch (failure) {
      const conflict = failure instanceof CalendarConflictError && failure.conflicts.length > 0;
      const preWriteRejection = conflict || (
        failure instanceof ApiError && (
          failure.status === 400 ||
          failure.status === 401 ||
          (failure.status === 403 && failure.code === 'google_calendar_permission_required')
        )
      );
      let discardError: unknown;
      if (canRollback && preWriteRejection) {
        try {
          if ((await discard?.()) ?? true) {
            sentDraft.current = previous;
          }
        } catch (cleanupFailure) {
          discardError = cleanupFailure;
        }
      }
      if (mounted.current && !abort.signal.aborted) {
        if (conflict) {
          setConflicts(failure.conflicts);
          setConflictRevision(value => value + 1);
          if (discardError) {
            setError(discardError instanceof Error ? discardError.message : 'Chưa mở khóa được bản thảo trên thiết bị.');
          }
        } else {
          if (preWriteRejection && targetDraft.allowConflict && conflicts.length > 0) setConflicts(conflicts);
          const shown = discardError ?? failure;
          setError(shown instanceof Error ? shown.message : 'Chưa tạo được lịch. Vui lòng thử lại cùng bản thảo.');
        }
      }
    } finally {
      busy.current = false;
      if (mounted.current) setLoading(false);
    }
  };
  if (event) return <AgendaCard event={event} created requestedMeet={draft.createMeet} />;
  return <Panel style={[{ gap: 12 }, compact && { gap: 8, padding: 0, borderWidth: 0, borderRadius: 0, shadowOpacity: 0 }]}>
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}><Calendar size={compact ? 16 : 20} color={colors.accent} /><Copy strong style={{ color: colors.accent, ...(compact && { fontSize: 12 }) }}>Vé họp · Chờ xác nhận</Copy></View>
    <Copy strong style={{ fontSize: compact ? 15 : 18 }}>{draft.summary}</Copy>
    {!!draft.description && <Copy style={{ color: colors.muted }}>{draft.description}</Copy>}
    <View style={compact ? { gap: 2 } : { backgroundColor: colors.raised, borderRadius: 10, padding: 12, gap: 6 }}>
      <Copy strong>{formatDateTime(draft.startDateTime, draft.timeZone)}</Copy>
      <Copy>đến {formatDateTime(draft.endDateTime, draft.timeZone)}</Copy>
      <Copy style={{ color: colors.muted, fontSize: 12 }}>{draft.timeZone}</Copy>
      <Copy style={{ color: colors.muted }}>Khách mời: {draft.attendees.length ? draft.attendees.map(a => a.email).join(', ') : 'Không có'}</Copy>
    </View>
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}><Copy strong style={{ flex: 1 }}>Tạo Google Meet</Copy><Switch accessibilityLabel="Tạo link Google Meet" value={draft.createMeet} onValueChange={value => { setCreateMeet(value); onMeetChange?.(proposal.proposalId, value); }} disabled={loading || locked || disabled} trackColor={{ true: colors.teal }} /></View>
    <Copy style={{ color: colors.muted, fontSize: 12 }}>Nhắc qua Google Calendar: {(draft.reminderMinutes ?? DEFAULT_REMINDER_MINUTES).length ? `trước ${(draft.reminderMinutes ?? DEFAULT_REMINDER_MINUTES).join(' và ')} phút (0 = lúc bắt đầu)` : 'Đã tắt'}</Copy>
    {locked && <Copy style={{ color: colors.muted, fontSize: 12 }}>Bản thảo đã gửi được giữ nguyên để thử lại an toàn. Muốn đổi nội dung, hãy yêu cầu một bản thảo mới.</Copy>}
    {conflicts.length > 0 && <CalendarConflictChoices key={conflictRevision} proposal={draft} conflicts={conflicts} disabled={loading || disabled} onResolved={() => { void refreshConflicts(); }} onContinue={() => { void confirm(true); }} />}
    {!!error && <Copy accessibilityRole="alert" style={{ color: colors.danger }}>{error}</Copy>}
    {loading && <ActivityIndicator color={colors.accent} accessibilityLabel="Đang tạo lịch" />}
    <Action compact={compact} label={loading ? 'Đang xác nhận…' : locked ? 'Thử xác nhận lại' : 'Xác nhận tạo lịch'} icon={Check} primary disabled={loading || disabled || conflicts.length > 0} onPress={() => { void confirm(); }} />
    <Action compact={compact} label="Chỉnh sửa qua trò chuyện" icon={Edit3} disabled={loading || disabled} onPress={onEdit} />
    <Copy style={{ color: colors.muted, fontSize: 11 }}>Chỉ khi bạn xác nhận, Calendai mới tạo lịch và gửi lời mời.</Copy>
  </Panel>;
}
