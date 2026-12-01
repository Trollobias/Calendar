import type { ModelStats, ScrapedCandidate, ScoredCandidate } from '../../shared/types.ts';

export const TEXT_EMBEDDING_DIM = 128;
export const STRUCT_FEATURE_DIM = 20;
export const TOTAL_FEATURE_DIM = TEXT_EMBEDDING_DIM + STRUCT_FEATURE_DIM;

const SEMANTIC_CLUSTERS: Array<{ label: string; keywords: string[] }> = [
  { label: 'Live Music & Indie', keywords: ['konzert', 'concert', 'live', 'indie', 'band', 'acoustic', 'singer', 'guitar', 'jazz', 'folk'] },
  { label: 'Electronic & Club', keywords: ['club', 'dj', 'techno', 'house', 'electronic', 'rave', 'electro', 'disco', 'synth', 'vinyl'] },
  { label: 'Art & Exhibitions', keywords: ['art', 'kunst', 'gallery', 'galerie', 'exhibition', 'ausstellung', 'vernissage', 'sculpture', 'museum', 'photo'] },
  { label: 'Cinema & Theater', keywords: ['cinema', 'kino', 'film', 'screening', 'theater', 'theatre', 'stage', 'comedy', 'improv', 'drama'] },
  { label: 'Workshops & Tech', keywords: ['workshop', 'coding', 'design', 'meetup', 'hackathon', 'tech', 'ai', 'talk', 'studio', 'craft'] },
  { label: 'Markets & Food', keywords: ['market', 'markt', 'flohmarkt', 'street food', 'food', 'wine', 'wein', 'brunch', 'coffee', 'tasting'] },
  { label: 'Outdoors & Movement', keywords: ['outdoor', 'park', 'walk', 'run', 'yoga', 'bike', 'open air', 'open-air', 'garden', 'river'] },
  { label: 'Literature & Ideas', keywords: ['lesung', 'reading', 'book', 'buch', 'poetry', 'slam', 'lecture', 'vortrag', 'panel', 'debate'] },
];

const STRUCT_LABELS: Record<number, string> = {
  128: 'Source: wasgehtapp',
  129: 'Source: rausgegangen',
  130: 'Source: generic web',
  131: 'Source: manual',
  132: 'Weekday cycle (sin)',
  133: 'Weekday cycle (cos)',
  134: 'Weekend slot',
  135: 'Morning (06–12h)',
  136: 'Afternoon (12–17h)',
  137: 'Evening (17–21h)',
  138: 'Late night (21h+)',
  139: 'Free entry',
  140: 'Budget (≤ 15 €)',
  141: 'Mid-price (16–35 €)',
  142: 'Premium (> 35 €)',
  143: 'Price unlisted',
  144: 'Venue/topic cluster A',
  145: 'Venue/topic cluster B',
  146: 'Venue/topic cluster C',
  147: 'Venue/topic cluster D',
};

export interface ModelStateRecord {
  id: string;
  weights: number[];
  bias: number;
  grad_sq: number[];
  grad_sq_bias: number;
  feature_dim: number;
  l2_lambda: number;
  learning_rate: number;
  training_samples: number;
  positive_samples: number;
  negative_samples: number;
  last_loss: number | null;
  updated_at: string;
}

export function createInitialModelState(now = new Date().toISOString()): ModelStateRecord {
  return {
    id: 'option_c_v1',
    weights: new Array<number>(TOTAL_FEATURE_DIM).fill(0),
    bias: 0,
    grad_sq: new Array<number>(TOTAL_FEATURE_DIM).fill(1),
    grad_sq_bias: 1,
    feature_dim: TOTAL_FEATURE_DIM,
    l2_lambda: 0.015,
    learning_rate: 0.25,
    training_samples: 0,
    positive_samples: 0,
    negative_samples: 0,
    last_loss: null,
    updated_at: now,
  };
}

function hashString(input: string, seed = 0x811c9dc5): number {
  let h = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Computes a frozen 128-dim L2-normalized semantic + subword embedding.
 * Deterministic and instant offline (zero external model network dependency).
 */
export function computeFrozenTextEmbedding(text: string): number[] {
  const vec = new Array<number>(TEXT_EMBEDDING_DIM).fill(0);
  const normalized = text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!normalized) {
    return vec;
  }

  // Subword character 3-gram hashed projection into dims 0..95
  const padded = ` ${normalized} `;
  for (let i = 0; i <= padded.length - 3; i++) {
    const trigram = padded.slice(i, i + 3);
    const bucket = hashString(trigram, 0x9e3779b1) % 96;
    const sign = (hashString(trigram, 0x85ebca6b) & 1) === 0 ? 1 : -1;
    vec[bucket] += sign;
  }

  // Word unigram + semantic cluster projection into dims 96..127
  const tokens = normalized.split(' ');
  for (const token of tokens) {
    if (token.length < 2) continue;
    const bucket = 96 + (hashString(token, 0xc2b2ae35) % 24);
    const sign = (hashString(token, 0x27d4eb2f) & 1) === 0 ? 1 : -1;
    vec[bucket] += sign * 1.4;
  }

  // 8 explicit semantic anchor dimensions (120..127)
  SEMANTIC_CLUSTERS.forEach((cluster, idx) => {
    let hits = 0;
    for (const kw of cluster.keywords) {
      if (normalized.includes(kw)) {
        hits += 1;
      }
    }
    if (hits > 0) {
      vec[120 + idx] += Math.min(3, hits) * 2.2;
    }
  });

  // L2 normalize
  let normSq = 0;
  for (let i = 0; i < TEXT_EMBEDDING_DIM; i++) {
    normSq += vec[i] * vec[i];
  }
  const norm = Math.sqrt(normSq);
  if (norm > 1e-8) {
    for (let i = 0; i < TEXT_EMBEDDING_DIM; i++) {
      vec[i] /= norm;
    }
  }
  return vec;
}

export type CandidateFeatureInput = Pick<
  ScrapedCandidate,
  'title' | 'description' | 'venue' | 'category' | 'tags' | 'source' | 'start_at' | 'price_eur'
>;

export function extractCandidateFeatures(
  candidate: CandidateFeatureInput,
  timeZone = 'Europe/Berlin'
): number[] {
  const textBlob = [
    candidate.title,
    candidate.description,
    candidate.venue,
    candidate.category,
    ...(candidate.tags ?? []),
  ].join(' ');

  const textEmb = computeFrozenTextEmbedding(textBlob);
  const features = new Array<number>(TOTAL_FEATURE_DIM).fill(0);
  for (let i = 0; i < TEXT_EMBEDDING_DIM; i++) {
    features[i] = textEmb[i];
  }

  // Source one-hot (128..131)
  if (candidate.source === 'wasgehtapp') features[128] = 1;
  else if (candidate.source === 'rausgegangen') features[129] = 1;
  else if (candidate.source === 'generic') features[130] = 1;
  else features[131] = 1;

  // Date/time features in configured timezone
  const dt = new Date(candidate.start_at);
  let dow = 0;
  let hour = 19;
  if (!Number.isNaN(dt.getTime())) {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
      hour: '2-digit',
      hour12: false,
    }).formatToParts(dt);
    const wd = parts.find((p) => p.type === 'weekday')?.value ?? 'Mon';
    const hrStr = parts.find((p) => p.type === 'hour')?.value ?? '19';
    const wdMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    dow = wdMap[wd] ?? 1;
    hour = Number.parseInt(hrStr, 10);
    if (Number.isNaN(hour)) hour = 19;
  }

  const angle = (2 * Math.PI * dow) / 7;
  features[132] = Math.sin(angle);
  features[133] = Math.cos(angle);
  features[134] = dow === 0 || dow === 6 || (dow === 5 && hour >= 17) ? 1 : 0;

  // Time slot buckets (135..138)
  if (hour >= 6 && hour < 12) features[135] = 1;
  else if (hour >= 12 && hour < 17) features[136] = 1;
  else if (hour >= 17 && hour < 21) features[137] = 1;
  else features[138] = 1;

  // Price buckets (139..143)
  const price = candidate.price_eur;
  if (price === null || price === undefined || Number.isNaN(price)) {
    features[143] = 1;
  } else if (price <= 0) {
    features[139] = 1;
  } else if (price <= 15) {
    features[140] = 1;
  } else if (price <= 35) {
    features[141] = 1;
  } else {
    features[142] = 1;
  }

  // Venue + category hashed interaction (144..147)
  const venueCat = `${candidate.venue.toLowerCase()}|${candidate.category.toLowerCase()}`;
  const vcBucket = 144 + (hashString(venueCat, 0x517cc1b7) % 4);
  const vcSign = (hashString(venueCat, 0x382ff501) & 1) === 0 ? 1 : -1;
  features[vcBucket] = vcSign;

  return features;
}

export function sigmoid(z: number): number {
  const clamped = Math.max(-20, Math.min(20, z));
  return 1 / (1 + Math.exp(-clamped));
}

export function predictInterest(
  state: ModelStateRecord,
  features: number[]
): { probability: number; logit: number } {
  let logit = state.bias;
  const len = Math.min(state.weights.length, features.length);
  for (let i = 0; i < len; i++) {
    logit += state.weights[i] * features[i];
  }
  return {
    probability: sigmoid(logit),
    logit,
  };
}

export function trainIncrementalStep(
  state: ModelStateRecord,
  features: number[],
  label: 0 | 1,
  now = new Date().toISOString()
): ModelStateRecord {
  const next: ModelStateRecord = {
    ...state,
    weights: [...state.weights],
    grad_sq: [...state.grad_sq],
  };

  const { probability } = predictInterest(next, features);
  const eps = 1e-7;
  const loss = -(label * Math.log(probability + eps) + (1 - label) * Math.log(1 - probability + eps));
  const error = probability - label;

  for (let i = 0; i < TOTAL_FEATURE_DIM; i++) {
    const x = features[i] ?? 0;
    const grad = error * x + next.l2_lambda * next.weights[i];
    next.grad_sq[i] += grad * grad;
    const step = next.learning_rate / Math.sqrt(next.grad_sq[i] + 1e-6);
    next.weights[i] -= step * grad;
  }

  next.grad_sq_bias += error * error;
  const biasStep = next.learning_rate / Math.sqrt(next.grad_sq_bias + 1e-6);
  next.bias -= biasStep * error;

  next.training_samples += 1;
  if (label === 1) next.positive_samples += 1;
  else next.negative_samples += 1;
  next.last_loss = Number(loss.toFixed(4));
  next.updated_at = now;

  return next;
}

export function explainPrediction(
  state: ModelStateRecord,
  features: number[]
): Array<{ label: string; contribution: number }> {
  const drivers: Array<{ label: string; contribution: number }> = [];

  for (let idx = 120; idx < 128; idx++) {
    const contrib = (state.weights[idx] ?? 0) * (features[idx] ?? 0);
    if (Math.abs(contrib) > 0.005) {
      drivers.push({
        label: SEMANTIC_CLUSTERS[idx - 120].label,
        contribution: Number(contrib.toFixed(3)),
      });
    }
  }

  for (let idx = 128; idx < TOTAL_FEATURE_DIM; idx++) {
    const contrib = (state.weights[idx] ?? 0) * (features[idx] ?? 0);
    if (Math.abs(contrib) > 0.005 && STRUCT_LABELS[idx]) {
      drivers.push({
        label: STRUCT_LABELS[idx],
        contribution: Number(contrib.toFixed(3)),
      });
    }
  }

  drivers.sort((a, b) => Math.abs(b.contribution) - Math.abs(a.contribution));
  return drivers.slice(0, 3);
}

export function rankCandidatesWithExploration(
  candidates: ScrapedCandidate[],
  state: ModelStateRecord,
  seenCategoryCounts: Record<string, number>,
  timeZone = 'Europe/Berlin'
): ScoredCandidate[] {
  const scored = candidates.map((candidate) => {
    const features = extractCandidateFeatures(candidate, timeZone);
    const { probability } = predictInterest(state, features);
    const catKey = (candidate.category || 'general').toLowerCase();
    const seenCount = seenCategoryCounts[catKey] ?? 0;
    // Light UCB-style exploration bonus so unfamiliar categories/venues still surface
    const explorationBonus = Number((0.12 / Math.sqrt(1 + seenCount)).toFixed(4));
    const rankScore = Number((probability + explorationBonus).toFixed(4));

    return {
      ...candidate,
      predicted_interest: Number(probability.toFixed(4)),
      exploration_bonus: explorationBonus,
      rank_score: rankScore,
      top_drivers: explainPrediction(state, features),
    };
  });

  scored.sort((a, b) => {
    if (b.rank_score !== a.rank_score) return b.rank_score - a.rank_score;
    return a.start_at.localeCompare(b.start_at);
  });
  return scored;
}

export function summarizeModelStats(state: ModelStateRecord): ModelStats {
  const namedWeights: Array<{ label: string; weight: number }> = [];

  for (let idx = 120; idx < 128; idx++) {
    namedWeights.push({
      label: SEMANTIC_CLUSTERS[idx - 120].label,
      weight: Number((state.weights[idx] ?? 0).toFixed(3)),
    });
  }
  for (let idx = 128; idx < TOTAL_FEATURE_DIM; idx++) {
    if (STRUCT_LABELS[idx] && idx !== 132 && idx !== 133) {
      namedWeights.push({
        label: STRUCT_LABELS[idx],
        weight: Number((state.weights[idx] ?? 0).toFixed(3)),
      });
    }
  }

  const topPositive = namedWeights
    .filter((w) => w.weight > 0.001)
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 5);
  const topNegative = namedWeights
    .filter((w) => w.weight < -0.001)
    .sort((a, b) => a.weight - b.weight)
    .slice(0, 5);

  return {
    id: state.id,
    training_samples: state.training_samples,
    positive_samples: state.positive_samples,
    negative_samples: state.negative_samples,
    last_loss: state.last_loss,
    feature_dim: state.feature_dim,
    l2_lambda: state.l2_lambda,
    learning_rate: state.learning_rate,
    updated_at: state.updated_at,
    top_positive_features: topPositive,
    top_negative_features: topNegative,
  };
}
