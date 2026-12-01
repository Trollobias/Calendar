import { AlertCircle, CalendarCheck, Clock, Send, Sun } from 'lucide-react';
import React, { useState } from 'react';
import { sendMorningBriefingNow } from '../lib/api.ts';
import { TIER_CONFIG, type CalendarEvent, type MorningBriefing } from '../shared/types.ts';
import { formatLocalDateShort, formatLocalTime } from '../shared/visibility.ts';

interface BriefingTabProps {
  briefing: MorningBriefing | null;
  digestText: string;
  loading: boolean;
  onSelectEvent: (event: CalendarEvent) => void;
  onRefresh: () => void;
}

export const BriefingTab: React.FC<BriefingTabProps> = ({
  briefing,
  digestText,
  loading,
  onSelectEvent,
  onRefresh,
}) => {
  const [sending, setSending] = useState(false);
  const [deliveryStatus, setDeliveryStatus] = useState<string | null>(null);
  const [showRawDigest, setShowRawDigest] = useState(false);

  const handleSendNow = async () => {
    setSending(true);
    setDeliveryStatus(null);
    try {
      const res = await sendMorningBriefingNow();
      setDeliveryStatus(res.delivery.message);
      onRefresh();
    } catch (err) {
      setDeliveryStatus(err instanceof Error ? err.message : 'Failed to deliver briefing');
    } finally {
      setSending(false);
    }
  };

  if (loading || !briefing) {
    return (
      <div className="space-y-4">
        <div className="h-24 rounded-2xl border border-slate-200 bg-white animate-pulse" />
        <div className="h-64 rounded-2xl border border-slate-200 bg-white animate-pulse" />
      </div>
    );
  }

  return (
    <div className="space-y-8">
      {/* Header Digest Banner */}
      <section className="flex flex-col justify-between gap-4 rounded-2xl border border-slate-200 bg-white p-5 sm:flex-row sm:items-center sm:p-6">
        <div>
          <div className="flex items-center gap-2 text-xs font-medium text-slate-500">
            <Sun className="h-4 w-4 text-amber-600" />
            <span className="tabular-nums">
              {briefing.date_key} · {briefing.scheduled_time} {briefing.timezone}
            </span>
          </div>
          <h1 className="mt-1.5 text-2xl font-semibold tracking-tight text-slate-900">
            Morning Briefing
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Today&apos;s possibilities and schedule, important items within 7 days, and all deadlines.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={() => setShowRawDigest((v) => !v)}
            className="min-h-[44px] rounded-xl border border-slate-300 bg-white px-4 py-2 text-xs font-medium text-slate-800 hover:bg-slate-50 cursor-pointer whitespace-nowrap"
          >
            {showRawDigest ? 'Hide Bot Preview' : 'Bot Text Preview'}
          </button>
          <button
            type="button"
            disabled={sending}
            onClick={() => void handleSendNow()}
            className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-blue-700 px-4 py-2 text-sm font-medium text-white hover:bg-blue-800 disabled:opacity-50 cursor-pointer whitespace-nowrap"
          >
            <Send className="h-4 w-4" />
            {sending ? 'Delivering...' : 'Deliver Briefing'}
          </button>
        </div>
      </section>

      {deliveryStatus && (
        <div
          role="status"
          className="rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm text-slate-700"
        >
          {deliveryStatus}
        </div>
      )}

      {showRawDigest && (
        <pre className="overflow-x-auto rounded-2xl border border-slate-200 bg-slate-900 p-5 font-mono text-xs leading-relaxed text-slate-100 whitespace-pre-wrap">
          {digestText}
        </pre>
      )}

      {/* Main Briefing Grid */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Today's Schedule & Possibilities */}
        <section className="lg:col-span-6 rounded-2xl border border-slate-200 bg-white p-5 sm:p-6">
          <div className="flex items-center justify-between border-b border-slate-100 pb-3">
            <div className="flex items-center gap-2">
              <Clock className="h-4 w-4 text-teal-700" />
              <h2 className="text-base font-semibold text-slate-900">Today&apos;s Schedule &amp; Possibilities</h2>
            </div>
            <span className="font-mono text-xs text-slate-500 tabular-nums">
              {briefing.today_items.length}
            </span>
          </div>

          {briefing.today_items.length === 0 ? (
            <p className="py-8 text-sm text-slate-500">
              Your schedule and possibilities for today are clear.
            </p>
          ) : (
            <ul className="divide-y divide-slate-100">
              {briefing.today_items.map((item) => (
                <li key={item.id}>
                  <button
                    type="button"
                    onClick={() => onSelectEvent(item)}
                    className="flex w-full items-start gap-3 py-3.5 text-left hover:bg-slate-50/70 rounded-lg px-2 -mx-2 transition-colors cursor-pointer"
                  >
                    <span
                      className="mt-1.5 h-3 w-3 shrink-0 rounded-sm"
                      style={{ backgroundColor: item.color_hex }}
                      aria-hidden="true"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="font-medium text-slate-900 truncate">{item.title}</span>
                        <span className="font-mono text-xs text-slate-500 tabular-nums shrink-0">
                          {item.all_day ? 'All day' : formatLocalTime(item.start_at, briefing.timezone)}
                        </span>
                      </div>
                      <div className="mt-0.5 text-xs text-slate-500">
                        <span className="capitalize font-medium text-slate-700">{item.category}</span>
                        <span className="mx-1.5" aria-hidden="true">·</span>
                        <span>{TIER_CONFIG[item.tier].label}</span>
                        {item.venue && (
                          <>
                            <span className="mx-1.5" aria-hidden="true">·</span>
                            <span>{item.venue}</span>
                          </>
                        )}
                      </div>
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* Right Column: Important (7-day) & Deadlines (Always Visible) */}
        <div className="lg:col-span-6 space-y-6">
          <section className="rounded-2xl border border-slate-200 bg-white p-5 sm:p-6">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div className="flex items-center gap-2">
                <CalendarCheck className="h-4 w-4 text-amber-600" />
                <h2 className="text-base font-semibold text-slate-900">Important — Next 7 Days</h2>
              </div>
              <span className="font-mono text-xs text-slate-500 tabular-nums">
                {briefing.important_upcoming.length}
              </span>
            </div>

            {briefing.important_upcoming.length === 0 ? (
              <p className="py-6 text-sm text-slate-500">
                No upcoming important commitments in the next 7 days.
              </p>
            ) : (
              <ul className="divide-y divide-slate-100">
                {briefing.important_upcoming.map((item) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      onClick={() => onSelectEvent(item)}
                      className="flex w-full items-start gap-3 py-3 text-left hover:bg-slate-50/70 rounded-lg px-2 -mx-2 transition-colors cursor-pointer"
                    >
                      <span
                        className="mt-1.5 h-3 w-3 shrink-0 rounded-sm"
                        style={{ backgroundColor: item.color_hex }}
                        aria-hidden="true"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-baseline justify-between gap-2">
                          <span className="font-medium text-slate-900 truncate">{item.title}</span>
                          <span className="font-mono text-xs text-amber-700 tabular-nums shrink-0">
                            +{item.days_until}d
                          </span>
                        </div>
                        <div className="mt-0.5 text-xs text-slate-500 tabular-nums">
                          <span className="capitalize font-medium text-slate-700">{item.category}</span>
                          <span className="mx-1.5" aria-hidden="true">·</span>
                          <span>{formatLocalDateShort(item.start_at, briefing.timezone)}</span>
                          <span className="mx-1.5" aria-hidden="true">·</span>
                          <span>{formatLocalTime(item.start_at, briefing.timezone)}</span>
                          {item.venue && (
                            <>
                              <span className="mx-1.5" aria-hidden="true">·</span>
                              <span>{item.venue}</span>
                            </>
                          )}
                        </div>
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="rounded-2xl border border-slate-200 bg-white p-5 sm:p-6">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div className="flex items-center gap-2">
                <AlertCircle className="h-4 w-4 text-rose-600" />
                <h2 className="text-base font-semibold text-slate-900">Deadlines — Always Visible</h2>
              </div>
              <span className="font-mono text-xs text-slate-500 tabular-nums">
                {briefing.deadlines.length}
              </span>
            </div>

            {briefing.deadlines.length === 0 ? (
              <p className="py-6 text-sm text-slate-500">No upcoming deadlines scheduled.</p>
            ) : (
              <ul className="divide-y divide-slate-100">
                {briefing.deadlines.map((item) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      onClick={() => onSelectEvent(item)}
                      className="flex w-full items-start gap-3 py-3 text-left hover:bg-slate-50/70 rounded-lg px-2 -mx-2 transition-colors cursor-pointer"
                    >
                      <span
                        className="mt-1.5 h-3 w-3 shrink-0 rounded-sm"
                        style={{ backgroundColor: item.color_hex }}
                        aria-hidden="true"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-baseline justify-between gap-2">
                          <span className="font-medium text-slate-900 truncate">{item.title}</span>
                          <span className="font-mono text-xs font-medium text-rose-700 tabular-nums shrink-0">
                            {item.days_until === 0 ? 'Due today' : `in ${item.days_until}d`}
                          </span>
                        </div>
                        <div className="mt-0.5 text-xs text-slate-500 tabular-nums">
                          <span className="capitalize font-medium text-slate-700">{item.category}</span>
                          <span className="mx-1.5" aria-hidden="true">·</span>
                          <span>{formatLocalDateShort(item.start_at, briefing.timezone)}</span>
                          <span className="mx-1.5" aria-hidden="true">·</span>
                          <span>{formatLocalTime(item.start_at, briefing.timezone)}</span>
                        </div>
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      </div>

      {briefing.hidden_future_count > 0 && (
        <p className="text-xs text-slate-500 tabular-nums">
          {briefing.hidden_future_count} future {briefing.hidden_future_count === 1 ? 'event is' : 'events are'} outside their tier lookahead window and kept out of today&apos;s briefing.
        </p>
      )}
    </div>
  );
};
