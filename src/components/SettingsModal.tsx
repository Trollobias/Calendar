import {
  Calendar,
  Check,
  Download,
  Eye,
  EyeOff,
  Globe,
  KeyRound,
  Lock,
  MapPin,
  Pencil,
  Plus,
  RefreshCw,
  ShieldCheck,
  Tag,
  Trash2,
  Upload,
  Wifi,
  X,
} from 'lucide-react';
import React, { useState } from 'react';
import {
  createCalendarEntry,
  createWebsiteEntry,
  deleteCalendarEntry,
  deleteWebsiteEntry,
  getCalendarExportUrl,
  importIcsToCalendar,
  runScrape,
  saveSettings,
  syncRadicaleCalendarEntry,
  triggerSync,
  updateCalendarEntry,
  updateWebsiteEntry,
} from '../lib/api.ts';
import {
  COMMON_SCRAPE_TOWNS,
  DEFAULT_CATEGORY_COLORS,
  TIMETREE_COLOR_SWATCHES,
  normalizeCategoryKey,
  type AppSettings,
  type CalendarCollection,
  type CalendarKind,
  type EventSourceWebsite,
  type ScoredCandidate,
  type SyncStatus,
} from '../shared/types.ts';

export type SettingsTabId = 'calendars' | 'websites' | 'categories' | 'sync_bot';

interface SettingsModalProps {
  settings: AppSettings;
  syncStatus: SyncStatus | null;
  websites: EventSourceWebsite[];
  calendars: CalendarCollection[];
  initialTab?: SettingsTabId;
  onClose: () => void;
  onSaved: (nextSettings: AppSettings) => void;
  onSynced: (nextStatus: SyncStatus) => void;
  onWebsitesChanged: (nextWebsites: EventSourceWebsite[], nextDeck?: ScoredCandidate[]) => void;
  onCalendarsChanged: (nextCalendars: CalendarCollection[], refreshEvents?: boolean) => void;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  settings,
  syncStatus,
  websites,
  calendars,
  initialTab = 'calendars',
  onClose,
  onSaved,
  onSynced,
  onWebsitesChanged,
  onCalendarsChanged,
}) => {
  const [activeTab, setActiveTab] = useState<SettingsTabId>(initialTab);
  const [form, setForm] = useState<AppSettings>(settings);
  const [currentSsid, setCurrentSsid] = useState(settings.home_wifi_ssid);
  const [saving, setSaving] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  // Website Manager form state
  const [siteName, setSiteName] = useState('');
  const [siteAdapter, setSiteAdapter] = useState<EventSourceWebsite['adapter']>('generic');
  const [siteUrl, setSiteUrl] = useState('');
  const [siteTown, setSiteTown] = useState('');
  const [websiteBusyId, setWebsiteBusyId] = useState<string | null>(null);

  // Calendar Management - Add form state
  const [calName, setCalName] = useState('');
  const [calKind, setCalKind] = useState<CalendarKind>('radicale');
  const [calColor, setCalColor] = useState<string>(TIMETREE_COLOR_SWATCHES[3]);
  const [calUrl, setCalUrl] = useState('');
  const [calRequiresAuth, setCalRequiresAuth] = useState(true);
  const [calUser, setCalUser] = useState('');
  const [calPassword, setCalPassword] = useState('');
  const [calShowPassword, setCalShowPassword] = useState(false);
  const [calBusyId, setCalBusyId] = useState<string | null>(null);

  // Calendar Management - Edit existing calendar state
  const [editingCalId, setEditingCalId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editKind, setEditKind] = useState<CalendarKind>('radicale');
  const [editColor, setEditColor] = useState<string>(TIMETREE_COLOR_SWATCHES[0]);
  const [editUrl, setEditUrl] = useState('');
  const [editRequiresAuth, setEditRequiresAuth] = useState(false);
  const [editUser, setEditUser] = useState('');
  const [editPassword, setEditPassword] = useState('');
  const [editShowPassword, setEditShowPassword] = useState(false);

  // Category & Color link form state
  const [newCatName, setNewCatName] = useState('');
  const [newCatColor, setNewCatColor] = useState<string>(TIMETREE_COLOR_SWATCHES[0]);

  const handleSaveGeneral = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    setSaving(true);
    setMessage(null);
    try {
      const updated = await saveSettings({
        ...form,
        sync_category_events: true,
      });
      setForm(updated);
      onSaved(updated);
      setMessage('Settings saved successfully.');
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Unable to save settings.');
    } finally {
      setSaving(false);
    }
  };

  const handleAddCategoryColorLink = () => {
    const clean = normalizeCategoryKey(newCatName);
    if (!newCatName.trim()) return;
    setForm((prev) => ({
      ...prev,
      category_colors: {
        ...prev.category_colors,
        [clean]: newCatColor.toUpperCase(),
      },
    }));
    setNewCatName('');
  };

  const handleTriggerSync = async (force = false) => {
    setSyncing(true);
    setMessage(null);
    try {
      await saveSettings(form);
      const status = await triggerSync({
        current_ssid: currentSsid.trim() || undefined,
        force,
      });
      onSynced(status);
      if (status.last_status === 'synced') {
        setMessage(
          `2-way sync complete: pulled ${status.last_pulled_count}, pushed ${status.last_pushed_count}.`
        );
      } else {
        setMessage(status.last_error || `Sync status: ${status.last_status}`);
      }
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Sync check failed.');
    } finally {
      setSyncing(false);
    }
  };

  const handleAddWebsite = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!siteName.trim()) return;
    setWebsiteBusyId('add');
    setMessage(null);
    try {
      const created = await createWebsiteEntry({
        name: siteName.trim(),
        adapter: siteAdapter,
        url: siteUrl.trim(),
        town: siteTown.trim(),
        enabled: true,
      });
      onWebsitesChanged([...websites, created]);
      setSiteName('');
      setSiteUrl('');
      setSiteTown('');
      setMessage(`Added "${created.name}" to Website Manager.`);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Unable to add website.');
    } finally {
      setWebsiteBusyId(null);
    }
  };

  const handleToggleWebsite = async (site: EventSourceWebsite) => {
    setWebsiteBusyId(site.id);
    setMessage(null);
    try {
      const updated = await updateWebsiteEntry(site.id, { enabled: !site.enabled });
      onWebsitesChanged(websites.map((w) => (w.id === site.id ? updated : w)));
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Unable to update website.');
    } finally {
      setWebsiteBusyId(null);
    }
  };

  const handleScrapeSingleWebsite = async (site: EventSourceWebsite) => {
    setWebsiteBusyId(site.id);
    setMessage(null);
    try {
      const res = await runScrape({
        city: site.town.trim() || form.scrape_city,
        website_id: site.id,
      });
      onWebsitesChanged(res.websites ?? websites, res.deck);
      setMessage(
        `${site.name}: ${res.summary.fetched} fetched, ${res.summary.inserted} new events added.`
      );
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Scrape failed.');
    } finally {
      setWebsiteBusyId(null);
    }
  };

  const handleDeleteWebsite = async (site: EventSourceWebsite) => {
    setWebsiteBusyId(site.id);
    setMessage(null);
    try {
      await deleteWebsiteEntry(site.id);
      onWebsitesChanged(websites.filter((w) => w.id !== site.id));
      setMessage(`Removed "${site.name}".`);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Unable to delete website.');
    } finally {
      setWebsiteBusyId(null);
    }
  };

  // --- Calendar Management Handlers ---

  const handleAddCalendar = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!calName.trim()) return;
    setCalBusyId('add');
    setMessage(null);
    try {
      const created = await createCalendarEntry({
        name: calName.trim(),
        kind: calKind,
        color_hex: calColor,
        visible: true,
        radicale_url: calKind === 'radicale' ? calUrl.trim() : '',
        radicale_username: calKind === 'radicale' && (calRequiresAuth || calUser.trim()) ? calUser.trim() : '',
        radicale_password: calKind === 'radicale' && (calRequiresAuth || calPassword) ? calPassword : '',
      });
      onCalendarsChanged([...calendars, created], false);
      setCalName('');
      setCalUrl('');
      setCalUser('');
      setCalPassword('');
      setCalRequiresAuth(true);
      setMessage(`Added calendar "${created.name}".`);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Unable to add calendar.');
    } finally {
      setCalBusyId(null);
    }
  };

  const handleStartEditCalendar = (cal: CalendarCollection) => {
    setEditingCalId(cal.id);
    setEditName(cal.name);
    setEditKind(cal.kind);
    setEditColor(cal.color_hex);
    setEditUrl(cal.radicale_url);
    setEditRequiresAuth(Boolean(cal.radicale_username || cal.has_password));
    setEditUser(cal.radicale_username || '');
    setEditPassword('');
    setEditShowPassword(false);
  };

  const handleCancelEditCalendar = () => {
    setEditingCalId(null);
  };

  const handleSaveCalendarEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingCalId || !editName.trim()) return;
    setCalBusyId(editingCalId);
    setMessage(null);
    try {
      const patch: Parameters<typeof updateCalendarEntry>[1] = {
        name: editName.trim(),
        kind: editKind,
        color_hex: editColor,
        radicale_url: editKind === 'radicale' ? editUrl.trim() : '',
        radicale_username: editKind === 'radicale' && editRequiresAuth ? editUser.trim() : '',
      };
      if (editKind === 'radicale' && editRequiresAuth && editPassword.length > 0) {
        patch.radicale_password = editPassword;
      } else if (!editRequiresAuth || editKind === 'local') {
        patch.radicale_username = '';
        patch.radicale_password = '';
      }
      const updated = await updateCalendarEntry(editingCalId, patch);
      onCalendarsChanged(
        calendars.map((c) => (c.id === editingCalId ? updated : c)),
        true
      );
      setEditingCalId(null);
      setMessage(`Updated calendar "${updated.name}".`);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Unable to update calendar.');
    } finally {
      setCalBusyId(null);
    }
  };

  const handleToggleCalendar = async (cal: CalendarCollection) => {
    setCalBusyId(cal.id);
    setMessage(null);
    try {
      const updated = await updateCalendarEntry(cal.id, { visible: !cal.visible });
      onCalendarsChanged(calendars.map((c) => (c.id === cal.id ? updated : c)), false);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Unable to update calendar.');
    } finally {
      setCalBusyId(null);
    }
  };

  const handleSyncRadicale = async (
    cal: CalendarCollection,
    mode: 'import' | 'export' | 'both'
  ) => {
    setCalBusyId(cal.id);
    setMessage(null);
    try {
      const res = await syncRadicaleCalendarEntry(cal.id, mode);
      onCalendarsChanged(res.calendars, true);
      setMessage(`${cal.name} (${mode}): ${res.result.status}`);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Radicale sync failed.');
    } finally {
      setCalBusyId(null);
    }
  };

  const handleImportIcsFile = async (cal: CalendarCollection, file: File | null) => {
    if (!file) return;
    setCalBusyId(cal.id);
    setMessage(null);
    try {
      const text = await file.text();
      const res = await importIcsToCalendar(cal.id, text);
      onCalendarsChanged(calendars, true);
      setMessage(
        `${cal.name}: imported ${res.summary.imported}, updated ${res.summary.updated} from .ics (${res.summary.total_parsed} parsed).`
      );
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Unable to import .ics file.');
    } finally {
      setCalBusyId(null);
    }
  };

  const handleDeleteCalendar = async (cal: CalendarCollection) => {
    setCalBusyId(cal.id);
    setMessage(null);
    try {
      await deleteCalendarEntry(cal.id);
      onCalendarsChanged(
        calendars.filter((c) => c.id !== cal.id),
        true
      );
      setMessage(`Removed calendar "${cal.name}" (events reassigned to Personal).`);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Unable to delete calendar.');
    } finally {
      setCalBusyId(null);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/50 backdrop-blur-xs sm:items-center sm:p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-modal-title"
        className="flex max-h-[92vh] w-full flex-col overflow-hidden rounded-t-3xl border border-slate-200 bg-white shadow-xl sm:max-w-3xl sm:rounded-2xl"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-100 px-5 py-4 sm:px-6">
          <h2 id="settings-modal-title" className="text-lg font-semibold text-slate-900">
            Settings &amp; Sources
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close settings"
            className="flex min-h-[38px] min-w-[38px] items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Tab Navigation */}
        <div className="flex items-center gap-1 border-b border-slate-200 bg-slate-50/80 px-4 py-2 overflow-x-auto">
          <button
            type="button"
            onClick={() => setActiveTab('calendars')}
            className={`flex min-h-[38px] items-center gap-2 rounded-lg px-3 py-1.5 text-xs font-semibold whitespace-nowrap transition-colors cursor-pointer ${
              activeTab === 'calendars'
                ? 'bg-white text-blue-700 shadow-xs border border-slate-200'
                : 'text-slate-600 hover:bg-slate-100'
            }`}
          >
            <Calendar className="h-3.5 w-3.5" />
            <span>Calendars &amp; CalDAV</span>
            <span className="rounded-full bg-slate-200 px-1.5 py-0.2 text-[10px] text-slate-700 font-bold">
              {calendars.length}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('websites')}
            className={`flex min-h-[38px] items-center gap-2 rounded-lg px-3 py-1.5 text-xs font-semibold whitespace-nowrap transition-colors cursor-pointer ${
              activeTab === 'websites'
                ? 'bg-white text-blue-700 shadow-xs border border-slate-200'
                : 'text-slate-600 hover:bg-slate-100'
            }`}
          >
            <Globe className="h-3.5 w-3.5" />
            <span>Websites &amp; Town</span>
            <span className="rounded-full bg-slate-200 px-1.5 py-0.2 text-[10px] text-slate-700 font-bold">
              {websites.length}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('categories')}
            className={`flex min-h-[38px] items-center gap-2 rounded-lg px-3 py-1.5 text-xs font-semibold whitespace-nowrap transition-colors cursor-pointer ${
              activeTab === 'categories'
                ? 'bg-white text-blue-700 shadow-xs border border-slate-200'
                : 'text-slate-600 hover:bg-slate-100'
            }`}
          >
            <Tag className="h-3.5 w-3.5" />
            <span>Category Colors</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('sync_bot')}
            className={`flex min-h-[38px] items-center gap-2 rounded-lg px-3 py-1.5 text-xs font-semibold whitespace-nowrap transition-colors cursor-pointer ${
              activeTab === 'sync_bot'
                ? 'bg-white text-blue-700 shadow-xs border border-slate-200'
                : 'text-slate-600 hover:bg-slate-100'
            }`}
          >
            <Wifi className="h-3.5 w-3.5" />
            <span>Home Wi-Fi &amp; Bot</span>
          </button>
        </div>

        {/* Scrollable Tab Content Body */}
        <div className="flex-1 overflow-y-auto p-5 sm:p-6 space-y-6">
          {/* ========================================================================= */}
          {/* TAB 1: CALENDARS & CALDAV */}
          {/* ========================================================================= */}
          {activeTab === 'calendars' && (
            <div className="space-y-6">
              <div>
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                    <Calendar className="h-4 w-4 text-blue-700" />
                    <h3>Multiple Calendars &amp; CalDAV Sources</h3>
                  </div>
                  <span className="text-xs text-slate-500 tabular-nums">
                    {calendars.filter((c) => c.visible).length} of {calendars.length} active in view
                  </span>
                </div>
                <p className="mt-1 text-xs text-slate-600 leading-relaxed">
                  Add multiple local or remote CalDAV calendars (Radicale, Nextcloud, Baïkal, ownCloud, Fastmail).
                  Calendars requiring login credentials use secure Basic authentication stored on your local device.
                </p>
              </div>

              {/* Calendars List */}
              <ul className="divide-y divide-slate-100 rounded-xl border border-slate-200 bg-white">
                {calendars.map((cal) => {
                  const busy = calBusyId === cal.id;
                  const isEditing = editingCalId === cal.id;

                  if (isEditing) {
                    return (
                      <li key={cal.id} className="p-4 bg-slate-50/70 border-l-4 border-blue-600 space-y-4">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-bold uppercase tracking-wider text-blue-700">
                            Editing Calendar: {cal.name}
                          </span>
                          <button
                            type="button"
                            onClick={handleCancelEditCalendar}
                            className="text-xs text-slate-500 hover:text-slate-800 cursor-pointer"
                          >
                            Cancel
                          </button>
                        </div>

                        <form onSubmit={handleSaveCalendarEdit} className="space-y-3.5">
                          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                            <div>
                              <label className="block text-xs font-medium text-slate-700">Calendar Name</label>
                              <input
                                type="text"
                                required
                                value={editName}
                                onChange={(e) => setEditName(e.target.value)}
                                className="mt-1 min-h-[38px] w-full rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-900"
                              />
                            </div>
                            <div>
                              <label className="block text-xs font-medium text-slate-700">Calendar Type</label>
                              <select
                                value={editKind}
                                onChange={(e) => setEditKind(e.target.value as CalendarKind)}
                                className="mt-1 min-h-[38px] w-full rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-900"
                              >
                                <option value="radicale">Remote CalDAV (Radicale / Nextcloud)</option>
                                <option value="local">Local-only Calendar</option>
                              </select>
                            </div>
                          </div>

                          <div>
                            <span className="block text-xs font-medium text-slate-700">TimeTree Color</span>
                            <div className="mt-1.5 flex flex-wrap items-center gap-2">
                              {TIMETREE_COLOR_SWATCHES.map((hex) => (
                                <button
                                  key={hex}
                                  type="button"
                                  onClick={() => setEditColor(hex)}
                                  className={`h-7 w-7 rounded-lg border-2 transition-transform cursor-pointer ${
                                    editColor.toUpperCase() === hex.toUpperCase()
                                      ? 'scale-110 border-slate-900'
                                      : 'border-transparent'
                                  }`}
                                  style={{ backgroundColor: hex }}
                                />
                              ))}
                              <input
                                type="color"
                                aria-label="Custom calendar color"
                                value={editColor}
                                onChange={(e) => setEditColor(e.target.value.toUpperCase())}
                                className="h-7 w-8 cursor-pointer rounded border border-slate-200 bg-white p-0.5"
                              />
                            </div>
                          </div>

                          {editKind === 'radicale' && (
                            <div className="rounded-xl border border-slate-200 bg-white p-3.5 space-y-3">
                              <div>
                                <label className="block text-xs font-medium text-slate-700">
                                  CalDAV Collection URL
                                </label>
                                <input
                                  type="url"
                                  required
                                  value={editUrl}
                                  onChange={(e) => setEditUrl(e.target.value)}
                                  placeholder="https://caldav.example.com/user/calendar/"
                                  className="mt-1 min-h-[38px] w-full rounded-lg border border-slate-200 px-3 font-mono text-xs text-slate-900"
                                />
                              </div>

                              <label className="flex items-center gap-2 text-xs font-medium text-slate-800 cursor-pointer pt-1">
                                <input
                                  type="checkbox"
                                  checked={editRequiresAuth}
                                  onChange={(e) => setEditRequiresAuth(e.target.checked)}
                                  className="h-4 w-4 rounded border-slate-300 text-blue-700 cursor-pointer"
                                />
                                <span>Requires login credentials (Username &amp; Password)</span>
                              </label>

                              {editRequiresAuth && (
                                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 pt-1 border-t border-slate-100">
                                  <div>
                                    <label className="block text-xs font-medium text-slate-700">Username</label>
                                    <input
                                      type="text"
                                      value={editUser}
                                      onChange={(e) => setEditUser(e.target.value)}
                                      placeholder="e.g. alice or mail@domain.com"
                                      className="mt-1 min-h-[38px] w-full rounded-lg border border-slate-200 px-3 text-sm text-slate-900"
                                    />
                                  </div>
                                  <div>
                                    <label className="block text-xs font-medium text-slate-700">
                                      Password / App Token
                                    </label>
                                    <div className="relative mt-1">
                                      <input
                                        type={editShowPassword ? 'text' : 'password'}
                                        value={editPassword}
                                        onChange={(e) => setEditPassword(e.target.value)}
                                        placeholder={
                                          cal.has_password
                                            ? 'Password saved (enter to update)'
                                            : 'Enter password'
                                        }
                                        className="min-h-[38px] w-full rounded-lg border border-slate-200 px-3 pr-9 text-sm text-slate-900"
                                      />
                                      <button
                                        type="button"
                                        onClick={() => setEditShowPassword(!editShowPassword)}
                                        className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                                      >
                                        {editShowPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                                      </button>
                                    </div>
                                    <p className="mt-1 text-[11px] text-slate-500">
                                      {cal.has_password
                                        ? 'Leave blank to keep your current saved password.'
                                        : 'Stored locally and used for direct Basic auth.'}
                                    </p>
                                  </div>
                                </div>
                              )}
                            </div>
                          )}

                          <div className="flex justify-end gap-2 pt-1">
                            <button
                              type="button"
                              onClick={handleCancelEditCalendar}
                              className="min-h-[36px] rounded-lg border border-slate-200 bg-white px-3.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                            >
                              Cancel
                            </button>
                            <button
                              type="submit"
                              disabled={busy}
                              className="min-h-[36px] rounded-lg bg-blue-700 px-4 text-xs font-semibold text-white hover:bg-blue-800 disabled:opacity-50 cursor-pointer"
                            >
                              {busy ? 'Saving...' : 'Save Calendar'}
                            </button>
                          </div>
                        </form>
                      </li>
                    );
                  }

                  return (
                    <li
                      key={cal.id}
                      className="flex flex-col justify-between gap-3 p-3.5 sm:flex-row sm:items-center hover:bg-slate-50/50 transition-colors"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2.5">
                          <input
                            type="checkbox"
                            aria-label={`Include ${cal.name}`}
                            checked={cal.visible}
                            disabled={busy}
                            onChange={() => void handleToggleCalendar(cal)}
                            className="h-4 w-4 rounded border-slate-300 text-blue-700 cursor-pointer"
                          />
                          <span
                            className="h-3 w-3 shrink-0 rounded-full"
                            style={{ backgroundColor: cal.color_hex }}
                          />
                          <span className="text-sm font-semibold text-slate-900 truncate">{cal.name}</span>
                          <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-slate-600">
                            {cal.kind === 'radicale' ? 'CalDAV' : 'Local'}
                          </span>
                        </div>

                        <div className="mt-1.5 pl-6 text-xs text-slate-500 space-y-1">
                          {cal.radicale_url && (
                            <div className="font-mono text-[11px] text-slate-600 break-all">
                              {cal.radicale_url}
                            </div>
                          )}

                          <div className="flex flex-wrap items-center gap-2 text-[11px]">
                            {cal.kind === 'radicale' && (
                              cal.has_password ? (
                                <span className="inline-flex items-center gap-1 font-medium text-emerald-700">
                                  <ShieldCheck className="h-3.5 w-3.5" />
                                  Credentials saved {cal.radicale_username ? `(${cal.radicale_username})` : ''}
                                </span>
                              ) : cal.radicale_username ? (
                                <span className="inline-flex items-center gap-1 font-medium text-amber-700">
                                  <KeyRound className="h-3.5 w-3.5" />
                                  Username: {cal.radicale_username} (No password)
                                </span>
                              ) : (
                                <span className="text-slate-500">Public / No login required</span>
                              )
                            )}

                            {cal.last_sync_status && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="text-slate-700">{cal.last_sync_status}</span>
                              </>
                            )}
                          </div>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 pl-6 sm:pl-0 shrink-0">
                        {cal.kind === 'radicale' && cal.radicale_url && (
                          <div className="inline-flex rounded-lg shadow-xs">
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleSyncRadicale(cal, 'import')}
                              className="inline-flex min-h-[34px] items-center gap-1 rounded-l-lg bg-slate-900 px-2.5 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                              title="Import/pull events from remote calendar (safe, read-only to remote)"
                            >
                              <RefreshCw className={`h-3 w-3 ${busy ? 'animate-spin' : ''}`} />
                              Sync (Import)
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleSyncRadicale(cal, 'both')}
                              className="inline-flex min-h-[34px] items-center gap-1 rounded-r-lg border-l border-slate-700 bg-slate-900 px-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                              title="2-way sync (import + push local changes)"
                            >
                              2-Way
                            </button>
                          </div>
                        )}

                        <button
                          type="button"
                          disabled={busy}
                          aria-label={`Edit ${cal.name}`}
                          onClick={() => handleStartEditCalendar(cal)}
                          className="flex min-h-[34px] items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                        >
                          <Pencil className="h-3 w-3" />
                          Edit
                        </button>

                        <label className="inline-flex min-h-[34px] items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer">
                          <Upload className="h-3 w-3" />
                          Import .ics
                          <input
                            type="file"
                            accept=".ics,text/calendar"
                            className="hidden"
                            onChange={(e) => {
                              const file = e.target.files?.[0] ?? null;
                              void handleImportIcsFile(cal, file);
                              e.target.value = '';
                            }}
                          />
                        </label>

                        <a
                          href={getCalendarExportUrl(cal.id)}
                          download
                          className="inline-flex min-h-[34px] items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                        >
                          <Download className="h-3 w-3" />
                          Export
                        </a>

                        {cal.id !== 'default-personal' && (
                          <button
                            type="button"
                            disabled={busy}
                            aria-label={`Remove ${cal.name}`}
                            onClick={() => void handleDeleteCalendar(cal)}
                            className="flex min-h-[34px] min-w-[34px] items-center justify-center rounded-lg border border-rose-200 text-rose-700 hover:bg-rose-50 disabled:opacity-50 cursor-pointer"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>

              {/* Add New Calendar Form */}
              <form
                onSubmit={handleAddCalendar}
                className="rounded-xl border border-slate-200 bg-slate-50 p-4 space-y-3.5"
              >
                <div className="flex items-center gap-2 text-xs font-bold text-slate-900 uppercase tracking-wider">
                  <Plus className="h-3.5 w-3.5 text-blue-700" />
                  <span>Add a New Calendar</span>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label htmlFor="cal-name" className="block text-xs font-medium text-slate-700">
                      Calendar Name
                    </label>
                    <input
                      id="cal-name"
                      type="text"
                      required
                      value={calName}
                      onChange={(e) => setCalName(e.target.value)}
                      placeholder="e.g. Work, Club, Family, Side Projects"
                      className="mt-1 min-h-[40px] w-full rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-900"
                    />
                  </div>

                  <div>
                    <label htmlFor="cal-kind" className="block text-xs font-medium text-slate-700">
                      Calendar Type
                    </label>
                    <select
                      id="cal-kind"
                      value={calKind}
                      onChange={(e) => setCalKind(e.target.value as CalendarKind)}
                      className="mt-1 min-h-[40px] w-full rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-900"
                    >
                      <option value="radicale">Remote CalDAV (Radicale / Nextcloud / Baïkal)</option>
                      <option value="local">Local Calendar (Stored on device)</option>
                    </select>
                  </div>
                </div>

                <div>
                  <span className="block text-xs font-medium text-slate-700">TimeTree Color Swatch</span>
                  <div className="mt-1.5 flex flex-wrap items-center gap-2">
                    {TIMETREE_COLOR_SWATCHES.map((hex) => (
                      <button
                        key={hex}
                        type="button"
                        aria-label={`Calendar color ${hex}`}
                        onClick={() => setCalColor(hex)}
                        className={`h-7 w-7 rounded-lg border-2 transition-transform cursor-pointer ${
                          calColor.toUpperCase() === hex.toUpperCase()
                            ? 'scale-110 border-slate-900'
                            : 'border-transparent'
                        }`}
                        style={{ backgroundColor: hex }}
                      />
                    ))}
                    <input
                      type="color"
                      aria-label="Custom color picker"
                      value={calColor}
                      onChange={(e) => setCalColor(e.target.value.toUpperCase())}
                      className="h-7 w-8 cursor-pointer rounded border border-slate-200 bg-white p-0.5"
                    />
                  </div>
                </div>

                {calKind === 'radicale' && (
                  <div className="rounded-xl border border-slate-200 bg-white p-3.5 space-y-3">
                    <div>
                      <label htmlFor="cal-url" className="block text-xs font-medium text-slate-700">
                        CalDAV Collection URL
                      </label>
                      <input
                        id="cal-url"
                        type="url"
                        required
                        value={calUrl}
                        onChange={(e) => setCalUrl(e.target.value)}
                        placeholder="https://radicale.example.com/username/calendar-id/ or http://localhost:5232/user/cal/"
                        className="mt-1 min-h-[40px] w-full rounded-lg border border-slate-200 px-3 font-mono text-xs text-slate-900"
                      />
                    </div>

                    <label className="flex items-center gap-2 text-xs font-medium text-slate-800 cursor-pointer pt-1">
                      <input
                        type="checkbox"
                        checked={calRequiresAuth}
                        onChange={(e) => setCalRequiresAuth(e.target.checked)}
                        className="h-4 w-4 rounded border-slate-300 text-blue-700 cursor-pointer"
                      />
                      <span>This calendar requires login credentials (Username &amp; Password)</span>
                    </label>

                    {calRequiresAuth && (
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 pt-1 border-t border-slate-100">
                        <div>
                          <label htmlFor="cal-user" className="block text-xs font-medium text-slate-700">
                            Username
                          </label>
                          <input
                            id="cal-user"
                            type="text"
                            required={calRequiresAuth}
                            value={calUser}
                            onChange={(e) => setCalUser(e.target.value)}
                            placeholder="e.g. tobi or mail@domain.com"
                            className="mt-1 min-h-[40px] w-full rounded-lg border border-slate-200 px-3 text-sm text-slate-900"
                          />
                        </div>
                        <div>
                          <label htmlFor="cal-pass" className="block text-xs font-medium text-slate-700">
                            Password / App Token
                          </label>
                          <div className="relative mt-1">
                            <input
                              id="cal-pass"
                              type={calShowPassword ? 'text' : 'password'}
                              required={calRequiresAuth}
                              value={calPassword}
                              onChange={(e) => setCalPassword(e.target.value)}
                              placeholder="Password or App Token"
                              className="min-h-[40px] w-full rounded-lg border border-slate-200 px-3 pr-9 text-sm text-slate-900"
                            />
                            <button
                              type="button"
                              onClick={() => setCalShowPassword(!calShowPassword)}
                              className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                            >
                              {calShowPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                            </button>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                <div className="flex justify-end pt-1">
                  <button
                    type="submit"
                    disabled={calBusyId === 'add' || !calName.trim()}
                    className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg bg-blue-700 px-4 text-xs font-semibold text-white hover:bg-blue-800 disabled:opacity-50 cursor-pointer"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Add Calendar
                  </button>
                </div>
              </form>
            </div>
          )}

          {/* ========================================================================= */}
          {/* TAB 2: WEBSITES & TOWN */}
          {/* ========================================================================= */}
          {activeTab === 'websites' && (
            <div className="space-y-6">
              {/* Town / City Option */}
              <section className="space-y-3">
                <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                  <MapPin className="h-4 w-4 text-blue-700" />
                  <h3>Default Town for Event Websites</h3>
                </div>
                <p className="text-xs text-slate-600">
                  Used by city event scrapers such as wasgehtapp and rausgegangen unless a website specifies its own town.
                </p>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label htmlFor="s-city" className="block text-xs font-medium text-slate-700">
                      Town / City
                    </label>
                    <input
                      id="s-city"
                      type="text"
                      value={form.scrape_city}
                      onChange={(e) => setForm({ ...form, scrape_city: e.target.value })}
                      placeholder="e.g. Berlin, Köln, Hamburg, München"
                      className="mt-1 min-h-[42px] w-full rounded-xl border border-slate-200 px-3 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                    />
                  </div>

                  <div className="flex flex-col justify-end">
                    <span className="mb-1 block text-xs font-medium text-slate-500">Quick select</span>
                    <div className="flex flex-wrap gap-1.5">
                      {COMMON_SCRAPE_TOWNS.slice(0, 6).map((town) => {
                        const active = form.scrape_city.trim().toLowerCase() === town.toLowerCase();
                        return (
                          <button
                            key={town}
                            type="button"
                            onClick={() => setForm({ ...form, scrape_city: town })}
                            className={`min-h-[34px] rounded-lg border px-2.5 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                              active
                                ? 'border-slate-900 bg-slate-900 text-white'
                                : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                            }`}
                          >
                            {town}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>

                <div className="flex justify-end pt-2">
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void handleSaveGeneral()}
                    className="min-h-[36px] rounded-lg bg-slate-900 px-4 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                  >
                    {saving ? 'Saving...' : 'Save Default Town'}
                  </button>
                </div>
              </section>

              {/* Website Manager Section */}
              <section className="space-y-4 border-t border-slate-200 pt-5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                    <Globe className="h-4 w-4 text-blue-700" />
                    <h3>Website Manager</h3>
                  </div>
                  <span className="text-xs text-slate-500 tabular-nums">
                    {websites.filter((w) => w.enabled).length} of {websites.length} active
                  </span>
                </div>
                <p className="text-xs text-slate-600">
                  Manage city portals like rausgegangen and wasgehtapp, or add event pages of specific venues.
                </p>

                {/* Existing Websites List */}
                <ul className="divide-y divide-slate-100 rounded-xl border border-slate-200 bg-white">
                  {websites.map((site) => {
                    const effectiveTown = site.town.trim() || form.scrape_city || 'Berlin';
                    const busy = websiteBusyId === site.id;
                    return (
                      <li
                        key={site.id}
                        className="flex flex-col justify-between gap-3 p-3.5 sm:flex-row sm:items-center"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2.5">
                            <input
                              type="checkbox"
                              aria-label={`Enable ${site.name}`}
                              checked={site.enabled}
                              disabled={busy}
                              onChange={() => void handleToggleWebsite(site)}
                              className="h-4 w-4 rounded border-slate-300 text-blue-700 cursor-pointer"
                            />
                            <span
                              className={`text-sm font-medium truncate ${
                                site.enabled ? 'text-slate-900' : 'text-slate-400 line-through'
                              }`}
                            >
                              {site.name}
                            </span>
                          </div>

                          <div className="mt-1 pl-6 text-xs text-slate-500">
                            <span>{site.adapter}</span>
                            <span className="mx-1.5" aria-hidden="true">·</span>
                            <span>
                              {site.town ? `Town: ${site.town}` : `Default town (${effectiveTown})`}
                            </span>
                            {site.url && (
                              <>
                                <span className="mx-1.5" aria-hidden="true">·</span>
                                <span className="font-mono break-all">{site.url}</span>
                              </>
                            )}
                            {site.last_status && (
                              <>
                                <span className="mx-1.5" aria-hidden="true">·</span>
                                <span className="text-slate-700">{site.last_status}</span>
                              </>
                            )}
                          </div>
                        </div>

                        <div className="flex items-center gap-2 pl-6 sm:pl-0 shrink-0">
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleScrapeSingleWebsite(site)}
                            className="min-h-[36px] rounded-lg border border-slate-200 bg-slate-50 px-3 text-xs font-medium text-slate-800 hover:bg-slate-100 disabled:opacity-50 whitespace-nowrap cursor-pointer"
                          >
                            {busy ? 'Running...' : 'Scrape'}
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            aria-label={`Remove ${site.name}`}
                            onClick={() => void handleDeleteWebsite(site)}
                            className="flex min-h-[36px] min-w-[36px] items-center justify-center rounded-lg border border-rose-200 text-rose-700 hover:bg-rose-50 disabled:opacity-50 cursor-pointer"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </li>
                    );
                  })}
                  {websites.length === 0 && (
                    <li className="p-4 text-xs text-slate-500">
                      No websites configured yet. Add a venue event page or city portal below.
                    </li>
                  )}
                </ul>

                {/* Add Website / Venue Event Page Form */}
                <form
                  onSubmit={handleAddWebsite}
                  className="rounded-xl border border-slate-200 bg-slate-50 p-4 space-y-3"
                >
                  <div className="text-xs font-semibold text-slate-800">Add Website or Venue Page</div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <label htmlFor="wm-name" className="block text-xs font-medium text-slate-700">
                        Website / Venue Name
                      </label>
                      <input
                        id="wm-name"
                        type="text"
                        required
                        value={siteName}
                        onChange={(e) => setSiteName(e.target.value)}
                        placeholder="e.g. Silent Green or Rausgegangen Köln"
                        className="mt-1 min-h-[40px] w-full rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-900"
                      />
                    </div>

                    <div>
                      <label htmlFor="wm-adapter" className="block text-xs font-medium text-slate-700">
                        Website Type
                      </label>
                      <select
                        id="wm-adapter"
                        value={siteAdapter}
                        onChange={(e) => setSiteAdapter(e.target.value as EventSourceWebsite['adapter'])}
                        className="mt-1 min-h-[40px] w-full rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-900"
                      >
                        <option value="generic">Venue / Event Page (Generic Extractor)</option>
                        <option value="rausgegangen">rausgegangen</option>
                        <option value="wasgehtapp">wasgehtapp</option>
                      </select>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <label htmlFor="wm-url" className="block text-xs font-medium text-slate-700">
                        {siteAdapter === 'generic' ? 'Event Page URL (required)' : 'Custom URL (optional)'}
                      </label>
                      <input
                        id="wm-url"
                        type="url"
                        required={siteAdapter === 'generic'}
                        value={siteUrl}
                        onChange={(e) => setSiteUrl(e.target.value)}
                        placeholder="https://venue.de/programm"
                        className="mt-1 min-h-[40px] w-full rounded-lg border border-slate-200 bg-white px-3 font-mono text-xs text-slate-900"
                      />
                    </div>

                    <div>
                      <label htmlFor="wm-town" className="block text-xs font-medium text-slate-700">
                        Specific Town (optional)
                      </label>
                      <input
                        id="wm-town"
                        type="text"
                        value={siteTown}
                        onChange={(e) => setSiteTown(e.target.value)}
                        placeholder={`Leave blank to inherit "${form.scrape_city || 'Berlin'}"`}
                        className="mt-1 min-h-[40px] w-full rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-900"
                      />
                    </div>
                  </div>

                  <div className="flex justify-end">
                    <button
                      type="submit"
                      disabled={websiteBusyId === 'add' || !siteName.trim()}
                      className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg bg-blue-700 px-4 text-xs font-semibold text-white hover:bg-blue-800 disabled:opacity-50 cursor-pointer"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      Add to Website Manager
                    </button>
                  </div>
                </form>
              </section>
            </div>
          )}

          {/* ========================================================================= */}
          {/* TAB 3: CATEGORY & COLOR LINKS */}
          {/* ========================================================================= */}
          {activeTab === 'categories' && (
            <div className="space-y-5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                  <Tag className="h-4 w-4 text-emerald-600" />
                  <h3>Event Category &amp; Color Links</h3>
                </div>
                <span className="text-xs text-slate-500">TimeTree Swatches</span>
              </div>
              <p className="text-xs text-slate-600">
                Every event category is linked 2-way with a TimeTree color swatch. Changing a color here updates all future and existing events in that category.
              </p>

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                {Object.entries(form.category_colors || DEFAULT_CATEGORY_COLORS).map(([catKey, hex]) => (
                  <div
                    key={catKey}
                    className="flex items-center justify-between rounded-xl border border-slate-200 bg-white p-2.5 text-xs"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className="h-3.5 w-3.5 shrink-0 rounded-full border border-black/10"
                        style={{ backgroundColor: hex }}
                      />
                      <span className="font-medium text-slate-800 capitalize truncate">{catKey}</span>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      <input
                        type="color"
                        aria-label={`Color for category ${catKey}`}
                        value={hex}
                        onChange={(e) => {
                          const nextHex = e.target.value.toUpperCase();
                          setForm((prev) => ({
                            ...prev,
                            category_colors: {
                              ...prev.category_colors,
                              [catKey]: nextHex,
                            },
                          }));
                        }}
                        className="h-7 w-9 cursor-pointer rounded border border-slate-200 bg-white p-0.5"
                      />
                    </div>
                  </div>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-100">
                <input
                  type="text"
                  value={newCatName}
                  onChange={(e) => setNewCatName(e.target.value)}
                  placeholder="Add category (e.g. travel, sport)"
                  className="min-h-[38px] flex-1 min-w-[160px] rounded-xl border border-slate-200 bg-white px-3 text-xs text-slate-900"
                />
                <input
                  type="color"
                  aria-label="New category color"
                  value={newCatColor}
                  onChange={(e) => setNewCatColor(e.target.value)}
                  className="h-[38px] w-11 cursor-pointer rounded-lg border border-slate-200 bg-white p-0.5"
                />
                <button
                  type="button"
                  onClick={handleAddCategoryColorLink}
                  disabled={!newCatName.trim()}
                  className="inline-flex min-h-[38px] items-center gap-1 rounded-xl border border-slate-200 bg-white px-3 text-xs font-medium text-slate-800 hover:bg-slate-100 disabled:opacity-50 cursor-pointer"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Add Link
                </button>
              </div>

              <div className="flex justify-end pt-2">
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleSaveGeneral()}
                  className="min-h-[40px] rounded-xl bg-blue-700 px-5 text-xs font-semibold text-white hover:bg-blue-800 disabled:opacity-50 cursor-pointer"
                >
                  {saving ? 'Saving...' : 'Save Category Colors'}
                </button>
              </div>
            </div>
          )}

          {/* ========================================================================= */}
          {/* TAB 4: HOME WI-FI & TELEGRAM */}
          {/* ========================================================================= */}
          {activeTab === 'sync_bot' && (
            <div className="space-y-6">
              {/* Home Wi-Fi 2-Way Sync */}
              <section className="space-y-3">
                <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                  <Wifi className="h-4 w-4 text-blue-700" />
                  <h3>Home Wi-Fi 2-Way Sync</h3>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label htmlFor="s-ssid" className="block text-xs font-medium text-slate-700">
                      Home Wi-Fi SSID
                    </label>
                    <input
                      id="s-ssid"
                      type="text"
                      value={form.home_wifi_ssid}
                      onChange={(e) => setForm({ ...form, home_wifi_ssid: e.target.value })}
                      className="mt-1 min-h-[42px] w-full rounded-xl border border-slate-200 px-3 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                    />
                  </div>

                  <div>
                    <label htmlFor="s-target" className="block text-xs font-medium text-slate-700">
                      Home LAN Sync Endpoint URL
                    </label>
                    <input
                      id="s-target"
                      type="url"
                      value={form.sync_target_url}
                      onChange={(e) => setForm({ ...form, sync_target_url: e.target.value })}
                      placeholder="http://192.168.1.50:3000"
                      className="mt-1 min-h-[42px] w-full rounded-xl border border-slate-200 px-3 font-mono text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                    />
                  </div>
                </div>

                <label className="flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={form.auto_sync_on_home_wifi}
                    onChange={(e) => setForm({ ...form, auto_sync_on_home_wifi: e.target.checked })}
                    className="h-4 w-4 rounded border-slate-300 text-blue-700"
                  />
                  Sync automatically when connected to Home Wi-Fi
                </label>

                <div className="rounded-xl border border-slate-200 bg-slate-50 p-3.5 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
                    <span>
                      Device ID: <strong className="font-mono text-slate-800">{form.peer_id}</strong>
                    </span>
                    <span className="tabular-nums">
                      Last sync:{' '}
                      {syncStatus?.last_sync_at
                        ? new Date(syncStatus.last_sync_at).toLocaleString()
                        : 'Never'}
                    </span>
                  </div>

                  <div className="flex flex-col gap-2 sm:flex-row">
                    <input
                      type="text"
                      aria-label="Current Wi-Fi SSID for sync check"
                      value={currentSsid}
                      onChange={(e) => setCurrentSsid(e.target.value)}
                      placeholder="Current Wi-Fi SSID"
                      className="min-h-[40px] flex-1 rounded-lg border border-slate-200 bg-white px-3 text-xs text-slate-900"
                    />
                    <button
                      type="button"
                      disabled={syncing}
                      onClick={() => void handleTriggerSync(false)}
                      className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-lg bg-slate-900 px-3.5 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap cursor-pointer"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />
                      Check &amp; Sync
                    </button>
                  </div>
                </div>
              </section>

              {/* Morning Briefing & Telegram */}
              <section className="space-y-3 border-t border-slate-200 pt-5">
                <h3 className="text-sm font-semibold text-slate-900">Morning Briefing &amp; Telegram Push</h3>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label htmlFor="s-btime" className="block text-xs font-medium text-slate-700">
                      Briefing Time
                    </label>
                    <input
                      id="s-btime"
                      type="time"
                      value={form.briefing_time}
                      onChange={(e) => setForm({ ...form, briefing_time: e.target.value })}
                      className="mt-1 min-h-[42px] w-full rounded-xl border border-slate-200 px-3 font-mono text-xs text-slate-900"
                    />
                  </div>
                  <div>
                    <label htmlFor="s-tz" className="block text-xs font-medium text-slate-700">
                      Timezone
                    </label>
                    <input
                      id="s-tz"
                      type="text"
                      value={form.briefing_timezone}
                      onChange={(e) => setForm({ ...form, briefing_timezone: e.target.value })}
                      className="mt-1 min-h-[42px] w-full rounded-xl border border-slate-200 px-3 text-sm text-slate-900"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label htmlFor="s-chat" className="block text-xs font-medium text-slate-700">
                      Telegram Chat ID
                    </label>
                    <input
                      id="s-chat"
                      type="text"
                      value={form.telegram_chat_id}
                      onChange={(e) => setForm({ ...form, telegram_chat_id: e.target.value })}
                      placeholder="Optional numeric chat ID"
                      className="mt-1 min-h-[42px] w-full rounded-xl border border-slate-200 px-3 font-mono text-xs text-slate-900"
                    />
                  </div>
                  <div className="flex items-end pb-2">
                    <label className="flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={form.telegram_enabled}
                        onChange={(e) => setForm({ ...form, telegram_enabled: e.target.checked })}
                        className="h-4 w-4 rounded border-slate-300 text-blue-700"
                      />
                      Enable scheduled Telegram push
                    </label>
                  </div>
                </div>
              </section>

              <div className="flex justify-end pt-2">
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleSaveGeneral()}
                  className="min-h-[40px] rounded-xl bg-blue-700 px-5 text-xs font-semibold text-white hover:bg-blue-800 disabled:opacity-50 cursor-pointer"
                >
                  {saving ? 'Saving...' : 'Save Settings'}
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="border-t border-slate-100 bg-slate-50/50 px-5 py-3 sm:px-6 flex items-center justify-between">
          <div className="min-w-0 flex-1 pr-3">
            {message && (
              <p role="status" className="text-xs font-medium text-slate-700 truncate">
                {message}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="min-h-[38px] rounded-xl border border-slate-200 bg-white px-4 text-xs font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer shadow-xs"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
};
