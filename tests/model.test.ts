import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createInitialModelState,
  extractCandidateFeatures,
  predictInterest,
  rankCandidatesWithExploration,
  trainIncrementalStep,
} from '../src/server/model/preferenceModel.ts';
import type { ScrapedCandidate } from '../src/shared/types.ts';

function makeCandidate(overrides: Partial<ScrapedCandidate>): ScrapedCandidate {
  const now = new Date().toISOString();
  return {
    id: overrides.id ?? 'c1',
    dedup_key: overrides.dedup_key ?? 'k1',
    source: overrides.source ?? 'rausgegangen',
    external_id: 'ext',
    title: overrides.title ?? 'Acoustic Indie Concert',
    description: overrides.description ?? 'Live band session',
    start_at: overrides.start_at ?? '2026-12-05T20:00:00+01:00',
    end_at: null,
    venue: overrides.venue ?? 'Silent Green',
    city: 'Berlin',
    url: '',
    image_url: '',
    category: overrides.category ?? 'music',
    tags: overrides.tags ?? ['live', 'indie', 'concert'],
    price_eur: overrides.price_eur !== undefined ? overrides.price_eur : 0,
    status: 'unseen',
    created_at: now,
    updated_at: now,
    deleted_at: null,
  };
}

test('Option C logistic model learns from swipes and balances exploration', () => {
  let state = createInitialModelState();

  const likedCandidate = makeCandidate({
    id: 'indie-free',
    dedup_key: 'k-indie',
    title: 'Free Acoustic Indie Night',
    description: 'Live guitar indie band concert in a cozy loft.',
    category: 'music',
    tags: ['indie', 'live', 'concert'],
    price_eur: 0,
    start_at: '2026-12-05T19:30:00+01:00',
  });

  const dislikedCandidate = makeCandidate({
    id: 'late-club',
    dedup_key: 'k-club',
    title: 'Hard Techno Rave Until Noon',
    description: 'Late night club DJ set with heavy industrial bass.',
    category: 'club',
    tags: ['techno', 'dj', 'rave'],
    price_eur: 40,
    start_at: '2026-12-06T02:00:00+01:00',
    source: 'wasgehtapp',
  });

  const likedFeat = extractCandidateFeatures(likedCandidate);
  const dislikedFeat = extractCandidateFeatures(dislikedCandidate);

  // Train 5 incremental positive/negative swipes
  for (let i = 0; i < 5; i++) {
    state = trainIncrementalStep(state, likedFeat, 1);
    state = trainIncrementalStep(state, dislikedFeat, 0);
  }

  const pLike = predictInterest(state, likedFeat).probability;
  const pDislike = predictInterest(state, dislikedFeat).probability;

  assert.ok(pLike > 0.7, `Expected liked probability > 0.7, got ${pLike}`);
  assert.ok(pDislike < 0.3, `Expected disliked probability < 0.3, got ${pDislike}`);
  assert.equal(state.training_samples, 10);

  // Exploration bonus surfaces unfamiliar category over equally likely saturated category
  const musicA = makeCandidate({ id: 'music-a', dedup_key: 'ma', category: 'music' });
  const artB = makeCandidate({
    id: 'art-b',
    dedup_key: 'ab',
    title: 'Contemporary Sculpture Walk',
    description: 'Gallery exhibition tour',
    category: 'art',
    tags: ['art', 'gallery'],
  });
  const freshModel = createInitialModelState();
  const ranked = rankCandidatesWithExploration([musicA, artB], freshModel, { music: 25, art: 0 });
  assert.equal(ranked[0].id, 'art-b');
  assert.ok(ranked[0].exploration_bonus > ranked[1].exploration_bonus);
});
