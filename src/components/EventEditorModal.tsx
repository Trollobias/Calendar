import { ExternalLink, Trash2, X } from 'lucide-react';
import React, { useState } from 'react';
import {
  createCalendarEvent,
  deleteCalendarEvent,
  saveSettings,
  updateCalendarEvent,
} from '../lib/api.ts';
import {
  DEFAULT_CATEGORY_COLORS,
  EVENT_COLOR_SWATCHES,
  TIER_CONFIG,
  getCategoryForColor,
  getColorForCategory,
  normalizeCategoryKey,
  type AppSettings,
  type CalendarCollection,
  type CalendarEvent,
  type EventTier,
} from '../shared/types.ts';

interface EventEditorModalProps {
  event: CalendarEvent | null; // null = create mode
  calendars?: CalendarCollection[];
  categoryColors?: Record<string, string>;
  defaultCalendarId?: string;
  defaultDateIso?: string;
  onClose: () => void;
  onSaved: () => void;
  onCategoryColorsSaved?: (nextSettings: AppSettings) => void;
}

function toLocalDatetimeInput(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export const EventEditorModal: React.FC<EventEditorModalProps> = ({
  event,
  calendars = [],
  categoryColors = DEFAULT_CATEGORY_COLORS,
  defaultCalendarId,
  defaultDateIso,
  onClose,
  onSaved,
  onCategoryColorsSaved,
}) => {
  const initialCalendarId =
    event?.calendar_id ?? defaultCalendarId ?? calendars[0]?.id ?? 'default-personal';
  const initialCalendarColor =
    calendars.find((c) => c.id === initialCalendarId)?.color_hex;
  const initialCategory = event?.category ?? (
    initialCalendarId !== 'default-personal' && initialCalendarColor
      ? getCategoryForColor(initialCalendarColor, categoryColors) ?? 'general'
      : 'general'
  );
  const initialStart = event
    ? toLocalDatetimeInput(event.start_at)
    : toLocalDatetimeInput(defaultDateIso ?? new Date().toISOString());
  const initialEnd = event?.end_at ? toLocalDatetimeInput(event.end_at) : '';

  const [calendarId, setCalendarId] = useState(initialCalendarId);
  const [title, setTitle] = useState(event?.title ?? '');
  const [description, setDescription] = useState(event?.description ?? '');
  const [startLocal, setStartLocal] = useState(initialStart);
  const [endLocal, setEndLocal] = useState(initialEnd);
  const [allDay, setAllDay] = useState(event?.all_day ?? false);
  const [venue, setVenue] = useState(event?.venue ?? '');
  const [category, setCategory] = useState(initialCategory);
  const [tier, setTier] = useState<EventTier>(event?.tier ?? 'important');
  const [colorHex, setColorHex] = useState(
    event?.color_hex ?? getColorForCategory(initialCategory, categoryColors)
  );
  const [linkColorToCategory, setLinkColorToCategory] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const normalizedCategory = normalizeCategoryKey(category);
  const expectedCategoryColor = getColorForCategory(normalizedCategory, categoryColors);
  const hasUnlinkedCustomColor =
    colorHex.toUpperCase() !== expectedCategoryColor.toUpperCase() ||
    !(normalizedCategory in categoryColors);

  const handleSelectCategory = (nextCat: string) => {
    const clean = normalizeCategoryKey(nextCat);
    setCategory(clean);
    setColorHex(getColorForCategory(clean, categoryColors));
    setLinkColorToCategory(false);
  };

  const handleCategoryInputChange = (rawCat: string) => {
    setCategory(rawCat);
    const clean = normalizeCategoryKey(rawCat);
    if (clean in categoryColors) {
      setColorHex(categoryColors[clean]);
      setLinkColorToCategory(false);
    } else {
      const mapped = getColorForCategory(clean, categoryColors);
      setColorHex(mapped);
    }
  };

  const handleSelectColor = (hex: string, autoMatchCategory = true) => {
    setColorHex(hex);
    if (autoMatchCategory) {
      const matched = getCategoryForColor(hex, categoryColors);
      if (matched) {
        setCategory(matched);
        setLinkColorToCategory(false);
        return;
      }
    }
    setLinkColorToCategory(true);
  };

  const handleCalendarChange = (nextCalId: string) => {
    setCalendarId(nextCalId);
  };

  const handleTierChange = (nextTier: EventTier) => {
    setTier(nextTier);
  };

  const handleRescheduleOffset = (days: number) => {
    const base = startLocal ? new Date(startLocal) : new Date();
    if (Number.isNaN(base.getTime())) return;
    base.setDate(base.getDate() + days);
    setStartLocal(toLocalDatetimeInput(base.toISOString()));
    if (endLocal) {
      const endBase = new Date(endLocal);
      if (!Number.isNaN(endBase.getTime())) {
        endBase.setDate(endBase.getDate() + days);
        setEndLocal(toLocalDatetimeInput(endBase.toISOString()));
      }
    }
  };

  const handleApplySpan = (hours: number, markAllDay = false) => {
    const base = startLocal ? new Date(startLocal) : new Date();
    if (Number.isNaN(base.getTime())) return;
    base.setHours(base.getHours() + hours);
    setEndLocal(toLocalDatetimeInput(base.toISOString()));
    if (markAllDay) {
      setAllDay(true);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !startLocal) {
      setError('Title and date/time are required.');
      return;
    }
    const isoStart = new Date(startLocal).toISOString();
    const isoEnd = endLocal ? new Date(endLocal).toISOString() : null;
    if (isoEnd && Date.parse(isoEnd) < Date.parse(isoStart)) {
      setError('End date/time cannot be earlier than start date/time.');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const finalCategory = normalizeCategoryKey(category);
      if (linkColorToCategory) {
        const nextMap = {
          ...categoryColors,
          [finalCategory]: colorHex.toUpperCase(),
        };
        const updatedSettings = await saveSettings({
          category_colors: nextMap,
          sync_category_events: true,
        });
        onCategoryColorsSaved?.(updatedSettings);
      }

      if (event) {
        await updateCalendarEvent(event.id, {
          calendar_id: calendarId,
          title: title.trim(),
          description,
          start_at: isoStart,
          end_at: isoEnd,
          all_day: allDay,
          venue,
          category: finalCategory,
          tier,
          color_hex: colorHex,
        });
      } else {
        await createCalendarEvent({
          calendar_id: calendarId,
          title: title.trim(),
          description,
          start_at: isoStart,
          end_at: isoEnd,
          all_day: allDay,
          venue,
          category: finalCategory,
          tier,
          color_hex: colorHex,
        });
      }
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save event.');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!event) return;
    setSaving(true);
    setError(null);
    try {
      await deleteCalendarEvent(event.id);
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to delete event.');
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/50 backdrop-blur-xs sm:items-center sm:p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="event-modal-title"
        className="max-h-[90vh] w-full overflow-y-auto rounded-t-3xl border border-slate-200 bg-white p-5 shadow-xl sm:max-w-lg sm:rounded-2xl sm:p-6"
      >
        <div className="flex items-center justify-between border-b border-slate-100 pb-3">
          <h2 id="event-modal-title" className="text-lg font-semibold text-slate-900">
            {event ? 'Edit Event' : 'New Calendar Event'}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="flex min-h-[40px] min-w-[40px] items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="mt-4 space-y-4">
          <div>
            <label htmlFor="ev-title" className="block text-xs font-medium text-slate-700">
              Title
            </label>
            <input
              id="ev-title"
              type="text"
              required
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g. Studio review or concert"
              className="mt-1 min-h-[44px] w-full rounded-xl border border-slate-200 px-3 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
            />
          </div>

          {calendars.length > 0 && (
            <div>
              <label htmlFor="ev-calendar" className="block text-xs font-medium text-slate-700">
                Calendar
              </label>
              <select
                id="ev-calendar"
                value={calendarId}
                onChange={(e) => handleCalendarChange(e.target.value)}
                className="mt-1 min-h-[42px] w-full rounded-xl border border-slate-200 bg-white px-3 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
              >
                {calendars.map((cal) => (
                  <option key={cal.id} value={cal.id}>
                    {cal.name} ({cal.kind === 'radicale' ? 'Radicale' : 'Local'})
                  </option>
                ))}
              </select>
            </div>
          )}

          <div>
            <span className="block text-xs font-medium text-slate-700">Visibility Tier</span>
            <div className="mt-1.5 grid grid-cols-3 gap-2">
              {(['deadline', 'important', 'possibility'] as EventTier[]).map((t) => {
                const active = tier === t;
                return (
                  <button
                    key={t}
                    type="button"
                    onClick={() => handleTierChange(t)}
                    className={`min-h-[44px] rounded-xl border px-2.5 py-2 text-left transition-colors cursor-pointer ${
                      active
                        ? 'border-slate-900 bg-slate-900 text-white'
                        : 'border-slate-200 bg-white text-slate-800 hover:bg-slate-50'
                    }`}
                  >
                    <div className="text-xs font-semibold">{TIER_CONFIG[t].label}</div>
                    <div className={`text-[11px] ${active ? 'text-slate-300' : 'text-slate-500'}`}>
                      {TIER_CONFIG[t].lookaheadRule}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="ev-start" className="block text-xs font-medium text-slate-700">
                Start Date &amp; Time
              </label>
              <input
                id="ev-start"
                type="datetime-local"
                required
                value={startLocal}
                onChange={(e) => setStartLocal(e.target.value)}
                className="mt-1 min-h-[44px] w-full rounded-xl border border-slate-200 px-3 font-mono text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
              />
            </div>

            <div>
              <label htmlFor="ev-end" className="block text-xs font-medium text-slate-700">
                End Date &amp; Time (Multi-Day Span)
              </label>
              <input
                id="ev-end"
                type="datetime-local"
                value={endLocal}
                onChange={(e) => setEndLocal(e.target.value)}
                className="mt-1 min-h-[44px] w-full rounded-xl border border-slate-200 px-3 font-mono text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs text-slate-500">Duration:</span>
            {[
              { label: '+1h', hours: 1, allDayFlag: false },
              { label: '+2h', hours: 2, allDayFlag: false },
              { label: '+1 Day Span', hours: 24, allDayFlag: true },
              { label: '+2 Days Span', hours: 48, allDayFlag: true },
            ].map((opt) => (
              <button
                key={opt.label}
                type="button"
                onClick={() => handleApplySpan(opt.hours, opt.allDayFlag)}
                className="min-h-[30px] rounded-lg border border-slate-200 bg-slate-50 px-2 text-[11px] font-medium text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                {opt.label}
              </button>
            ))}
            {endLocal && (
              <button
                type="button"
                onClick={() => setEndLocal('')}
                className="min-h-[30px] rounded-lg border border-slate-200 bg-white px-2 text-[11px] font-medium text-slate-500 hover:bg-slate-50 cursor-pointer"
              >
                Clear end
              </button>
            )}
            <label className="ml-auto inline-flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={allDay}
                onChange={(e) => setAllDay(e.target.checked)}
                className="h-4 w-4 rounded border-slate-300 text-blue-700"
              />
              All day
            </label>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="ev-venue" className="block text-xs font-medium text-slate-700">
                Venue / Location
              </label>
              <input
                id="ev-venue"
                type="text"
                value={venue}
                onChange={(e) => setVenue(e.target.value)}
                placeholder="Optional venue"
                className="mt-1 min-h-[44px] w-full rounded-xl border border-slate-200 px-3 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
              />
            </div>

            <div className="flex flex-col justify-end">
              <span className="mb-1 text-xs text-slate-500">Quick reschedule:</span>
              <div className="flex flex-wrap items-center gap-1.5">
                {[
                  { label: '+1 Day', days: 1 },
                  { label: '+3 Days', days: 3 },
                  { label: '+1 Week', days: 7 },
                ].map((opt) => (
                  <button
                    key={opt.label}
                    type="button"
                    onClick={() => handleRescheduleOffset(opt.days)}
                    className="min-h-[38px] rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-100 cursor-pointer"
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Linked Category & TimeTree Color Picker */}
          <div className="space-y-2.5 rounded-xl border border-slate-200 bg-slate-50/70 p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-slate-800">
                Category &amp; Color (Linked)
              </span>
              <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-slate-600 capitalize">
                <span
                  className="h-2.5 w-2.5 rounded-full"
                  style={{ backgroundColor: colorHex }}
                />
                {normalizedCategory}
              </span>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {Object.entries(categoryColors).map(([catKey, hex]) => {
                const selected = normalizedCategory === catKey;
                return (
                  <button
                    key={catKey}
                    type="button"
                    onClick={() => handleSelectCategory(catKey)}
                    className={`inline-flex min-h-[30px] items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium capitalize transition-colors cursor-pointer ${
                      selected
                        ? 'border-slate-900 bg-slate-900 text-white'
                        : 'border-slate-200 bg-white text-slate-800 hover:bg-slate-100'
                    }`}
                  >
                    <span
                      className="h-2.5 w-2.5 rounded-full shrink-0"
                      style={{ backgroundColor: hex }}
                    />
                    {catKey}
                  </button>
                );
              })}
            </div>

            <div className="grid grid-cols-1 gap-3 pt-1 sm:grid-cols-2">
              <div>
                <label htmlFor="ev-category" className="block text-[11px] font-medium text-slate-600">
                  Category Label
                </label>
                <input
                  id="ev-category"
                  type="text"
                  value={category}
                  onChange={(e) => handleCategoryInputChange(e.target.value)}
                  placeholder="e.g. work, music, travel"
                  className="mt-1 min-h-[38px] w-full rounded-xl border border-slate-200 bg-white px-3 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                />
              </div>

              <div>
                <span className="block text-[11px] font-medium text-slate-600">
                  Swatch (syncs linked category)
                </span>
                <div className="mt-1 flex flex-wrap items-center gap-1.5">
                  {EVENT_COLOR_SWATCHES.map((hex) => (
                    <button
                      key={hex}
                      type="button"
                      aria-label={`Select color ${hex}`}
                      onClick={() => handleSelectColor(hex, true)}
                      className={`h-7 w-7 rounded-lg border-2 transition-transform cursor-pointer ${
                        colorHex.toUpperCase() === hex.toUpperCase()
                          ? 'scale-110 border-slate-900'
                          : 'border-transparent'
                      }`}
                      style={{ backgroundColor: hex }}
                    />
                  ))}
                  <input
                    type="color"
                    aria-label="Custom event color"
                    value={colorHex}
                    onChange={(e) => handleSelectColor(e.target.value, false)}
                    className="h-7 w-9 cursor-pointer rounded border border-slate-200 bg-white p-0.5"
                  />
                </div>
              </div>
            </div>

            {hasUnlinkedCustomColor && (
              <label className="flex items-center gap-2 pt-0.5 text-xs font-medium text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={linkColorToCategory}
                  onChange={(e) => setLinkColorToCategory(e.target.checked)}
                  className="h-4 w-4 rounded border-slate-300 text-emerald-600"
                />
                Link this color ({colorHex.toUpperCase()}) to “{normalizedCategory}” for all matching events
              </label>
            )}

            {event && (event.price_eur !== null || event.url) && (
              <div className="flex flex-wrap items-center gap-4 border-t border-slate-200/70 pt-2 text-xs text-slate-600">
                {event.price_eur !== null && (
                  <div className="tabular-nums">
                    Price: <span className="font-medium text-slate-800">{event.price_eur === 0 ? 'Free' : `${event.price_eur} €`}</span>
                  </div>
                )}
                {event.url && (
                  <a
                    href={event.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 font-medium text-blue-700 hover:underline"
                  >
                    Original listing <ExternalLink className="h-3 w-3" />
                  </a>
                )}
              </div>
            )}
          </div>

          <div>
            <label htmlFor="ev-desc" className="block text-xs font-medium text-slate-700">
              Description &amp; Notes
            </label>
            <textarea
              id="ev-desc"
              rows={4}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Event description or personal notes"
              className="mt-1 w-full rounded-xl border border-slate-200 px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
            />
          </div>

          {error && <p className="text-xs font-medium text-rose-700">{error}</p>}

          <div className="flex items-center justify-between gap-3 border-t border-slate-100 pt-4">
            {event ? (
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleDelete()}
                className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-rose-200 px-3.5 py-2 text-xs font-medium text-rose-700 hover:bg-rose-50 cursor-pointer"
              >
                <Trash2 className="h-4 w-4" />
                Delete
              </button>
            ) : (
              <span />
            )}

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="min-h-[44px] rounded-xl border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="min-h-[44px] rounded-xl bg-blue-700 px-5 py-2 text-sm font-medium text-white hover:bg-blue-800 disabled:opacity-50 cursor-pointer"
              >
                {saving ? 'Saving...' : event ? 'Save Changes' : 'Create Event'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
