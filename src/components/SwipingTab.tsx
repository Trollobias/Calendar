import { CalendarPlus, Check, ExternalLink, Globe, RefreshCw, RotateCcw, Sparkles, X } from 'lucide-react';
import { motion, useMotionValue, useTransform } from 'motion/react';
import React, { useCallback, useEffect, useState } from 'react';
import { retrainModel, runScrape, submitSwipe } from '../lib/api.ts';
import { resolveEventImageUrl } from '../lib/imageUrl.ts';
import type {
  CalendarCollection,
  EventSourceWebsite,
  EventTier,
  ModelStats,
  ScoredCandidate,
  SwipeDirection,
} from '../shared/types.ts';
import { formatLocalDateShort, formatLocalTime } from '../shared/visibility.ts';

interface SwipingTabProps {
  deck: ScoredCandidate[];
  modelStats: ModelStats | null;
  websites: EventSourceWebsite[];
  calendars: CalendarCollection[];
  scrapeCity: string;
  timezone: string;
  loading: boolean;
  onDeckUpdated: (nextDeck: ScoredCandidate[], nextStats: ModelStats) => void;
  onWebsitesUpdated: (nextWebsites: EventSourceWebsite[]) => void;
  onEventAdded: () => void;
  onOpenSettings: () => void;
}

export const SwipingTab: React.FC<SwipingTabProps> = ({
  deck,
  modelStats,
  websites,
  calendars,
  scrapeCity,
  timezone,
  loading,
  onDeckUpdated,
  onWebsitesUpdated,
  onEventAdded,
  onOpenSettings,
}) => {
  const [swipingBusy, setSwipingBusy] = useState(false);
  const [scrapingBusy, setScrapingBusy] = useState(false);
  const [retrainBusy, setRetrainBusy] = useState(false);
  const [customUrl, setCustomUrl] = useState('');
  const [selectedTierOnLike, setSelectedTierOnLike] = useState<EventTier>('possibility');
  const [selectedCalendarId, setSelectedCalendarId] = useState<string>('default-personal');
  const [feedback, setFeedback] = useState<string | null>(null);
  const [imgErrorId, setImgErrorId] = useState<string | null>(null);
  const [expandedDescId, setExpandedDescId] = useState<string | null>(null);

  useEffect(() => {
    if (calendars.length === 0) return;
    if (!calendars.some((c) => c.id === selectedCalendarId)) {
      setSelectedCalendarId(
        calendars.find((c) => c.id === 'default-personal')?.id ?? calendars[0].id
      );
    }
  }, [calendars, selectedCalendarId]);

  const currentCard = deck[0] ?? null;
  const nextCard = deck[1] ?? null;

  const dragX = useMotionValue(0);
  const rotate = useTransform(dragX, [-180, 0, 180], [-9, 0, 9]);
  const likeOpacity = useTransform(dragX, [24, 110], [0, 1]);
  const passOpacity = useTransform(dragX, [-110, -24], [1, 0]);

  const handleSwipe = useCallback(
    async (direction: SwipeDirection) => {
      if (!currentCard || swipingBusy) return;
      setSwipingBusy(true);
      setFeedback(null);
      try {
        const res = await submitSwipe(
          currentCard.id,
          direction,
          direction === 'right' ? selectedTierOnLike : undefined,
          direction === 'right' ? selectedCalendarId : undefined
        );
        let updatedDeck = deck.slice(1);
        if (res.next_candidate) {
          const freshNext = res.next_candidate;
          updatedDeck = updatedDeck.map((c) => (c.id === freshNext.id ? freshNext : c));
        }
        onDeckUpdated(updatedDeck, res.modelStats);
        dragX.set(0);
        if (direction === 'right') {
          onEventAdded();
          const targetCalName = calendars.find((c) => c.id === selectedCalendarId)?.name;
          setFeedback(
            targetCalName
              ? `Added "${currentCard.title}" to ${targetCalName} as ${selectedTierOnLike}.`
              : `Added "${currentCard.title}" as ${selectedTierOnLike}.`
          );
        } else {
          setFeedback(`Passed on "${currentCard.title}".`);
        }
      } catch (err) {
        setFeedback(err instanceof Error ? err.message : 'Unable to record swipe.');
      } finally {
        setSwipingBusy(false);
      }
    },
    [
      calendars,
      currentCard,
      deck,
      dragX,
      onDeckUpdated,
      onEventAdded,
      selectedCalendarId,
      selectedTierOnLike,
      swipingBusy,
    ]
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement ||
        e.target instanceof HTMLSelectElement
      ) {
        return;
      }
      if (e.key === 'ArrowRight') {
        void handleSwipe('right');
      } else if (e.key === 'ArrowLeft') {
        void handleSwipe('left');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleSwipe]);

  const handleWeeklyScrape = async () => {
    setScrapingBusy(true);
    setFeedback(null);
    try {
      const res = await runScrape({
        city: scrapeCity,
      });
      if (modelStats) {
        onDeckUpdated(res.deck, modelStats);
      }
      if (res.websites) {
        onWebsitesUpdated(res.websites);
      }
      const siteDetails = (res.summary.website_results ?? [])
        .map((r) => `${r.name}: ${r.status}`)
        .join(' · ');
      setFeedback(
        `Fetched ${res.summary.fetched} events · ${res.summary.inserted} new · ${res.summary.skipped_duplicates} duplicates skipped.${siteDetails ? ` (${siteDetails})` : ''}`
      );
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Scrape failed.');
    } finally {
      setScrapingBusy(false);
    }
  };

  const handleCustomUrlScrape = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!customUrl.trim()) return;
    setScrapingBusy(true);
    setFeedback(null);
    try {
      const res = await runScrape({
        city: scrapeCity,
        url: customUrl.trim(),
        sources: ['generic'],
      });
      if (modelStats) {
        onDeckUpdated(res.deck, modelStats);
      }
      setCustomUrl('');
      setFeedback(
        `Extracted ${res.summary.fetched} events · ${res.summary.inserted} added to deck.`
      );
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'URL extraction failed.');
    } finally {
      setScrapingBusy(false);
    }
  };

  const handleRetrain = async () => {
    setRetrainBusy(true);
    try {
      const res = await retrainModel();
      onDeckUpdated(res.deck, res.model_stats);
      setFeedback('Option C scorer retrained from full swipe history.');
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Retrain failed.');
    } finally {
      setRetrainBusy(false);
    }
  };

  return (
    <div className="grid grid-cols-1 gap-8 lg:grid-cols-12">
      {/* Primary Column: Tinder-Style Event Card Deck */}
      <section className="lg:col-span-7 flex flex-col">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight text-slate-900 text-balance">
              Weekly Event Triage
            </h1>
            <p className="mt-0.5 text-sm text-slate-600 tabular-nums">
              {deck.length} unseen {deck.length === 1 ? 'event' : 'events'} ranked for {scrapeCity}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-2">
              <label htmlFor="like-tier-select" className="text-xs font-medium text-slate-600 whitespace-nowrap">
                Right-swipe as
              </label>
              <select
                id="like-tier-select"
                value={selectedTierOnLike}
                onChange={(e) => setSelectedTierOnLike(e.target.value as EventTier)}
                className="min-h-[40px] rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-800 focus:border-blue-600 focus:outline-none"
              >
                <option value="possibility">Possibility (day-only)</option>
                <option value="important">Important (7-day)</option>
                <option value="deadline">Deadline (always)</option>
              </select>
            </div>

            {calendars.length > 0 && (
              <div className="flex items-center gap-2">
                <label htmlFor="like-calendar-select" className="text-xs font-medium text-slate-600 whitespace-nowrap">
                  Right-swipe to
                </label>
                <select
                  id="like-calendar-select"
                  value={selectedCalendarId}
                  onChange={(e) => setSelectedCalendarId(e.target.value)}
                  className="min-h-[40px] max-w-[200px] rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-800 focus:border-blue-600 focus:outline-none"
                >
                  {calendars.map((cal) => (
                    <option key={cal.id} value={cal.id}>
                      {cal.name} ({cal.kind === 'radicale' ? 'Radicale' : 'Local'})
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>
        </div>

        {loading ? (
          <div className="h-[460px] rounded-2xl border border-slate-200 bg-white p-6 animate-pulse flex flex-col justify-between">
            <div className="h-56 w-full rounded-xl bg-slate-100" />
            <div className="space-y-3">
              <div className="h-6 w-2/3 rounded bg-slate-100" />
              <div className="h-4 w-1/2 rounded bg-slate-100" />
            </div>
          </div>
        ) : currentCard ? (
          <div>
            {/* Card Stack Container */}
            <div className="relative">
              {/* Subtle stacked preview card underneath (confined strictly to the card dimensions) */}
              {nextCard && (
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-2 -bottom-2 top-2 rounded-2xl border border-slate-200 bg-slate-50 opacity-80"
                />
              )}

            <motion.article
              key={currentCard.id}
              style={{ x: dragX, rotate }}
              drag="x"
              dragConstraints={{ left: 0, right: 0 }}
              dragElastic={0.45}
              onDragEnd={(_e, info) => {
                if (info.offset.x > 95) {
                  void handleSwipe('right');
                } else if (info.offset.x < -95) {
                  void handleSwipe('left');
                }
              }}
              className="relative z-10 cursor-grab active:cursor-grabbing select-none overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm"
            >
              {/* Drag Intent Indicators */}
              <motion.div
                style={{ opacity: likeOpacity }}
                className="pointer-events-none absolute right-5 top-5 z-20 rounded-lg border-2 border-emerald-600 bg-white/95 px-3 py-1 text-xs font-semibold uppercase tracking-wider text-emerald-700"
              >
                Interested
              </motion.div>
              <motion.div
                style={{ opacity: passOpacity }}
                className="pointer-events-none absolute left-5 top-5 z-20 rounded-lg border-2 border-rose-600 bg-white/95 px-3 py-1 text-xs font-semibold uppercase tracking-wider text-rose-700"
              >
                Pass
              </motion.div>

              {/* Card Media with Zero-Broken-Image Fallback */}
              <div className="relative h-56 w-full bg-slate-100 sm:h-64">
                {resolveEventImageUrl(currentCard.image_url) && imgErrorId !== currentCard.id ? (
                  <img
                    src={resolveEventImageUrl(currentCard.image_url)}
                    alt={currentCard.title}
                    onError={() => setImgErrorId(currentCard.id)}
                    className="h-full w-full object-cover"
                    draggable={false}
                  />
                ) : (
                  <div className="flex h-full w-full flex-col items-center justify-center bg-gradient-to-br from-slate-100 to-slate-200 p-6 text-center">
                    <CalendarPlus className="h-8 w-8 text-slate-400" />
                    <span className="mt-2 text-xs font-medium text-slate-500">
                      {currentCard.category}
                    </span>
                  </div>
                )}
                <div className="pointer-events-none absolute inset-x-0 bottom-0 h-20 bg-gradient-to-t from-slate-950/75 via-slate-950/30 to-transparent" />
                <div className="absolute bottom-3 left-4 right-4 flex items-end justify-between text-white">
                  <div className="text-xs font-medium tabular-nums">
                    <span>{formatLocalDateShort(currentCard.start_at, timezone)}</span>
                    <span className="mx-1.5" aria-hidden="true">·</span>
                    <span>{formatLocalTime(currentCard.start_at, timezone)}</span>
                  </div>
                  <div className="text-xs font-medium tabular-nums">
                    {Math.round(currentCard.predicted_interest * 100)}% predicted fit
                  </div>
                </div>
              </div>

              {/* Card Body */}
              <div className="p-5 sm:p-6">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500">
                  <span className="font-medium text-slate-700">{currentCard.source}</span>
                  <span aria-hidden="true">·</span>
                  <span className="capitalize">{currentCard.category}</span>
                  {currentCard.venue && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{currentCard.venue}</span>
                    </>
                  )}
                  <span aria-hidden="true">·</span>
                  <span className="tabular-nums">
                    {currentCard.price_eur === null
                      ? 'Price TBA'
                      : currentCard.price_eur === 0
                        ? 'Free'
                        : `${currentCard.price_eur} €`}
                  </span>
                </div>

                <h2 className="mt-2 text-xl font-semibold leading-snug text-slate-900 text-balance">
                  {currentCard.title}
                </h2>

                {currentCard.description && (
                  <div className="mt-2.5">
                    <p
                      className={`text-sm leading-relaxed text-slate-600 whitespace-pre-line ${
                        expandedDescId === currentCard.id ? '' : 'line-clamp-4'
                      }`}
                    >
                      {currentCard.description}
                    </p>
                    {currentCard.description.length > 180 && (
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedDescId((prev) => (prev === currentCard.id ? null : currentCard.id))
                        }
                        className="mt-1 text-xs font-medium text-blue-700 hover:underline cursor-pointer"
                      >
                        {expandedDescId === currentCard.id ? 'Show less' : 'Read full description'}
                      </button>
                    )}
                  </div>
                )}

                {/* Interpretable Option C Drivers (unboxed text) */}
                {currentCard.top_drivers.length > 0 && (
                  <div className="mt-4 border-t border-slate-100 pt-3 text-xs text-slate-500">
                    <span className="font-medium text-slate-700">Ranking signals: </span>
                    {currentCard.top_drivers.map((d, i) => (
                      <span key={d.label}>
                        {i > 0 && <span className="mx-1.5" aria-hidden="true">·</span>}
                        <span className="tabular-nums">
                          {d.label} ({d.contribution > 0 ? '+' : ''}{d.contribution.toFixed(2)})
                        </span>
                      </span>
                    ))}
                  </div>
                )}

                {currentCard.url && (
                  <div className="mt-3">
                    <a
                      href={currentCard.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-xs font-medium text-blue-700 hover:underline"
                    >
                      Source listing <ExternalLink className="h-3 w-3" />
                    </a>
                  </div>
                )}
              </div>
            </motion.article>
          </div>

          {/* Primary Thumb-Zone Swipe Controls (isolated outside the card container) */}
          <div className="mt-4 grid grid-cols-2 gap-3 relative z-20">
            <button
              type="button"
              disabled={swipingBusy}
              onClick={() => void handleSwipe('left')}
              className="flex min-h-[48px] items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white px-4 py-3 text-sm font-semibold text-slate-800 hover:bg-slate-50 active:scale-[0.98] transition-all disabled:opacity-50 cursor-pointer shadow-xs"
            >
              <X className="h-4 w-4 text-rose-600" />
              Pass
            </button>
            <button
              type="button"
              disabled={swipingBusy}
              onClick={() => void handleSwipe('right')}
              className="flex min-h-[48px] items-center justify-center gap-2 rounded-xl bg-blue-700 px-4 py-3 text-sm font-semibold text-white hover:bg-blue-800 active:scale-[0.98] transition-all disabled:opacity-50 cursor-pointer shadow-xs"
            >
              <Check className="h-4 w-4" />
              Add to Calendar
            </button>
          </div>
        </div>
        ) : (
          <div className="flex flex-col items-center justify-center rounded-2xl border border-slate-200 bg-white px-6 py-16 text-center">
            <Sparkles className="h-8 w-8 text-slate-400" />
            <h2 className="mt-3 text-lg font-semibold text-slate-900">Queue Caught Up</h2>
            <p className="mt-1 max-w-sm text-sm text-slate-600">
              All scraped events for this week have been triaged. Fetch fresh listings from wasgehtapp and rausgegangen below.
            </p>
            <button
              type="button"
              disabled={scrapingBusy}
              onClick={() => void handleWeeklyScrape()}
              className="mt-5 inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-blue-700 px-5 py-2.5 text-sm font-medium text-white hover:bg-blue-800 disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw className={`h-4 w-4 ${scrapingBusy ? 'animate-spin' : ''}`} />
              Scrape Weekly Events
            </button>
          </div>
        )}

        {feedback && (
          <p role="status" className="mt-3 text-xs font-medium text-slate-600">
            {feedback}
          </p>
        )}
      </section>

      {/* Secondary Column: Scraper Adapters & Option C Preference Scorer */}
      <aside className="lg:col-span-5 space-y-6">
        <div className="rounded-2xl border border-slate-200 bg-white p-5">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-base font-semibold text-slate-900">Weekly Event Sources</h2>
            <button
              type="button"
              onClick={onOpenSettings}
              className="text-xs font-medium text-blue-700 hover:underline whitespace-nowrap cursor-pointer"
            >
              Manage Websites &amp; Town
            </button>
          </div>
          <p className="mt-1 text-xs text-slate-600">
            Default town: <span className="font-medium text-slate-800">{scrapeCity}</span>
            <span className="mx-1.5" aria-hidden="true">·</span>
            <span className="tabular-nums">
              {websites.filter((w) => w.enabled).length} enabled{' '}
              {websites.filter((w) => w.enabled).length === 1 ? 'website' : 'websites'}
            </span>
          </p>

          {websites.filter((w) => w.enabled).length > 0 && (
            <ul className="mt-3 space-y-1.5 text-xs text-slate-600">
              {websites
                .filter((w) => w.enabled)
                .map((w) => (
                  <li key={w.id} className="space-y-0.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-medium text-slate-800">{w.name}</span>
                      <span className="shrink-0 text-slate-500">
                        {w.town || scrapeCity} · {w.adapter}
                      </span>
                    </div>
                    {w.last_status && (
                      <p
                        className={`truncate text-[11px] ${
                          w.last_status.startsWith('Error:') ? 'text-amber-700' : 'text-slate-500'
                        }`}
                      >
                        {w.last_status}
                      </p>
                    )}
                  </li>
                ))}
            </ul>
          )}

          <button
            type="button"
            disabled={scrapingBusy}
            onClick={() => void handleWeeklyScrape()}
            className="mt-4 flex w-full min-h-[44px] items-center justify-center gap-2 rounded-xl border border-slate-300 bg-slate-50 px-4 py-2.5 text-sm font-medium text-slate-900 hover:bg-slate-100 disabled:opacity-50 cursor-pointer"
          >
            <RefreshCw className={`h-4 w-4 ${scrapingBusy ? 'animate-spin' : ''}`} />
            {scrapingBusy ? 'Fetching listings...' : 'Fetch Weekly Events'}
          </button>

          <form onSubmit={handleCustomUrlScrape} className="mt-4 border-t border-slate-100 pt-4">
            <label htmlFor="custom-scrape-url" className="block text-xs font-medium text-slate-700">
              Extract from custom event page (Generic Adapter)
            </label>
            <div className="mt-2 flex gap-2">
              <div className="relative flex-1">
                <Globe className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                <input
                  id="custom-scrape-url"
                  type="url"
                  value={customUrl}
                  onChange={(e) => setCustomUrl(e.target.value)}
                  placeholder="https://example.org/events"
                  className="min-h-[42px] w-full rounded-lg border border-slate-200 bg-white pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
                />
              </div>
              <button
                type="submit"
                disabled={scrapingBusy || !customUrl.trim()}
                className="min-h-[42px] rounded-lg bg-slate-900 px-3.5 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-40 whitespace-nowrap shrink-0 cursor-pointer"
              >
                Extract
              </button>
            </div>
          </form>
        </div>

        {/* Option C Model Diagnostics */}
        {modelStats && (
          <div className="rounded-2xl border border-slate-200 bg-white p-5">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-base font-semibold text-slate-900">Preference Ranking Model</h2>
              <button
                type="button"
                disabled={retrainBusy}
                onClick={() => void handleRetrain()}
                className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                <RotateCcw className={`h-3.5 w-3.5 ${retrainBusy ? 'animate-spin' : ''}`} />
                Retrain
              </button>
            </div>
            <p className="mt-1 text-xs text-slate-600">
              Regularized logistic scorer over {modelStats.feature_dim}-dim frozen embeddings &amp; event metadata.
            </p>

            <dl className="mt-4 grid grid-cols-3 gap-3 border-y border-slate-100 py-3">
              <div>
                <dt className="text-xs text-slate-500">Swipes</dt>
                <dd className="mt-0.5 font-mono text-base font-semibold text-slate-900 tabular-nums">
                  {modelStats.training_samples}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-slate-500">Liked</dt>
                <dd className="mt-0.5 font-mono text-base font-semibold text-emerald-700 tabular-nums">
                  {modelStats.positive_samples}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-slate-500">Passed</dt>
                <dd className="mt-0.5 font-mono text-base font-semibold text-slate-700 tabular-nums">
                  {modelStats.negative_samples}
                </dd>
              </div>
            </dl>

            <div className="mt-4 space-y-3 text-xs">
              <div>
                <span className="font-medium text-slate-700">Strongest positive drivers</span>
                {modelStats.top_positive_features.length > 0 ? (
                  <ul className="mt-1.5 space-y-1">
                    {modelStats.top_positive_features.map((f) => (
                      <li key={f.label} className="flex items-center justify-between text-slate-600">
                        <span>{f.label}</span>
                        <span className="font-mono text-emerald-700 tabular-nums">+{f.weight.toFixed(2)}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="mt-1 text-slate-500">Swipe right on a few events to learn preferences.</p>
                )}
              </div>

              {modelStats.top_negative_features.length > 0 && (
                <div>
                  <span className="font-medium text-slate-700">Filtered down</span>
                  <ul className="mt-1.5 space-y-1">
                    {modelStats.top_negative_features.map((f) => (
                      <li key={f.label} className="flex items-center justify-between text-slate-600">
                        <span>{f.label}</span>
                        <span className="font-mono text-rose-700 tabular-nums">{f.weight.toFixed(2)}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          </div>
        )}
      </aside>
    </div>
  );
};
