import { randomUUID } from 'node:crypto';
import type { CalendarEvent, EventTier, ScoredCandidate, SwipeDirection, SwipeRecord } from '../shared/types.ts';
import {
  createEvent,
  getCalendarById,
  getModelState,
  getSettings,
  listUnseenCandidates,
  mapCandidateRow,
  saveModelState,
  type SqliteDb,
} from './db.ts';
import {
  createInitialModelState,
  extractCandidateFeatures,
  predictInterest,
  rankCandidatesWithExploration,
  summarizeModelStats,
  trainIncrementalStep,
} from './model/preferenceModel.ts';

export function getSeenCategoryCounts(db: SqliteDb): Record<string, number> {
  const rows = db
    .prepare(
      `SELECT LOWER(category) as cat, COUNT(*) as cnt
       FROM scraped_candidates
       WHERE status != 'unseen' AND deleted_at IS NULL
       GROUP BY LOWER(category)`
    )
    .all() as Array<{ cat: string; cnt: number }>;

  const counts: Record<string, number> = {};
  for (const r of rows) {
    counts[r.cat || 'general'] = Number(r.cnt);
  }
  return counts;
}

export function getRankedSwipingDeck(db: SqliteDb): ScoredCandidate[] {
  const unseen = listUnseenCandidates(db);
  const modelState = getModelState(db);
  const settings = getSettings(db);
  const counts = getSeenCategoryCounts(db);
  return rankCandidatesWithExploration(unseen, modelState, counts, settings.briefing_timezone);
}

export function recordSwipe(
  db: SqliteDb,
  candidateId: string,
  direction: SwipeDirection,
  tierOverride?: EventTier,
  calendarIdOverride?: string
): {
  swipe: SwipeRecord;
  createdEvent: CalendarEvent | null;
  modelStats: ReturnType<typeof summarizeModelStats>;
} {
  const row = db
    .prepare('SELECT * FROM scraped_candidates WHERE id = ? AND deleted_at IS NULL')
    .get(candidateId) as Record<string, unknown> | undefined;

  if (!row) {
    throw new Error('Candidate event not found');
  }
  const candidate = mapCandidateRow(row);
  if (candidate.status !== 'unseen') {
    throw new Error(`Candidate already marked as ${candidate.status}`);
  }

  const targetCalendarId = calendarIdOverride?.trim() || 'default-personal';
  if (direction === 'right') {
    const targetCal = getCalendarById(db, targetCalendarId);
    if (!targetCal || targetCal.deleted_at) {
      throw new Error('Selected calendar does not exist');
    }
  }

  const settings = getSettings(db);
  const currentModel = getModelState(db);
  const features = extractCandidateFeatures(candidate, settings.briefing_timezone);
  const { probability } = predictInterest(currentModel, features);
  const label: 0 | 1 = direction === 'right' ? 1 : 0;
  const now = new Date().toISOString();
  const nextModel = trainIncrementalStep(currentModel, features, label, now);

  let createdEvent: CalendarEvent | null = null;
  const swipeId = randomUUID();

  db.exec('BEGIN');
  try {
    db.prepare('UPDATE scraped_candidates SET status = ?, updated_at = ? WHERE id = ?').run(
      direction === 'right' ? 'liked' : 'dismissed',
      now,
      candidate.id
    );

    if (direction === 'right') {
      createdEvent = createEvent(db, {
        calendar_id: targetCalendarId,
        title: candidate.title,
        description: candidate.description,
        start_at: candidate.start_at,
        end_at: candidate.end_at,
        venue: candidate.venue,
        city: candidate.city,
        url: candidate.url,
        image_url: candidate.image_url,
        source: candidate.source,
        category: candidate.category,
        tags: candidate.tags,
        price_eur: candidate.price_eur,
        tier: tierOverride ?? 'possibility',
        dedup_key: candidate.dedup_key,
      });
    }

    db.prepare(`
      INSERT INTO swipes (
        id, candidate_id, event_id, direction, label,
        predicted_score, created_at, updated_at, deleted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
    `).run(
      swipeId,
      candidate.id,
      createdEvent?.id ?? null,
      direction,
      label,
      Number(probability.toFixed(4)),
      now,
      now
    );

    saveModelState(db, nextModel);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return {
    swipe: {
      id: swipeId,
      candidate_id: candidate.id,
      event_id: createdEvent?.id ?? null,
      direction,
      label,
      predicted_score: Number(probability.toFixed(4)),
      created_at: now,
      updated_at: now,
      deleted_at: null,
    },
    createdEvent,
    modelStats: summarizeModelStats(nextModel),
  };
}

export function retrainModelFromSwipes(db: SqliteDb): ReturnType<typeof summarizeModelStats> {
  const settings = getSettings(db);
  const rows = db
    .prepare(`
      SELECT s.label, s.created_at, c.*
      FROM swipes s
      JOIN scraped_candidates c ON c.id = s.candidate_id
      WHERE s.deleted_at IS NULL AND c.deleted_at IS NULL
      ORDER BY s.created_at ASC
    `)
    .all() as Array<Record<string, unknown>>;

  let state = createInitialModelState();
  for (let epoch = 0; epoch < 3; epoch++) {
    for (const row of rows) {
      const candidate = mapCandidateRow(row);
      const features = extractCandidateFeatures(candidate, settings.briefing_timezone);
      const label = (Number(row.label) === 1 ? 1 : 0) as 0 | 1;
      state = trainIncrementalStep(state, features, label);
    }
  }
  // Keep exact sample count rather than epoch-multiplied count
  state.training_samples = rows.length;
  state.positive_samples = rows.filter((r) => Number(r.label) === 1).length;
  state.negative_samples = rows.filter((r) => Number(r.label) === 0).length;

  saveModelState(db, state);
  return summarizeModelStats(state);
}
