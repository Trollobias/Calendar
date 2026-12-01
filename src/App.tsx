import { CalendarDays, Flame, Settings2, Sun } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { BriefingTab } from './components/BriefingTab.tsx';
import { CalendarTab } from './components/CalendarTab.tsx';
import { EventEditorModal } from './components/EventEditorModal.tsx';
import { OfflineIndicator, PWAInstallButton } from './components/PWAInstallButton.tsx';
import { SettingsModal } from './components/SettingsModal.tsx';
import { SwipingTab } from './components/SwipingTab.tsx';
import {
  fetchCalendars,
  fetchEvents,
  fetchMorningBriefing,
  fetchSettings,
  fetchSwipingDeck,
  fetchSyncStatus,
  fetchWebsites,
  triggerSync,
} from './lib/api.ts';
import {
  DEFAULT_CATEGORY_COLORS,
  type AppSettings,
  type CalendarCollection,
  type CalendarEvent,
  type EventSourceWebsite,
  type ModelStats,
  type MorningBriefing,
  type ScoredCandidate,
  type SyncStatus,
} from './shared/types.ts';

type ActiveTab = 'swiping' | 'briefing' | 'calendar';

export default function App() {
  const [activeTab, setActiveTab] = useState<ActiveTab>('swiping');
  const [loading, setLoading] = useState(true);

  const [deck, setDeck] = useState<ScoredCandidate[]>([]);
  const [modelStats, setModelStats] = useState<ModelStats | null>(null);
  const [events, setEvents] = useState<
    Array<CalendarEvent & { days_until: number; visible_in_overview: boolean }>
  >([]);
  const [hiddenFutureCount, setHiddenFutureCount] = useState(0);
  const [briefing, setBriefing] = useState<MorningBriefing | null>(null);
  const [digestText, setDigestText] = useState('');
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [syncStatus, setSyncStatus] = useState<SyncStatus | null>(null);
  const [websites, setWebsites] = useState<EventSourceWebsite[]>([]);
  const [calendars, setCalendars] = useState<CalendarCollection[]>([]);

  const [editingEvent, setEditingEvent] = useState<CalendarEvent | null>(null);
  const [isEditorOpen, setIsEditorOpen] = useState(false);
  const [newEventDefaultDate, setNewEventDefaultDate] = useState<string | undefined>(undefined);
  const [newEventDefaultCalendarId, setNewEventDefaultCalendarId] = useState<string | undefined>(
    undefined
  );
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<'calendars' | 'websites' | 'categories' | 'sync_bot'>('calendars');

  const openSettings = useCallback((tab: 'calendars' | 'websites' | 'categories' | 'sync_bot' = 'calendars') => {
    setSettingsInitialTab(tab);
    setIsSettingsOpen(true);
  }, []);

  const loadAll = useCallback(async () => {
    try {
      const [deckRes, eventsRes, briefingRes, settingsRes, syncRes, websitesRes, calendarsRes] =
        await Promise.all([
          fetchSwipingDeck(),
          fetchEvents(false),
          fetchMorningBriefing(),
          fetchSettings(),
          fetchSyncStatus().catch(() => null),
          fetchWebsites().catch(() => []),
          fetchCalendars().catch(() => []),
        ]);
      setDeck(deckRes.deck);
      setModelStats(deckRes.model_stats);
      setEvents(eventsRes.events);
      setHiddenFutureCount(eventsRes.hidden_future_count);
      setBriefing(briefingRes.briefing);
      setDigestText(briefingRes.digest_text);
      setSettings(settingsRes);
      if (syncRes) setSyncStatus(syncRes);
      setWebsites(websitesRes);
      setCalendars(calendarsRes);

      // Opportunistic Home Wi-Fi sync check when target URL is configured
      if (settingsRes.auto_sync_on_home_wifi && settingsRes.sync_target_url && navigator.onLine) {
        triggerSync({ force: false })
          .then((nextSync) => {
            setSyncStatus(nextSync);
            if (nextSync.last_status === 'synced' && nextSync.last_pulled_count > 0) {
              void Promise.all([fetchEvents(false), fetchCalendars().catch(() => [])]).then(
                ([e, cals]) => {
                  setEvents(e.events);
                  setHiddenFutureCount(e.hidden_future_count);
                  if (cals.length > 0) setCalendars(cals);
                }
              );
            }
          })
          .catch(() => {});
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const refreshCalendarAndBriefing = useCallback(async () => {
    const [eventsRes, briefingRes, calendarsRes] = await Promise.all([
      fetchEvents(false),
      fetchMorningBriefing(),
      fetchCalendars().catch(() => null),
    ]);
    setEvents(eventsRes.events);
    setHiddenFutureCount(eventsRes.hidden_future_count);
    setBriefing(briefingRes.briefing);
    setDigestText(briefingRes.digest_text);
    if (calendarsRes) setCalendars(calendarsRes);
  }, []);

  const openNewEvent = (defaultDateIso?: string, defaultCalendarId?: string) => {
    setEditingEvent(null);
    setNewEventDefaultDate(defaultDateIso);
    setNewEventDefaultCalendarId(defaultCalendarId);
    setIsEditorOpen(true);
  };

  const openEditEvent = (event: CalendarEvent) => {
    setEditingEvent(event);
    setNewEventDefaultDate(undefined);
    setNewEventDefaultCalendarId(undefined);
    setIsEditorOpen(true);
  };

  const timezone = settings?.briefing_timezone ?? 'Europe/Berlin';
  const scrapeCity = settings?.scrape_city ?? 'Berlin';

  return (
    <div className="min-h-screen bg-[#F8F9FA] text-slate-900 pb-20 md:pb-12">
      {/* Top Bar (3-Zone Contract) */}
      <header className="sticky top-0 z-30 border-b border-slate-200 bg-white/95 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-6xl items-center justify-between gap-8 px-4 sm:px-6">
          <a
            href="/"
            className="font-display text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0"
          >
            Calendar Sorter
          </a>

          <nav aria-label="Primary sections" className="hidden md:flex items-center gap-6">
            {(
              [
                { id: 'swiping', label: 'Swiping' },
                { id: 'briefing', label: 'Briefing' },
                { id: 'calendar', label: 'Calendar' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`min-h-[40px] border-b-2 px-1 text-sm font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  activeTab === tab.id
                    ? 'border-blue-700 text-slate-900'
                    : 'border-transparent text-slate-600 hover:text-slate-900'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </nav>

          <div className="flex items-center gap-2.5 shrink-0">
            <PWAInstallButton />
            <button
              type="button"
              onClick={() => openSettings('calendars')}
              aria-label="Settings and calendar sources"
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-slate-800 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Settings2 className="h-3.5 w-3.5" />
              <span>Settings</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="mx-auto max-w-6xl px-4 py-6 sm:px-6 sm:py-8">
        {activeTab === 'swiping' && (
          <SwipingTab
            deck={deck}
            modelStats={modelStats}
            websites={websites}
            calendars={calendars}
            scrapeCity={scrapeCity}
            timezone={timezone}
            loading={loading}
            onDeckUpdated={(nextDeck, nextStats) => {
              setDeck(nextDeck);
              setModelStats(nextStats);
            }}
            onWebsitesUpdated={(nextWebsites) => setWebsites(nextWebsites)}
            onEventAdded={() => void refreshCalendarAndBriefing()}
            onOpenSettings={() => openSettings('websites')}
          />
        )}

        {activeTab === 'briefing' && (
          <BriefingTab
            briefing={briefing}
            digestText={digestText}
            loading={loading}
            onSelectEvent={openEditEvent}
            onRefresh={() => void refreshCalendarAndBriefing()}
          />
        )}

        {activeTab === 'calendar' && (
          <CalendarTab
            events={events}
            calendars={calendars}
            categoryColors={settings?.category_colors ?? DEFAULT_CATEGORY_COLORS}
            hiddenFutureCount={hiddenFutureCount}
            timezone={timezone}
            loading={loading}
            onCreateNew={openNewEvent}
            onSelectEvent={openEditEvent}
            onCalendarsChanged={(nextCals) => setCalendars(nextCals)}
            onEventsUpdated={() => void refreshCalendarAndBriefing()}
            onOpenSettings={() => openSettings('calendars')}
          />
        )}
      </main>

      {/* Mobile Fixed 3-Tab Bottom Navigation */}
      <nav
        aria-label="Mobile navigation"
        className="fixed bottom-0 left-0 right-0 z-40 border-t border-slate-200 bg-white/95 backdrop-blur-md pb-safe md:hidden"
      >
        <div className="grid h-16 grid-cols-3 items-center">
          {(
            [
              { id: 'swiping', label: 'Swiping', Icon: Flame },
              { id: 'briefing', label: 'Briefing', Icon: Sun },
              { id: 'calendar', label: 'Calendar', Icon: CalendarDays },
            ] as const
          ).map(({ id, label, Icon }) => {
            const active = activeTab === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => setActiveTab(id)}
                className={`flex min-h-[48px] flex-col items-center justify-center gap-0.5 text-[11px] font-medium transition-colors cursor-pointer ${
                  active ? 'text-blue-700' : 'text-slate-500 hover:text-slate-900'
                }`}
              >
                <Icon className="h-5 w-5" />
                <span>{label}</span>
              </button>
            );
          })}
        </div>
      </nav>

      <OfflineIndicator />

      {isEditorOpen && (
        <EventEditorModal
          event={editingEvent}
          calendars={calendars}
          categoryColors={settings?.category_colors ?? DEFAULT_CATEGORY_COLORS}
          defaultCalendarId={newEventDefaultCalendarId}
          defaultDateIso={newEventDefaultDate}
          onClose={() => setIsEditorOpen(false)}
          onSaved={() => void refreshCalendarAndBriefing()}
          onCategoryColorsSaved={(nextSettings) => {
            setSettings(nextSettings);
            void refreshCalendarAndBriefing();
          }}
        />
      )}

      {isSettingsOpen && settings && (
        <SettingsModal
          settings={settings}
          syncStatus={syncStatus}
          websites={websites}
          calendars={calendars}
          initialTab={settingsInitialTab}
          onClose={() => setIsSettingsOpen(false)}
          onSaved={(next) => {
            setSettings(next);
            void refreshCalendarAndBriefing();
          }}
          onSynced={(nextSync) => {
            setSyncStatus(nextSync);
            void loadAll();
          }}
          onWebsitesChanged={(nextWebsites, nextDeck) => {
            setWebsites(nextWebsites);
            if (nextDeck) setDeck(nextDeck);
          }}
          onCalendarsChanged={(nextCals, alsoRefreshEvents) => {
            setCalendars(nextCals);
            if (alsoRefreshEvents) {
              void refreshCalendarAndBriefing();
            }
          }}
        />
      )}
    </div>
  );
}
