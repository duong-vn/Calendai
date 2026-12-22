'use client';

import { memo, useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import dynamic from 'next/dynamic';
import { useChat } from 'ai/react';
import type { Message } from 'ai';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  AlertCircle,
  ArrowUp,
  Calendar,
  Clock,
  ExternalLink,
  Globe,
  Loader2,
  Mic,
  MicOff,
  RotateCcw,
  Sparkles,
  User,
  Video,
} from 'lucide-react';
import type { CalendarEventResult } from '@/lib/calendar/types';
import { safeHttpsUrl, safeMarkdownUrl } from '@/lib/links';
import {
  getUpcomingEventsEmptyMessage,
  getUpcomingEventsHeading,
  parseMeetingProposalResult,
  parseUpcomingEventsResult,
} from '@/lib/chat/tool-results';
import {
  type ChatSession,
  deriveSessionTitle,
  discardSessionIfEmpty,
  generateSessionId,
  getActiveSessionId,
  loadAllSessions,
  saveConfirmedEvent,
  saveCurrentSession,
  saveConfirmationPayload,
  type MeetingConfirmationPayload,
  SESSION_CONFIRMATION_CHANGED_EVENT,
  type SessionConfirmationChangedDetail,
  setActiveSessionId,
} from '@/lib/chat/session-storage';
import {
  MAX_CHAT_MESSAGE_LENGTH,
  MAX_CHAT_MESSAGES,
  formatChatErrorMessage,
} from '@/lib/chat/errors';
import { EventCreatedCard } from './EventCreatedCard';
import {
  MeetingPreviewCard,
  type MeetingProposalData,
} from './MeetingPreviewCard';
import { ReminderSettings } from './ReminderSettings';
import { formatEventTime } from './UpcomingEventCard';

// Lazy-load drawer only when opened
const Sidenote = dynamic(
  () => import('./Sidenote').then((mod) => mod.Sidenote),
  { ssr: false }
);

const MARKDOWN_PLUGINS = [remarkGfm];

function areRecordsEqual<T>(a: Record<string, T>, b: Record<string, T>): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  return keysA.every(
    (key) =>
      Object.prototype.hasOwnProperty.call(b, key) &&
      (a[key] === b[key] || JSON.stringify(a[key]) === JSON.stringify(b[key]))
  );
}

const MARKDOWN_COMPONENTS = {
  p: ({ children }: { children?: React.ReactNode }) => (
    <p className="mb-2 last:mb-0 leading-relaxed">{children}</p>
  ),
  strong: ({ children }: { children?: React.ReactNode }) => (
    <strong className="font-semibold text-[#1f1f1f] dark:text-[#fbbf24]">
      {children}
    </strong>
  ),
  em: ({ children }: { children?: React.ReactNode }) => (
    <em className="italic">{children}</em>
  ),
  ul: ({ children }: { children?: React.ReactNode }) => (
    <ul className="my-2 list-disc pl-5 space-y-1">{children}</ul>
  ),
  ol: ({ children }: { children?: React.ReactNode }) => (
    <ol className="my-2 list-decimal pl-5 space-y-1">{children}</ol>
  ),
  li: ({ children }: { children?: React.ReactNode }) => (
    <li className="leading-relaxed">{children}</li>
  ),
  a: ({ href, children }: { href?: string; children?: React.ReactNode }) => {
    const safeHref = safeMarkdownUrl(href);
    if (!safeHref) {
      return <span>{children}</span>;
    }
    return (
      <a
        href={safeHref}
        target="_blank"
        rel="noopener noreferrer"
        className="text-[#c25e2e] font-semibold underline decoration-[#c25e2e]/60 hover:text-[#a6491e] dark:text-[#e07a3f] dark:decoration-[#e07a3f]/60 dark:hover:text-[#f39c6b]"
      >
        {children}
      </a>
    );
  },
  img: () => null,
  code: ({ children }: { children?: React.ReactNode }) => (
    <code className="rounded-md border border-[#2d2015]/30 bg-[#ede4d5] px-1.5 py-0.5 text-xs text-[#c25e2e] font-mono dark:border-[#453427] dark:bg-[#2a221b] dark:text-[#e07a3f]">
      {children}
    </code>
  ),
};

interface ChatMessageItemProps {
  message: Message;
  isLast: boolean;
  isLoading: boolean;
  error?: Error;
  confirmedEvents: Record<string, { event: CalendarEventResult; isMock?: boolean }>;
  confirmationPayloads: Record<string, MeetingConfirmationPayload>;
  onSubmitPayload: (payload: MeetingConfirmationPayload) => () => boolean;
  onConfirmSuccess: (proposalId: string, event: CalendarEventResult, isMock?: boolean) => void;
  onEditRequest: (proposal: MeetingProposalData) => void;
  onReload: () => void;
}

const ChatMessageItem = memo(function ChatMessageItem({
  message,
  isLast,
  isLoading,
  error,
  confirmedEvents,
  confirmationPayloads,
  onSubmitPayload,
  onConfirmSuccess,
  onEditRequest,
  onReload,
}: ChatMessageItemProps) {
  const isUser = message.role === 'user';
  const hasContent = typeof message.content === 'string' && message.content.length > 0;
  const toolInvocations = Array.isArray(message.toolInvocations)
    ? message.toolInvocations.filter(
        (tool): tool is NonNullable<Message['toolInvocations']>[number] =>
          Boolean(tool && typeof tool === 'object')
      )
    : [];
  const hasToolResult = (tool: NonNullable<Message['toolInvocations']>[number]) =>
    tool.state === 'result' || 'result' in tool;
  const proposalResults = toolInvocations.filter(
    (tool) => tool.toolName === 'proposeMeeting' && hasToolResult(tool)
  );
  const compactProposals = !isUser && proposalResults.length > 1;
  const renderProposal = (rawResult: unknown, toolCallId: string) => {
    const proposal = parseMeetingProposalResult(rawResult);
    if (!proposal) {
      return (
        <div
          key={toolCallId}
          role="alert"
          className="space-y-1 rounded-xl border-2 border-[#2d2015] bg-[#fdf2f0] p-3 text-xs shadow-[2px_2px_0px_#2d2015] dark:border-[#453427] dark:bg-[#2b1614] dark:shadow-[2px_2px_0px_#453427]"
        >
          <div className="flex items-center gap-1.5 font-semibold text-[#a63024] dark:text-[#f87171]">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span>Dữ liệu bản thảo cuộc họp không hợp lệ hoặc bị thiếu.</span>
          </div>
          <p className="text-[#786455] dark:text-[#ba9f88]">
            Vui lòng yêu cầu Calendai tạo lại bản thảo.
          </p>
        </div>
      );
    }
    const confirmedEvent = confirmedEvents[proposal.proposalId];
    if (
      confirmedEvent?.event &&
      typeof confirmedEvent.event === 'object' &&
      typeof confirmedEvent.event.summary === 'string'
    ) {
      return <EventCreatedCard key={toolCallId} event={confirmedEvent.event} isMock={confirmedEvent.isMock} />;
    }
    return <MeetingPreviewCard key={toolCallId} compact={compactProposals} proposal={proposal}
      submittedPayload={confirmationPayloads[proposal.proposalId]} onSubmitPayload={onSubmitPayload}
      onConfirmSuccess={(event, isMock) => onConfirmSuccess(proposal.proposalId, event, isMock)}
      onEditRequest={() => onEditRequest(proposal)} />;
  };
  const isEmptyAssistant =
    !isUser &&
    !hasContent &&
    toolInvocations.length === 0;

  // Do not render empty phantom assistant messages if not loading and no error
  if (isEmptyAssistant && !isLoading && !error) {
    return null;
  }

  return (
    <div
      className={`flex items-start gap-2 sm:gap-3 ${
        isUser ? 'flex-row-reverse' : 'flex-row'
      }`}
    >
      {/* Avatar */}
      <div
        className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-xs font-bold border-2 ${
          isUser
            ? 'bg-[#c25e2e] text-white border-[#2d2015] shadow-[1px_1px_0px_#2d2015] dark:bg-[#e07a3f] dark:border-[#453427] dark:text-[#14110f] dark:shadow-[1px_1px_0px_#453427]'
            : 'bg-[#ede4d5] text-[#c25e2e] border-[#2d2015] shadow-[1px_1px_0px_#2d2015] dark:bg-[#211a14] dark:border-[#d49439] dark:text-[#fbbf24] dark:shadow-[1px_1px_0px_#453427]'
        }`}
      >
        {isUser ? <User className="h-4 w-4" /> : <Sparkles className="h-4 w-4" />}
      </div>

      {/* Message Bubble - expands with content up to max-width limit */}
      <div
        className={`min-w-0 w-full sm:w-fit sm:max-w-[85%] lg:max-w-[78%] space-y-2.5 [overflow-wrap:anywhere] ${
          isUser
            ? 'rounded-2xl rounded-tr-xs bg-[#e8d5c4] px-4 py-3 text-sm text-[#2b1f17] border-2 border-[#2d2015] shadow-[2px_2px_0px_#2d2015] dark:bg-[#3d2719] dark:border-[#e07a3f] dark:text-[#fde8dc] dark:shadow-[2px_2px_0px_#2d1b11]'
            : 'rounded-2xl rounded-tl-xs bg-[#fffaf2] px-3 py-3 sm:px-5 sm:py-3.5 text-sm text-[#2b1f17] border-2 border-[#2d2015] shadow-[2px_2px_0px_#2d2015] dark:bg-[#211a14] dark:text-[#f5ebd9] dark:border-[#453427] dark:shadow-[2px_2px_0px_#453427]'
        }`}
      >
        {hasContent && (
          <div className="min-w-0 leading-relaxed text-sm break-words [&_pre]:max-w-full [&_pre]:overflow-x-auto [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto [&_img]:max-w-full">
            <ReactMarkdown
              remarkPlugins={MARKDOWN_PLUGINS}
              components={MARKDOWN_COMPONENTS}
            >
              {message.content}
            </ReactMarkdown>
          </div>
        )}

        {/* Empty Assistant State: only show thinking while loading, or retry if real error */}
        {isEmptyAssistant && (
          isLoading && isLast ? (
            <div className="flex items-center gap-2.5 py-0.5 text-xs text-[#786455] dark:text-[#ba9f88]">
              <span className="flex items-center gap-1">
                <span className="h-1.5 w-1.5 rounded-full bg-[#c25e2e] animate-pulse dark:bg-[#e07a3f]" />
                <span className="h-1.5 w-1.5 rounded-full bg-[#d49439] animate-pulse [animation-delay:150ms] dark:bg-[#fbbf24]" />
                <span className="h-1.5 w-1.5 rounded-full bg-[#1f7560] animate-pulse [animation-delay:300ms] dark:bg-[#2dd4bf]" />
              </span>
              <span className="font-medium text-[#2b1f17] dark:text-[#f5ebd9]">
                Calendai đang suy nghĩ...
              </span>
            </div>
          ) : error && isLast ? (
            <div className="flex items-center justify-between gap-3 text-xs text-[#786455] dark:text-[#ba9f88]">
              <div className="flex items-center gap-1.5">
                <AlertCircle className="h-3.5 w-3.5 text-[#c25e2e] shrink-0" />
                <span>Chưa nhận được phản hồi từ trợ lý AI.</span>
              </div>
              <button
                type="button"
                onClick={onReload}
                className="font-medium text-[#c25e2e] hover:underline shrink-0 dark:text-[#e07a3f]"
              >
                Thử lại
              </button>
            </div>
          ) : null
        )}

        {/* Tool Invocations */}
        {toolInvocations.map((toolInvocation, toolIndex) => {
          const { toolName } = toolInvocation;
          const toolCallId =
            typeof toolInvocation.toolCallId === 'string' && toolInvocation.toolCallId
              ? toolInvocation.toolCallId
              : `${toolName || 'tool'}-${toolIndex}`;

          if (toolName === 'proposeMeeting') {
            if (hasToolResult(toolInvocation)) {
              if (toolInvocation !== proposalResults[0]) return null;
              return <ol key="meeting-proposals" role={compactProposals ? 'list' : 'presentation'}
                aria-label={compactProposals ? 'Các cuộc họp đề xuất' : undefined}
                className={compactProposals ? 'min-w-0 divide-y divide-[#2d2015]/20 dark:divide-[#453427]' : undefined}>
                {proposalResults.map((tool, proposalIndex) => (
                  <li
                    key={
                      typeof tool.toolCallId === 'string' && tool.toolCallId
                        ? tool.toolCallId
                        : `proposal-${proposalIndex}`
                    }
                    role={compactProposals ? 'listitem' : 'presentation'}
                    className={compactProposals ? 'min-w-0 py-3 first:pt-0 last:pb-0' : undefined}
                  >
                    {renderProposal(
                      'result' in tool ? tool.result : undefined,
                      typeof tool.toolCallId === 'string' && tool.toolCallId
                        ? tool.toolCallId
                        : `proposal-${proposalIndex}`
                    )}
                  </li>
                ))}
              </ol>;
            }

            if (isLoading && isLast) {
              return (
                <div
                  key={toolCallId}
                  className="flex items-center gap-2 rounded-xl border-2 border-[#2d2015] bg-[#ede4d5]/60 p-3 text-xs text-[#c25e2e] dark:border-[#453427] dark:bg-[#211a14] dark:text-[#e07a3f]"
                >
                  <Loader2 className="h-4 w-4 animate-spin text-[#c25e2e] dark:text-[#e07a3f]" />
                  <span>Đang chuẩn bị thẻ xem trước Google Calendar...</span>
                </div>
              );
            }

            return (
              <div
                key={toolCallId}
                className="space-y-1 rounded-xl border-2 border-[#2d2015] bg-[#fdf2f0] p-3 text-xs shadow-[2px_2px_0px_#2d2015] dark:border-[#453427] dark:bg-[#2b1614] dark:shadow-[2px_2px_0px_#453427]"
              >
                <div className="flex items-center gap-1.5 font-semibold text-[#a63024] dark:text-[#f87171]">
                  <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                  <span>Chưa hoàn tất tạo bản thảo cuộc họp.</span>
                </div>
                <p className="text-[#786455] dark:text-[#ba9f88]">
                  Hãy nhắn yêu cầu lại để trợ lý tiếp tục.
                </p>
              </div>
            );
          }

          if (toolName === 'listUpcomingEvents') {
            if (hasToolResult(toolInvocation)) {
              const parsed = parseUpcomingEventsResult(
                'result' in toolInvocation ? toolInvocation.result : undefined
              );

              if (parsed.status === 'invalid') {
                return (
                  <div
                    key={toolCallId}
                    role="alert"
                    className="space-y-1 rounded-xl border-2 border-[#2d2015] bg-[#fdf2f0] p-3 text-xs shadow-[2px_2px_0px_#2d2015] dark:border-[#453427] dark:bg-[#2b1614] dark:shadow-[2px_2px_0px_#453427]"
                  >
                    <div className="flex items-center gap-1.5 font-semibold text-[#a63024] dark:text-[#f87171]">
                      <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                      <span>Dữ liệu lịch trả về không hợp lệ hoặc bị thiếu.</span>
                    </div>
                    <p className="text-[#786455] dark:text-[#ba9f88]">
                      Vui lòng thử tra cứu lịch lại.
                    </p>
                  </div>
                );
              }

              if (parsed.status === 'error') {
                return (
                  <div
                    key={toolCallId}
                    className="rounded-xl border-2 border-[#2d2015] bg-[#fffaf2] p-3 text-xs text-[#c25e2e] shadow-[2px_2px_0px_#2d2015] dark:border-[#453427] dark:bg-[#211a14] dark:text-[#e07a3f] dark:shadow-[2px_2px_0px_#453427]"
                  >
                    {parsed.error}
                  </div>
                );
              }

              const toolArgs = 'args' in toolInvocation ? toolInvocation.args : undefined;
              const heading = getUpcomingEventsHeading(toolArgs, parsed.isMock);
              const emptyMessage = getUpcomingEventsEmptyMessage(toolArgs);

              return (
                <div
                  key={toolCallId}
                  className="my-2 space-y-2 rounded-2xl border-2 border-[#2d2015] bg-[#fffaf2] p-4 shadow-[2px_2px_0px_#2d2015] dark:border-[#453427] dark:bg-[#211a14] dark:shadow-[2px_2px_0px_#453427]"
                >
                  <div className="flex items-center gap-2 text-xs font-bold text-[#2b1f17] dark:text-[#f5ebd9]">
                    <Calendar className="h-4 w-4 shrink-0 text-[#c25e2e] dark:text-[#e07a3f]" />
                    <span>{heading}</span>
                  </div>
                  {parsed.events.length > 0 ? (
                    <div className="space-y-1.5 pt-1">
                      {parsed.events.map((evt, evtIndex) => {
                        const safeMeetLink = safeHttpsUrl(evt.hangoutLink, 'meet');
                        const safeCalendarLink = safeHttpsUrl(evt.htmlLink, 'calendar');
                        return (
                          <div
                            key={`${evt.id}-${evtIndex}`}
                            className="flex items-start justify-between gap-2 rounded-xl bg-[#ede4d5]/50 p-2.5 text-xs border border-[#2d2015]/30 dark:bg-[#2a221b] dark:border-[#453427]"
                          >
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="font-medium text-[#2b1f17] [overflow-wrap:anywhere] dark:text-[#f5ebd9]">
                                {evt.summary}
                              </div>
                              <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[#786455] dark:text-[#ba9f88]">
                                <Clock className="h-3 w-3 shrink-0 text-[#c25e2e] dark:text-[#e07a3f]" />
                                <span>{formatEventTime(evt.start, evt.isAllDay)}</span>
                              </div>
                            </div>
                            {(safeMeetLink || safeCalendarLink) && (
                              <div className="flex shrink-0 items-center gap-1.5">
                                {safeMeetLink && (
                                  <a
                                    href={safeMeetLink}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="flex items-center gap-1 rounded-full border border-[#2d2015] bg-[#ede4d5] px-2.5 py-0.5 text-[11px] font-bold text-[#1f7560] hover:bg-[#fffaf2] transition-colors dark:border-[#453427] dark:bg-[#211a14] dark:text-[#2dd4bf] dark:hover:bg-[#2a221b]"
                                  >
                                    <Video className="h-3 w-3" />
                                    <span>Meet</span>
                                  </a>
                                )}
                                {safeCalendarLink && (
                                  <a
                                    href={safeCalendarLink}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="flex h-6 w-6 items-center justify-center rounded-full border border-[#2d2015]/30 bg-[#fffaf2] text-[#786455] hover:border-[#2d2015] hover:text-[#c25e2e] transition-colors dark:border-[#453427] dark:bg-[#211a14] dark:text-[#ba9f88] dark:hover:text-[#e07a3f]"
                                    title="Mở trên Google Calendar"
                                    aria-label="Mở trên Google Calendar"
                                  >
                                    <ExternalLink className="h-3.5 w-3.5" />
                                  </a>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="text-xs text-[#786455] italic dark:text-[#ba9f88]">
                      {emptyMessage}
                    </p>
                  )}
                  {parsed.note && (
                    <p className="text-[11px] text-[#786455] italic dark:text-[#ba9f88]">
                      {parsed.note}
                    </p>
                  )}
                </div>
              );
            }

            if (isLoading && isLast) {
              return (
                <div
                  key={toolCallId}
                  className="flex items-center gap-2 rounded-xl border-2 border-[#2d2015] bg-[#ede4d5]/50 p-3 text-xs text-[#786455] dark:border-[#453427] dark:bg-[#211a14] dark:text-[#ba9f88]"
                >
                  <Loader2 className="h-4 w-4 animate-spin text-[#c25e2e] dark:text-[#e07a3f]" />
                  <span>Đang tra cứu Google Calendar...</span>
                </div>
              );
            }

            return (
              <div
                key={toolCallId}
                className="space-y-1 rounded-xl border-2 border-[#2d2015] bg-[#fdf2f0] p-3 text-xs shadow-[2px_2px_0px_#2d2015] dark:border-[#453427] dark:bg-[#2b1614] dark:shadow-[2px_2px_0px_#453427]"
              >
                <div className="flex items-center gap-1.5 font-semibold text-[#a63024] dark:text-[#f87171]">
                  <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                  <span>Chưa hoàn tất tải dữ liệu lịch.</span>
                </div>
                <p className="text-[#786455] dark:text-[#ba9f88]">
                  Hãy nhắn yêu cầu lại để trợ lý tiếp tục.
                </p>
              </div>
            );
          }

          return null;
        })}
      </div>
    </div>
  );
});

const QUICK_PROMPTS = [
  {
    title: 'Họp nhóm dự án',
    tag: 'CHRONO-DISPATCH',
    desc: 'Lúc 10h sáng mai trong 45 phút có Google Meet',
    prompt: 'Họp nhóm dự án vào 10h sáng mai trong 45 phút, có Google Meet nhé',
    cardStyle:
      'border-2 border-[#2d2015] bg-[#fffaf2] shadow-[3px_3px_0px_#2d2015] hover:shadow-[5px_5px_0px_#2d2015] hover:border-[#c25e2e] dark:bg-[#211a14] dark:border-[#453427] dark:shadow-[3px_3px_0px_#453427] hover:dark:border-[#e07a3f] hover:dark:shadow-[5px_5px_0px_#e07a3f]',
    arrowColor: 'text-[#c25e2e] dark:text-[#e07a3f]',
    accentBadge: 'bg-[#f5eee1] text-[#c25e2e] border-[#2d2015] dark:bg-[#2a221b] dark:text-[#e07a3f] dark:border-[#453427]',
  },
  {
    title: 'Gặp gỡ đối tác',
    tag: 'DIPLOMAT-VOYAGE',
    desc: 'partner@company.com vào 14:00 thứ 6 tuần này',
    prompt: 'Lên lịch gặp partner@company.com lúc 14:00 thứ 6 tuần này',
    cardStyle:
      'border-2 border-[#2d2015] bg-[#fffaf2] shadow-[3px_3px_0px_#2d2015] hover:shadow-[5px_5px_0px_#2d2015] hover:border-[#d49439] dark:bg-[#211a14] dark:border-[#453427] dark:shadow-[3px_3px_0px_#453427] hover:dark:border-[#fbbf24] hover:dark:shadow-[5px_5px_0px_#fbbf24]',
    arrowColor: 'text-[#d49439] dark:text-[#fbbf24]',
    accentBadge: 'bg-[#f5eee1] text-[#d49439] border-[#2d2015] dark:bg-[#2a221b] dark:text-[#fbbf24] dark:border-[#453427]',
  },
  {
    title: 'Xem lịch trình',
    tag: 'TIME-INDEX',
    desc: 'Kiểm tra các cuộc họp sắp diễn ra',
    prompt: 'Xem các cuộc họp sắp tới của tôi',
    cardStyle:
      'border-2 border-[#2d2015] bg-[#fffaf2] shadow-[3px_3px_0px_#2d2015] hover:shadow-[5px_5px_0px_#2d2015] hover:border-[#1f7560] dark:bg-[#211a14] dark:border-[#453427] dark:shadow-[3px_3px_0px_#453427] hover:dark:border-[#2dd4bf] hover:dark:shadow-[5px_5px_0px_#2dd4bf]',
    arrowColor: 'text-[#1f7560] dark:text-[#2dd4bf]',
    accentBadge: 'bg-[#f5eee1] text-[#1f7560] border-[#2d2015] dark:bg-[#2a221b] dark:text-[#2dd4bf] dark:border-[#453427]',
  },
];

interface SpeechRecognitionEventLike extends Event {
  resultIndex: number;
  results: {
    [index: number]: {
      isFinal: boolean;
      [index: number]: {
        transcript: string;
      };
    };
    length: number;
  };
}

interface SpeechRecognitionLike extends EventTarget {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  start: () => void;
  stop: () => void;
  abort: () => void;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((event: Event & { error: string }) => void) | null;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
}

type SpeechRecognitionConstructor = new () => SpeechRecognitionLike;

interface ChatInterfaceProps {
  isAuthenticated: boolean;
  historyScope?: string;
  activeSessionId?: string | null;
  onSessionsChange?: () => void;
  isTipsOpen?: boolean;
  onToggleTips?: () => void;
  onClearSession?: () => void;
}

export function ChatInterface({
  isAuthenticated,
  historyScope = 'guest',
  activeSessionId: propActiveSessionId,
  onSessionsChange,
  isTipsOpen: externalTipsOpen,
  onToggleTips: externalToggleTips,
  onClearSession,
}: ChatInterfaceProps) {
  const [internalTipsOpen, setInternalTipsOpen] = useState(false);
  const isTipsOpen =
    externalTipsOpen !== undefined ? externalTipsOpen : internalTipsOpen;
  const toggleTips =
    externalToggleTips || (() => setInternalTipsOpen((prev) => !prev));

  const [currentSessionId, setCurrentSessionId] = useState<string>(() => {
    return propActiveSessionId || getActiveSessionId(historyScope) || generateSessionId();
  });
  const currentSessionIdRef = useRef(currentSessionId);
  currentSessionIdRef.current = currentSessionId;
  const prevPropActiveSessionIdRef = useRef(propActiveSessionId);
  const hydratedSessionKeyRef = useRef<string | null>(null);
  const pendingHydrateSyncRef = useRef<{
    sessionId: string;
    historyScope: string;
    messageCount: number;
    confirmedEvents: Record<string, { event: CalendarEventResult; isMock?: boolean }>;
  } | null>(null);
  const wasPersistedRef = useRef(false);
  const propActiveSessionIdRef = useRef(propActiveSessionId);
  propActiveSessionIdRef.current = propActiveSessionId;
  const onSessionsChangeRef = useRef(onSessionsChange);
  onSessionsChangeRef.current = onSessionsChange;
  const historyScopeRef = useRef(historyScope);
  historyScopeRef.current = historyScope;
  const lastResponseStatusRef = useRef<number | null>(null);
  const [lastErrorStatus, setLastErrorStatus] = useState<number | null>(null);
  const pendingRollbackRef = useRef<{
    sessionId: string;
    historyScope: string;
    previousMessages: Message[];
    wasPersistedBefore: boolean;
  } | null>(null);
  const messagesRef = useRef<Message[]>([]);
  const confirmedEventsRef = useRef<
    Record<string, { event: CalendarEventResult; isMock?: boolean }>
  >({});
  const setMessagesRef = useRef<((messages: Message[]) => void) | undefined>(undefined);

  const handleChatResponse = useCallback((response: Response) => {
    lastResponseStatusRef.current = response.status;
  }, []);

  const handleChatError = useCallback(() => {
    const status = lastResponseStatusRef.current;
    setLastErrorStatus(status);
    const pending = pendingRollbackRef.current;
    pendingRollbackRef.current = null;

    if (status !== 400 && status !== 413) {
      return;
    }
    if (
      pending &&
      (pending.sessionId !== currentSessionIdRef.current ||
        pending.historyScope !== historyScopeRef.current)
    ) {
      return;
    }

    const currentMessages = messagesRef.current;
    let nextMessages: Message[] | null = null;
    if (pending) {
      nextMessages = pending.previousMessages;
    } else if (
      currentMessages.length > 0 &&
      currentMessages[currentMessages.length - 1]?.role === 'user'
    ) {
      nextMessages = currentMessages.slice(0, -1);
    }

    if (nextMessages === null) return;
    if (typeof setMessagesRef.current === 'function') {
      setMessagesRef.current(nextMessages);
    }

    if (
      nextMessages.length === 0 &&
      Object.keys(confirmedEventsRef.current).length === 0
    ) {
      const targetScope = pending?.historyScope ?? historyScopeRef.current;
      const targetSessionId = pending?.sessionId ?? currentSessionIdRef.current;
      const allSessions = loadAllSessions(targetScope);
      const existing = allSessions.find((s) => s.id === targetSessionId);
      const shouldResetInPlace =
        Boolean(existing) &&
        (Boolean(pending?.wasPersistedBefore) ||
          propActiveSessionIdRef.current === targetSessionId ||
          allSessions.length > 1);

      if (existing && shouldResetInPlace) {
        saveCurrentSession(
          {
            ...existing,
            title: 'Cuộc trò chuyện mới',
            messages: [],
            updatedAt: Date.now(),
          },
          targetScope,
          { activate: getActiveSessionId(targetScope) === targetSessionId }
        );
        onSessionsChangeRef.current?.();
      } else {
        discardSessionIfEmpty(targetSessionId, targetScope);
        wasPersistedRef.current = false;
        hydratedSessionKeyRef.current = null;
        pendingHydrateSyncRef.current = null;
        onSessionsChangeRef.current?.();
      }
    }
  }, []);

  const {
    messages,
    setMessages,
    input,
    handleInputChange,
    handleSubmit,
    isLoading,
    error,
    reload,
    setInput,
    stop,
  } = useChat({
    api: '/api/chat',
    onResponse: handleChatResponse,
    onError: handleChatError,
  });
  messagesRef.current = messages;
  setMessagesRef.current = setMessages;
  const stopRef = useRef(stop);
  stopRef.current = stop;
  const prevHistoryScopeRef = useRef(historyScope);

  useEffect(() => {
    return () => {
      stopRef.current?.();
    };
  }, []);

  const [confirmedEvents, setConfirmedEvents] = useState<
    Record<string, { event: CalendarEventResult; isMock?: boolean }>
  >({});
  confirmedEventsRef.current = confirmedEvents;

  const [confirmationPayloads, setConfirmationPayloads] = useState<Record<string, MeetingConfirmationPayload>>({});

  const isInputTooLong = input.length > MAX_CHAT_MESSAGE_LENGTH;
  const isConversationAtMessageLimit = messages.length >= MAX_CHAT_MESSAGES;
  const inputLimitError = isInputTooLong
    ? `Tin nhắn vượt quá giới hạn 30.000 ký tự (${input.length}/30.000). Vui lòng rút gọn trước khi gửi.`
    : isConversationAtMessageLimit
      ? 'Hội thoại đã đạt giới hạn tối đa 200 tin nhắn. Vui lòng làm mới hội thoại để tiếp tục.'
      : null;

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const adjustTextareaHeight = () => {
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
      textareaRef.current.style.height = `${Math.min(textareaRef.current.scrollHeight, 140)}px`;
    }
  };

  const handleTextareaChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    handleInputChange(e);
    adjustTextareaHeight();
  };

  const submitUserMessage = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (isLoading || !input.trim() || isInputTooLong || isConversationAtMessageLimit) {
      return;
    }
    cancelVoiceRecognition();
    const existingInStorage = loadAllSessions(historyScope).some(
      (s) => s.id === currentSessionId
    );
    pendingRollbackRef.current = {
      sessionId: currentSessionId,
      historyScope,
      previousMessages: messages,
      wasPersistedBefore: existingInStorage,
    };
    lastResponseStatusRef.current = null;
    setLastErrorStatus(null);
    handleSubmit(e);
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Safari can end composition before the confirming Enter reaches the textarea.
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) {
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      const fakeEvent = {
        preventDefault: () => {},
      } as unknown as React.FormEvent<HTMLFormElement>;
      submitUserMessage(fakeEvent);
    }
  };

  const onFormSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    submitUserMessage(e);
  };

  const handleReload = useCallback(() => {
    const currentMessages = messagesRef.current;
    const lastMessage = currentMessages[currentMessages.length - 1];
    const previousMessages =
      lastMessage?.role === 'user' ? currentMessages.slice(0, -1) : currentMessages;
    const existingInStorage = loadAllSessions(historyScopeRef.current).some(
      (s) => s.id === currentSessionIdRef.current
    );
    pendingRollbackRef.current = {
      sessionId: currentSessionIdRef.current,
      historyScope: historyScopeRef.current,
      previousMessages,
      wasPersistedBefore:
        existingInStorage &&
        (previousMessages.length > 0 ||
          propActiveSessionIdRef.current === currentSessionIdRef.current),
    };
    lastResponseStatusRef.current = null;
    setLastErrorStatus(null);
    reload();
  }, [reload]);

  const [isListening, setIsListening] = useState(false);
  const [isSpeechSupported, setIsSpeechSupported] = useState(false);
  const [speechError, setSpeechError] = useState<string | null>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);

  const releaseRecognition = useCallback((abort: boolean) => {
    const recognition = recognitionRef.current;
    recognitionRef.current = null;
    if (!recognition) return;

    recognition.onstart = null;
    recognition.onend = null;
    recognition.onerror = null;
    recognition.onresult = null;
    if (abort) {
      try {
        recognition.abort();
      } catch {
        // Some browsers throw once the native recognizer has already ended.
        // Its handlers are detached regardless, so stale results cannot edit input.
      }
    }
  }, []);

  const cancelVoiceRecognition = useCallback(() => {
    releaseRecognition(true);
    setIsListening(false);
  }, [releaseRecognition]);

  useEffect(() => {
    const win = window as unknown as {
      SpeechRecognition?: SpeechRecognitionConstructor;
      webkitSpeechRecognition?: SpeechRecognitionConstructor;
    };
    setIsSpeechSupported(Boolean(win.SpeechRecognition || win.webkitSpeechRecognition));

    return () => releaseRecognition(true);
  }, [releaseRecognition]);

  useEffect(() => {
    const prevPropActiveSessionId = prevPropActiveSessionIdRef.current;
    prevPropActiveSessionIdRef.current = propActiveSessionId;
    if (prevPropActiveSessionId === propActiveSessionId) return;
    // Adopting this instance's own newly persisted session ID is not a session switch.
    if (!prevPropActiveSessionId && propActiveSessionId === currentSessionIdRef.current) return;
    cancelVoiceRecognition();
    stopRef.current?.();
  }, [propActiveSessionId, cancelVoiceRecognition]);

  useEffect(() => {
    if (prevHistoryScopeRef.current === historyScope) return;
    prevHistoryScopeRef.current = historyScope;
    cancelVoiceRecognition();
    stopRef.current?.();
  }, [historyScope, cancelVoiceRecognition]);

  useEffect(() => {
    if (isLoading) cancelVoiceRecognition();
  }, [isLoading, cancelVoiceRecognition]);

  useEffect(() => {
    adjustTextareaHeight();
  }, [input]);

  const toggleVoiceRecognition = useCallback(() => {
    if (isLoading) return;

    // The ref owns pending-start and pending-stop states too. React state alone
    // permits overlapping recognizers before the browser emits start/end events.
    if (recognitionRef.current) {
      try {
        recognitionRef.current.stop();
      } catch {
        cancelVoiceRecognition();
        setSpeechError('Không thể dừng nhận diện giọng nói. Vui lòng thử lại.');
      }
      return;
    }

    const win = window as unknown as {
      SpeechRecognition?: SpeechRecognitionConstructor;
      webkitSpeechRecognition?: SpeechRecognitionConstructor;
    };
    const SpeechRecognitionClass = win.SpeechRecognition || win.webkitSpeechRecognition;
    if (!SpeechRecognitionClass) return;

    setSpeechError(null);
    try {
      const recognition = new SpeechRecognitionClass();
      recognition.continuous = true;
      recognition.interimResults = false;
      recognition.lang = 'vi-VN';

      recognition.onresult = (event: SpeechRecognitionEventLike) => {
        if (recognitionRef.current !== recognition) return;
        const transcripts: string[] = [];
        for (let index = event.resultIndex; index < event.results.length; index++) {
          const result = event.results[index];
          const transcript = result?.[0]?.transcript?.trim();
          if (result?.isFinal && transcript) transcripts.push(transcript);
        }
        if (transcripts.length > 0) {
          setInput((prev) => [prev.trim(), ...transcripts].filter(Boolean).join(' '));
        }
      };

      recognition.onerror = (event) => {
        if (recognitionRef.current !== recognition) return;
        cancelVoiceRecognition();
        switch (event.error) {
          case 'aborted':
            break;
          case 'not-allowed':
            setSpeechError('Vui lòng cấp quyền truy cập micro trong trình duyệt để nhập bằng giọng nói.');
            break;
          case 'audio-capture':
            setSpeechError('Không tìm thấy micro. Vui lòng kiểm tra thiết bị và thử lại.');
            break;
          case 'no-speech':
            setSpeechError('Chưa nghe rõ giọng nói. Vui lòng thử nói lại.');
            break;
          case 'network':
            setSpeechError('Không thể nhận diện giọng nói. Vui lòng kiểm tra kết nối mạng và thử lại.');
            break;
          case 'service-not-allowed':
          case 'language-not-supported':
            setSpeechError('Trình duyệt không hỗ trợ nhận diện giọng nói tiếng Việt. Vui lòng nhập bằng bàn phím.');
            break;
          default:
            setSpeechError('Nhận diện giọng nói gặp lỗi. Vui lòng thử lại hoặc nhập bằng bàn phím.');
        }
      };

      recognition.onend = () => {
        if (recognitionRef.current !== recognition) return;
        releaseRecognition(false);
        setIsListening(false);
      };

      recognitionRef.current = recognition;
      setIsListening(true);
      recognition.start();
    } catch {
      cancelVoiceRecognition();
      setSpeechError('Không thể bắt đầu nhận diện giọng nói. Vui lòng kiểm tra quyền truy cập micro và thử lại.');
    }
  }, [isLoading, setInput, cancelVoiceRecognition, releaseRecognition]);

  // Restore chat session from localStorage on mount or when activeSessionId changes
  useEffect(() => {
    const sessions = loadAllSessions(historyScope);
    const targetId = propActiveSessionId || getActiveSessionId(historyScope);
    const target = sessions.find((s) => s.id === targetId) || sessions[0];

    if (!target) return;

    const targetKey = `${historyScope}:${target.id}`;
    // Avoid overwriting live in-memory state when the parent adopts the session ID we already own.
    if (hydratedSessionKeyRef.current === targetKey && target.id === currentSessionIdRef.current) {
      return;
    }

    hydratedSessionKeyRef.current = targetKey;
    currentSessionIdRef.current = target.id;
    wasPersistedRef.current = true;
    const restoredMessages = target.messages || [];
    const restoredConfirmed = target.confirmedEvents || {};
    pendingHydrateSyncRef.current =
      restoredMessages.length > 0 || Object.keys(restoredConfirmed).length > 0
        ? {
            sessionId: target.id,
            historyScope,
            messageCount: restoredMessages.length,
            confirmedEvents: restoredConfirmed,
          }
        : null;
    setCurrentSessionId(target.id);
    setActiveSessionId(target.id, historyScope);
    if (typeof setMessages === 'function') {
      setMessages(restoredMessages);
    }
    setConfirmedEvents(restoredConfirmed);
    setConfirmationPayloads(target.confirmationPayloads || {});
  }, [propActiveSessionId, setMessages, historyScope]);

  // Keep confirmation state synced if an unmounted instance settles while this session is open.
  useEffect(() => {
    const syncConfirmationState = () => {
      const target = loadAllSessions(historyScope).find((s) => s.id === currentSessionId);
      if (!target) return;
      const nextConfirmed = target.confirmedEvents || {};
      const nextPayloads = target.confirmationPayloads || {};
      setConfirmedEvents((prev) => (areRecordsEqual(prev, nextConfirmed) ? prev : nextConfirmed));
      setConfirmationPayloads((prev) => (areRecordsEqual(prev, nextPayloads) ? prev : nextPayloads));
    };

    syncConfirmationState();

    const handleConfirmationChange = (event: Event) => {
      const detail = (event as CustomEvent<SessionConfirmationChangedDetail>).detail;
      if (!detail) return;
      if (detail.scope !== (historyScope ?? null) || detail.sessionId !== currentSessionId) return;
      syncConfirmationState();
    };

    window.addEventListener(SESSION_CONFIRMATION_CHANGED_EVENT, handleConfirmationChange);
    return () => window.removeEventListener(SESSION_CONFIRMATION_CHANGED_EVENT, handleConfirmationChange);
  }, [currentSessionId, historyScope]);

  // Persist messages & confirmedEvents to current session in localStorage
  useEffect(() => {
    if (messages.length > 0 || Object.keys(confirmedEvents).length > 0) {
      const pendingHydration = pendingHydrateSyncRef.current;
      if (
        pendingHydration &&
        pendingHydration.sessionId === currentSessionId &&
        pendingHydration.historyScope === historyScope
      ) {
        pendingHydrateSyncRef.current = null;
        if (
          messages.length === pendingHydration.messageCount &&
          areRecordsEqual(confirmedEvents, pendingHydration.confirmedEvents)
        ) {
          return;
        }
      }

      const all = loadAllSessions(historyScope);
      const existing = all.find((s) => s.id === currentSessionId);
      const persistedActiveId = getActiveSessionId(historyScope);
      const wasKnownSession =
        wasPersistedRef.current ||
        propActiveSessionId === currentSessionId ||
        hydratedSessionKeyRef.current === `${historyScope}:${currentSessionId}`;

      // Do not resurrect a session that was already deleted from storage.
      if (!existing && wasKnownSession) {
        return;
      }

      const isActiveInStorage = !persistedActiveId || persistedActiveId === currentSessionId;
      const sessionToSave: ChatSession = {
        id: currentSessionId,
        title:
          existing?.title && existing.title !== 'Cuộc trò chuyện mới'
            ? existing.title
            : deriveSessionTitle(messages),
        createdAt: existing?.createdAt || Date.now(),
        updatedAt: Date.now(),
        messages,
        confirmedEvents: { ...existing?.confirmedEvents, ...confirmedEvents },
        confirmationPayloads: existing?.confirmationPayloads,
        confirmationAttempts: existing?.confirmationAttempts,
      };

      hydratedSessionKeyRef.current = `${historyScope}:${currentSessionId}`;
      wasPersistedRef.current = true;
      saveCurrentSession(sessionToSave, historyScope, { activate: isActiveInStorage });
      onSessionsChange?.();
    }
  }, [messages, confirmedEvents, currentSessionId, onSessionsChange, historyScope, propActiveSessionId]);

  // Auto scroll to latest message
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, isLoading]);

  const handlePromptClick = (prompt: string) => {
    setInput(prompt);
    setTimeout(() => {
      if (textareaRef.current) {
        textareaRef.current.focus();
        adjustTextareaHeight();
      }
    }, 0);
  };

  const handleClearChat = () => {
    cancelVoiceRecognition();
    stop?.();
    if (onClearSession) {
      onClearSession();
      return;
    }
    if (typeof setMessages === 'function') {
      setMessages([]);
    }
    setConfirmedEvents({});
    setConfirmationPayloads({});
    const newId = generateSessionId();
    hydratedSessionKeyRef.current = null;
    pendingHydrateSyncRef.current = null;
    wasPersistedRef.current = false;
    currentSessionIdRef.current = newId;
    setCurrentSessionId(newId);
    setActiveSessionId(newId, historyScope);
    onSessionsChange?.();
  };

  const handleSubmitPayload = useCallback((payload: MeetingConfirmationPayload) => {
    let discardSnapshot: () => boolean;
    try {
      discardSnapshot = saveConfirmationPayload(currentSessionId, payload, historyScope);
    } catch {
      throw new Error('Không thể lưu bản xác nhận. Vui lòng kiểm tra bộ nhớ trình duyệt rồi thử lại.');
    }
    setConfirmationPayloads((prev) => ({ ...prev, [payload.proposalId]: payload }));
    return () => {
      try {
        if (!discardSnapshot()) return false;
      } catch {
        throw new Error('Không thể xóa bản xác nhận đã bị từ chối. Vui lòng kiểm tra bộ nhớ trình duyệt rồi thử lại.');
      }
      setConfirmationPayloads((prev) => {
        if (prev[payload.proposalId] !== payload) return prev;
        const next = { ...prev };
        delete next[payload.proposalId];
        return next;
      });
      return true;
    };
  }, [currentSessionId, historyScope]);

  const handleConfirmSuccess = useCallback((
    proposalId: string,
    event: CalendarEventResult,
    isMock?: boolean
  ) => {
    // Persist before updating React state: this callback can finish after unmount.
    if (saveConfirmedEvent(currentSessionId, proposalId, event, isMock, historyScope)) {
      onSessionsChange?.();
    }
    setConfirmedEvents((prev) => ({
      ...prev,
      [proposalId]: { event, isMock },
    }));
  }, [currentSessionId, historyScope, onSessionsChange]);

  const handleEditRequest = useCallback((proposal: MeetingProposalData) => {
    setInput(`Tôi muốn chỉnh sửa thông tin cuộc họp "${proposal.summary}": `);
    setTimeout(() => {
      if (textareaRef.current) {
        textareaRef.current.focus();
        adjustTextareaHeight();
      }
    }, 0);
  }, [setInput]);

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 overflow-hidden bg-transparent">
      {/* Main Chat Stream Area */}
      <div className="flex flex-1 flex-col h-full min-h-0 min-w-0">
        {/* Scrollable messages container */}
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2.5 py-2.5 sm:px-6 sm:py-6">
          <div className="mx-auto max-w-3xl space-y-4 sm:space-y-6">
            {/* Reset chat history action bar when there are messages */}
            {messages.length > 0 && (
              <div className="flex items-center justify-end pb-1">
                <button
                  type="button"
                  onClick={handleClearChat}
                  className="inline-flex items-center gap-1.5 rounded-full border-2 border-[#2d2015] bg-[#fffaf2] px-3 py-1 text-xs font-semibold text-[#2b1f17] shadow-[2px_2px_0px_#2d2015] hover:bg-[#fdf2f0] hover:text-[#cf3e32] active:translate-x-[1px] active:translate-y-[1px] active:shadow-none transition-all dark:border-[#453427] dark:bg-[#211a14] dark:text-[#f5ebd9] dark:shadow-[2px_2px_0px_#453427] dark:hover:bg-[#2e1917] dark:hover:text-[#fca5a5]"
                  title="Xóa session (Bắt đầu đoạn chat mới)"
                >
                  <RotateCcw className="h-3 w-3" />
                  <span>Làm mới hội thoại</span>
                </button>
              </div>
            )}

            {/* Cartoon Workshop Welcome Hero when empty */}
            {messages.length === 0 && (
              <div className="my-2 sm:my-8 flex flex-col items-start justify-center">
                <div className="flex h-10 w-10 sm:h-14 sm:w-14 items-center justify-center rounded-xl sm:rounded-2xl bg-[#ede4d5] border-2 border-[#2d2015] shadow-[2px_2px_0px_#2d2015] sm:shadow-[3px_3px_0px_#2d2015] mb-2.5 sm:mb-5 dark:bg-[#211a14] dark:border-[#d49439] dark:shadow-[3px_3px_0px_#d49439]">
                  <Sparkles className="h-5 w-5 sm:h-7 sm:w-7 text-[#c25e2e] dark:text-[#fbbf24]" />
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <h1
                    id="app-name"
                    className="text-2xl font-extrabold tracking-tight text-[#2b1f17] dark:text-[#f5ebd9] sm:text-4xl"
                  >
                    Calendai
                  </h1>
                  <span className="rounded-md border border-[#2d2015] bg-[#ede4d5] px-2 py-0.5 text-[10px] sm:text-[11px] font-bold text-[#c25e2e] dark:border-[#453427] dark:bg-[#2a221b] dark:text-[#fbbf24]">
                    CHRONO-ATELIER
                  </span>
                </div>
                <p className="mt-1 text-sm font-medium text-[#786455] dark:text-[#ba9f88] sm:text-2xl sm:mt-1.5">
                  Tôi có thể giúp bạn lên lịch cuộc họp nào hôm nay?
                </p>

                {/* Quick suggestion cards styled as vintage ticket vouchers */}
                <div className="mt-3.5 sm:mt-8 flex w-full gap-2.5 overflow-x-auto pb-1 sm:grid sm:grid-cols-3 sm:gap-3.5 sm:overflow-visible sm:pb-0">
                  {QUICK_PROMPTS.map((item) => (
                    <button
                      key={item.title}
                      type="button"
                      onClick={() => handlePromptClick(item.prompt)}
                      className={`flex shrink-0 w-[240px] sm:w-auto flex-col justify-between rounded-xl sm:rounded-2xl p-3 sm:p-4 text-left transition-all active:scale-[0.98] ${item.cardStyle}`}
                    >
                      <div>
                        <div className="flex items-center justify-between mb-1 sm:mb-1.5">
                          <span className={`rounded-sm border px-1.5 py-0.2 text-[10px] sm:text-[11px] font-mono font-bold tracking-wider ${item.accentBadge}`}>
                            {item.tag}
                          </span>
                        </div>
                        <span className="text-xs sm:text-sm font-bold text-[#2b1f17] dark:text-[#f5ebd9]">
                          {item.title}
                        </span>
                        <p className="mt-0.5 sm:mt-1 text-[11px] sm:text-xs text-[#786455] dark:text-[#ba9f88] line-clamp-2">
                          {item.desc}
                        </p>
                      </div>
                      <div className={`mt-2.5 sm:mt-4 flex items-center justify-end font-bold ${item.arrowColor}`}>
                        <ArrowUp className="h-3.5 w-3.5 sm:h-4 sm:w-4 rotate-45" />
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Messages list (memoized to eliminate re-rendering completed messages on streaming) */}
            {messages.map((message, index) => {
              const isLast = index === messages.length - 1;

              return (
                <ChatMessageItem
                  key={message.id}
                  message={message}
                  isLast={isLast}
                  isLoading={isLoading}
                  error={error}
                  confirmedEvents={confirmedEvents}
                  confirmationPayloads={confirmationPayloads}
                  onSubmitPayload={handleSubmitPayload}
                  onConfirmSuccess={handleConfirmSuccess}
                  onEditRequest={handleEditRequest}
                  onReload={handleReload}
                />
              );
            })}

            {/* Pending assistant thinking state right after user submits message */}
            {isLoading && messages[messages.length - 1]?.role === 'user' && (
              <div className="flex items-start gap-3 flex-row">
                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-xs font-bold bg-[#ede4d5] border-2 border-[#2d2015] text-[#c25e2e] shadow-[1px_1px_0px_#2d2015] dark:bg-[#211a14] dark:border-[#d49439] dark:text-[#fbbf24] dark:shadow-[1px_1px_0px_#453427]">
                  <Sparkles className="h-4 w-4" />
                </div>
                <div className="w-fit max-w-[85%] sm:max-w-[78%] rounded-2xl rounded-tl-xs bg-[#fffaf2] px-3 py-3 sm:px-5 sm:py-3.5 text-sm text-[#2b1f17] border-2 border-[#2d2015] shadow-[2px_2px_0px_#2d2015] dark:bg-[#211a14] dark:text-[#f5ebd9] dark:border-[#453427] dark:shadow-[2px_2px_0px_#453427]">
                  <div className="flex items-center gap-2.5 py-0.5 text-xs text-[#786455] dark:text-[#ba9f88]">
                    <span className="flex items-center gap-1">
                      <span className="h-1.5 w-1.5 rounded-full bg-[#c25e2e] animate-pulse dark:bg-[#e07a3f]" />
                      <span className="h-1.5 w-1.5 rounded-full bg-[#d49439] animate-pulse [animation-delay:150ms] dark:bg-[#fbbf24]" />
                      <span className="h-1.5 w-1.5 rounded-full bg-[#1f7560] animate-pulse [animation-delay:300ms] dark:bg-[#2dd4bf]" />
                    </span>
                    <span className="font-semibold text-[#2b1f17] dark:text-[#f5ebd9]">
                      Calendai đang suy nghĩ...
                    </span>
                  </div>
                </div>
              </div>
            )}

            {/* Error Banner */}
            {error && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border-2 border-[#cf3e32] bg-[#fdf2f0] p-3.5 text-xs text-[#a63024] shadow-[2px_2px_0px_#cf3e32] dark:border-[#ef4444] dark:bg-[#2b1614] dark:text-[#f87171] dark:shadow-[2px_2px_0px_#ef4444]">
                <div className="flex items-center gap-2">
                  <AlertCircle className="h-4 w-4 shrink-0 text-[#cf3e32] dark:text-[#ef4444]" />
                  <span>
                    {formatChatErrorMessage(error)}
                  </span>
                </div>
                {lastErrorStatus !== 400 && lastErrorStatus !== 413 && (
                  <button
                    type="button"
                    onClick={handleReload}
                    className="font-bold text-[#cf3e32] underline hover:no-underline dark:text-[#f87171]"
                  >
                    Thử lại
                  </button>
                )}
              </div>
            )}

            <div ref={messagesEndRef} />
          </div>
        </div>

        {/* Floating Bottom Input Bar (Typewriter Console styling) */}
        <div className="shrink-0 border-t-2 border-[#2d2015]/60 bg-[#fffaf2]/95 px-2.5 pt-1.5 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:px-4 sm:pt-2.5 sm:pb-[max(0.75rem,env(safe-area-inset-bottom))] transition-colors dark:border-[#453427] dark:bg-[#181310]/95">
          {/* Workbench Control Bar: Tips, Settings & Chronometer Timezone */}
          <div className="mx-auto flex max-w-3xl items-center justify-between gap-1.5 mb-1.5 px-0.5 sm:mb-2 sm:px-1">
            <div className="flex min-w-0 items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={toggleTips}
                className="flex min-h-8 sm:min-h-[34px] touch-manipulation items-center gap-1 sm:gap-1.5 rounded-full border-2 border-[#2d2015] bg-[#fffaf2] px-2 py-0.5 sm:px-2.5 text-xs font-bold text-[#2b1f17] shadow-[2px_2px_0px_#2d2015] transition-all hover:bg-[#ede4d5] active:translate-x-[1px] active:translate-y-[1px] active:shadow-none dark:border-[#453427] dark:bg-[#211a14] dark:text-[#f5ebd9] dark:shadow-[2px_2px_0px_#453427]"
                title="Xem mẹo đặt lịch & tham số"
                aria-label="Xem mẹo đặt lịch"
              >
                <Sparkles className="h-3 w-3 sm:h-3.5 sm:w-3.5 text-[#d49439] dark:text-[#fbbf24]" />
                <span className="hidden xs:inline">Mẹo đặt lịch</span>
              </button>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <ReminderSettings />

              {/* Chronometer Timezone Badge */}
              <div className="hidden xs:flex items-center gap-1 sm:gap-1.5 rounded-full border-2 border-[#2d2015]/30 bg-[#f5eee1] px-2 py-0.5 sm:px-2.5 text-[10px] sm:text-[11px] font-mono font-semibold text-[#786455] dark:border-[#453427] dark:bg-[#16120f] dark:text-[#ba9f88]">
                <Globe className="h-2.5 w-2.5 sm:h-3 sm:w-3 text-[#c25e2e] dark:text-[#e07a3f]" />
                <span>Hà Nội (GMT+7)</span>
              </div>
            </div>
          </div>

          <form
            onSubmit={onFormSubmit}
            className="mx-auto flex min-w-0 max-w-3xl items-end rounded-2xl sm:rounded-3xl border-2 border-[#2d2015] bg-[#fffaf2] px-2.5 sm:px-4 py-1.5 sm:py-2 shadow-[2px_2px_0px_#2d2015] sm:shadow-[3px_3px_0px_#2d2015] focus-within:shadow-[3px_3px_0px_#c25e2e] sm:focus-within:shadow-[4px_4px_0px_#c25e2e] transition-all dark:border-[#453427] dark:bg-[#211a14] dark:shadow-[2px_2px_0px_#453427] sm:dark:shadow-[3px_3px_0px_#453427] dark:focus-within:border-[#e07a3f] dark:focus-within:shadow-[3px_3px_0px_#e07a3f] sm:dark:focus-within:shadow-[4px_4px_0px_#e07a3f]"
          >
            {messages.length > 0 && (
              <button
                type="button"
                onClick={handleClearChat}
                className="flex h-9 w-9 shrink-0 touch-manipulation items-center justify-center rounded-full text-[#786455] hover:bg-[#fdf2f0] hover:text-[#cf3e32] transition-all active:scale-95 mb-0.5 mr-1 sm:mr-2 dark:text-[#ba9f88] dark:hover:bg-[#2b1111] dark:hover:text-[#fca5a5]"
                title="Xóa session (Bắt đầu đoạn chat mới)"
                aria-label="Xóa session"
              >
                <RotateCcw className="h-4 w-4" />
              </button>
            )}

            <textarea
              ref={textareaRef}
              rows={1}
              value={input}
              onChange={handleTextareaChange}
              onKeyDown={handleKeyDown}
              placeholder="Đặt lịch hẹn (VD: Họp dự án sáng mai 9h có Google Meet...)"
              disabled={isLoading}
              className="min-w-0 flex-1 resize-none bg-transparent py-1 sm:py-1.5 text-base sm:text-sm text-[#2b1f17] placeholder:text-[#786455] outline-none focus:outline-none focus:ring-0 focus-visible:outline-none focus-visible:ring-0 disabled:opacity-50 max-h-36 overflow-y-auto leading-relaxed dark:text-[#f5ebd9] dark:placeholder:text-[#ba9f88]"
              style={{ height: 'auto' }}
            />

            {/* Voice-to-Text Microphone Button */}
            {isSpeechSupported && (
              <button
                type="button"
                onClick={toggleVoiceRecognition}
                disabled={isLoading}
                aria-pressed={isListening}
                title={
                  isListening
                    ? 'Đang lắng nghe tiếng Việt... Nhấn để dừng'
                    : 'Nói để đặt lịch (Nhận diện giọng nói tiếng Việt)'
                }
                aria-label={
                  isListening
                    ? 'Dừng nhận diện giọng nói'
                    : 'Nói để đặt lịch'
                }
                className={`flex h-9 w-9 shrink-0 sm:h-9.5 sm:w-9.5 touch-manipulation items-center justify-center rounded-full border-2 transition-all active:translate-x-[1px] active:translate-y-[1px] mb-0.5 ml-1 sm:ml-1.5 ${
                  isListening
                    ? 'border-[#cf3e32] bg-[#cf3e32] text-white shadow-[0_0_12px_rgba(207,62,50,0.6)] animate-pulse'
                    : 'border-[#2d2015] bg-[#ede4d5] text-[#2b1f17] shadow-[2px_2px_0px_#2d2015] hover:bg-[#fffaf2] hover:text-[#c25e2e] dark:border-[#453427] dark:bg-[#2a221b] dark:text-[#f5ebd9] dark:shadow-[2px_2px_0px_#453427] dark:hover:bg-[#211a14] dark:hover:text-[#e07a3f]'
                }`}
              >
                {isListening ? (
                  <MicOff className="h-4 w-4 animate-bounce" />
                ) : (
                  <Mic className="h-4 w-4" />
                )}
              </button>
            )}

            <button
              type="submit"
              disabled={isLoading || !input.trim() || isInputTooLong || isConversationAtMessageLimit}
              aria-label="Gửi tin nhắn"
              className="flex h-9 w-9 shrink-0 sm:h-9.5 sm:w-9.5 touch-manipulation items-center justify-center rounded-full border-2 border-[#2d2015] bg-[#c25e2e] text-white shadow-[2px_2px_0px_#2d2015] transition-all hover:bg-[#a6491e] active:translate-x-[1px] active:translate-y-[1px] active:shadow-none disabled:opacity-40 disabled:shadow-none disabled:cursor-not-allowed mb-0.5 ml-1 sm:ml-2 dark:border-[#453427] dark:bg-[#e07a3f] dark:text-[#14110f] dark:shadow-[2px_2px_0px_#453427] dark:hover:bg-[#f59e0b]"
            >
              {isLoading ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <ArrowUp className="h-4 w-4" />
              )}
            </button>
          </form>

          {inputLimitError && (
            <p role="alert" className="mx-auto mt-1.5 max-w-3xl text-xs font-medium text-[#a63024] dark:text-[#f87171]">
              {inputLimitError}
            </p>
          )}

          {speechError && (
            <p role="alert" className="mx-auto mt-1.5 max-w-3xl text-xs text-[#a63024] dark:text-[#f87171]">
              {speechError}
            </p>
          )}

          <div className="mx-auto mt-1 hidden sm:flex max-w-3xl flex-col items-center justify-between gap-1 text-[11px] text-[#786455] sm:flex-row dark:text-[#ba9f88]">
            <span className="text-center sm:text-left">
              ⚙️ Calendai Chrono-Engine • Google Calendar & Meet
            </span>
            <div className="flex items-center gap-1.5">
              <Link
                href="/privacy"
                className="rounded-md px-1.5 py-0.5 text-[#786455] hover:bg-[#ede4d5] hover:text-[#c25e2e] transition-colors dark:text-[#ba9f88] dark:hover:bg-[#211a14] dark:hover:text-[#e07a3f]"
              >
                Chính sách
              </Link>
              <span>•</span>
              <Link
                href="/terms"
                className="rounded-md px-1.5 py-0.5 text-[#786455] hover:bg-[#ede4d5] hover:text-[#c25e2e] transition-colors dark:text-[#ba9f88] dark:hover:bg-[#211a14] dark:hover:text-[#e07a3f]"
              >
                Điều khoản
              </Link>
            </div>
          </div>
        </div>
      </div>

      {/* Desktop Right Sidenote Sidebar (Slide in when isTipsOpen is true) */}
      {isTipsOpen && (
        <aside className="hidden lg:flex w-84 xl:w-92 flex-col border-l-2 border-[#2d2015] bg-[#fffaf2] h-full overflow-y-auto p-5 shrink-0 animate-in slide-in-from-right duration-200 dark:border-[#453427] dark:bg-[#181310]">
          <Sidenote
            onUsePrompt={handlePromptClick}
            onClearChat={handleClearChat}
            hasMessages={messages.length > 0}
            onClose={toggleTips}
          />
        </aside>
      )}

      {/* Mobile Sidenote Modal / Bottom Sheet Drawer */}
      {isTipsOpen && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50 p-0 sm:p-4 backdrop-blur-xs lg:hidden animate-in fade-in duration-150">
          <div className="flex max-h-[85dvh] w-full max-w-lg flex-col rounded-t-3xl sm:rounded-3xl bg-[#fffaf2] p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] shadow-2xl border-t-2 sm:border-2 border-[#2d2015] overflow-y-auto dark:bg-[#181310] dark:border-[#453427]">
            <div className="w-10 h-1 bg-[#2d2015]/40 dark:bg-[#453427] rounded-full mx-auto mb-3 shrink-0 sm:hidden" />
            <Sidenote
              onUsePrompt={(prompt) => {
                handlePromptClick(prompt);
                toggleTips();
              }}
              onClearChat={() => {
                handleClearChat();
                toggleTips();
              }}
              hasMessages={messages.length > 0}
              onClose={toggleTips}
            />
          </div>
        </div>
      )}
    </div>
  );
}
