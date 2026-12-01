export type EventTier = 'deadline' | 'important' | 'possibility';

export type EventSource = 'manual' | 'wasgehtapp' | 'rausgegangen' | 'generic';

export type SwipeDirection = 'right' | 'left';

export type CandidateStatus = 'unseen' | 'liked' | 'dismissed';

export const TIER_CONFIG: Record<
  EventTier,
  {
    label: string;
    defaultColor: string;
    lookaheadRule: string;
    description: string;
  }
> = {
  deadline: {
    label: 'Deadline',
    defaultColor: '#DC2626',
    lookaheadRule: 'Always visible',
    description: 'Visible at all times regardless of how far in the future.',
  },
  important: {
    label: 'Important',
    defaultColor: '#D97706',
    lookaheadRule: '7-day lookahead',
    description: 'Visible up to 7 days in advance across overview and briefings.',
  },
  possibility: {
    label: 'Possibility',
    defaultColor: '#0D9488',
    lookaheadRule: 'Same-day only',
    description: 'Visible only on the day of the event unless promoted.',
  },
};

export const TIMETREE_COLOR_SWATCHES = [
  '#2ECC71', // TimeTree Emerald
  '#E74C3C', // Coral Red
  '#F39C12', // Amber Orange
  '#3498DB', // Sky Blue
  '#9B59B6', // Violet
  '#1ABC9C', // Teal
  '#E91E63', // Berry Pink
  '#3F51B5', // Indigo
  '#8BC34A', // Lime
  '#607D8B', // Slate
] as const;

export const EVENT_COLOR_SWATCHES = TIMETREE_COLOR_SWATCHES;

export const DEFAULT_CATEGORY_COLORS: Record<string, string> = {
  general: '#2ECC71',
  admin: '#E74C3C',
  health: '#F39C12',
  work: '#3498DB',
  music: '#9B59B6',
  market: '#1ABC9C',
  club: '#E91E63',
  tech: '#3F51B5',
  art: '#8BC34A',
  cinema: '#607D8B',
};

export const CATEGORY_ALIASES: Record<string, string> = {
  theater: 'art',
  buehne: 'art',
  literature: 'cinema',
  wort: 'cinema',
  concert: 'music',
  konzert: 'music',
  party: 'club',
  food: 'market',
  outdoor: 'market',
  sport: 'health',
  fitness: 'health',
  finance: 'admin',
  housing: 'admin',
  appointment: 'health',
};

export function normalizeCategoryKey(category: string): string {
  const clean = category.trim().toLowerCase();
  return clean || 'general';
}

export function getColorForCategory(
  category: string,
  customMap?: Record<string, string>
): string {
  const map = { ...DEFAULT_CATEGORY_COLORS, ...(customMap ?? {}) };
  const key = normalizeCategoryKey(category);
  if (map[key]) return map[key];

  const alias = CATEGORY_ALIASES[key];
  if (alias && map[alias]) return map[alias];

  // Deterministic fallback from TimeTree palette for unfamiliar custom categories
  let hash = 0;
  for (let i = 0; i < key.length; i++) {
    hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  }
  return TIMETREE_COLOR_SWATCHES[hash % TIMETREE_COLOR_SWATCHES.length];
}

export function getCategoryForColor(
  colorHex: string,
  customMap?: Record<string, string>
): string | null {
  const target = colorHex.trim().toUpperCase();
  if (!/^#[0-9A-F]{6}$/.test(target)) return null;
  const merged = { ...DEFAULT_CATEGORY_COLORS, ...(customMap ?? {}) };
  for (const [cat, hex] of Object.entries(merged)) {
    if (hex.toUpperCase() === target) {
      return cat;
    }
  }
  return null;
}

export type CalendarKind = 'local' | 'radicale';

export interface CalendarCollection {
  id: string;
  name: string;
  kind: CalendarKind;
  color_hex: string;
  visible: boolean;
  radicale_url: string;
  radicale_username: string;
  has_password: boolean;
  last_synced_at: string | null;
  last_sync_status: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface CalendarEvent {
  id: string;
  calendar_id: string;
  external_uid: string | null;
  title: string;
  description: string;
  start_at: string;
  end_at: string | null;
  all_day: boolean;
  venue: string;
  city: string;
  url: string;
  image_url: string;
  source: EventSource;
  category: string;
  tags: string[];
  price_eur: number | null;
  tier: EventTier;
  color_hex: string;
  dedup_key: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface ScrapedCandidate {
  id: string;
  dedup_key: string;
  source: EventSource;
  external_id: string;
  title: string;
  description: string;
  start_at: string;
  end_at: string | null;
  venue: string;
  city: string;
  url: string;
  image_url: string;
  category: string;
  tags: string[];
  price_eur: number | null;
  status: CandidateStatus;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface ScoredCandidate extends ScrapedCandidate {
  predicted_interest: number;
  exploration_bonus: number;
  rank_score: number;
  top_drivers: Array<{ label: string; contribution: number }>;
}

export interface SwipeRecord {
  id: string;
  candidate_id: string;
  event_id: string | null;
  direction: SwipeDirection;
  label: 0 | 1;
  predicted_score: number | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface AppSettings {
  home_wifi_ssid: string;
  sync_target_url: string;
  auto_sync_on_home_wifi: boolean;
  briefing_time: string;
  briefing_timezone: string;
  scrape_city: string;
  telegram_enabled: boolean;
  telegram_chat_id: string;
  peer_id: string;
  category_colors: Record<string, string>;
}

export interface SyncStatus {
  peer_id: string;
  last_sync_at: string | null;
  last_status: string;
  last_pulled_count: number;
  last_pushed_count: number;
  last_error: string | null;
  current_wifi_ssid?: string;
  on_home_wifi?: boolean;
}

export interface ModelStats {
  id: string;
  training_samples: number;
  positive_samples: number;
  negative_samples: number;
  last_loss: number | null;
  feature_dim: number;
  l2_lambda: number;
  learning_rate: number;
  updated_at: string;
  top_positive_features: Array<{ label: string; weight: number }>;
  top_negative_features: Array<{ label: string; weight: number }>;
}

export const COMMON_SCRAPE_TOWNS = [
  'Berlin',
  'Köln',
  'Hamburg',
  'München',
  'Leipzig',
  'Frankfurt',
  'Düsseldorf',
  'Stuttgart',
  'Bremen',
  'Dortmund',
] as const;

export interface EventSourceWebsite {
  id: string;
  name: string;
  adapter: Exclude<EventSource, 'manual'>;
  url: string;
  town: string;
  enabled: boolean;
  last_scraped_at: string | null;
  last_status: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface MorningBriefing {
  date_key: string;
  timezone: string;
  scheduled_time: string;
  generated_at: string;
  today_items: Array<CalendarEvent & { days_until: number }>;
  important_upcoming: Array<CalendarEvent & { days_until: number }>;
  deadlines: Array<CalendarEvent & { days_until: number }>;
  hidden_future_count: number;
  telegram_configured: boolean;
  last_delivered_at: string | null;
}

