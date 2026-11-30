/** Content-neutral sampling and completion rules. Search hits are not attribution. */
export const TRIPLET_RATIOS = Object.freeze([
  Object.freeze([0.15, 0.5, 0.85]),
  Object.freeze([0.30, 0.65, 0.95]),
]);

export function tripletTimes(duration, round = 0) {
  if (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0
    || !Number.isInteger(round) || round < 0 || round >= TRIPLET_RATIOS.length) throw new Error('Invalid triplet duration/round');
  const all = TRIPLET_RATIOS.flat().map(ratio => Number((duration * ratio).toFixed(6)));
  if (new Set(all).size !== 6 || all.some(time => time <= 0 || time >= duration)) throw new Error('Video too short for distinct triplet timestamps');
  return all.slice(round * 3, round * 3 + 3);
}

export function assessTriplet(frames, requiredEngines) {
  if (!Array.isArray(frames) || frames.length !== 3 || ![0, 1, 2].every(slot => frames.some(frame => frame.frame_slot === slot))
    || !Array.isArray(requiredEngines) || !requiredEngines.length
    || new Set(requiredEngines).size !== requiredEngines.length
    || requiredEngines.some(engine => !['google_lens', 'yandex'].includes(engine))) throw new Error('Invalid triplet assessment');
  const observations = frames.map(frame => {
    const job = frame.job;
    const engines = Object.fromEntries(requiredEngines.map(engine => {
      const record = job?.engines?.[engine];
      const bound = job?.input?.sha256 === frame.sha256 && record?.input_sha256 === frame.sha256;
      const verified = bound && record?.query_ready === true && record?.full_frame_verified === true;
      const empty = verified && record?.status === 'query_complete_no_links' && Array.isArray(record.matches) && record.matches.length === 0;
      const positive = verified && record?.status === 'ready' && Array.isArray(record.matches) && record.matches.length > 0;
      return [engine, { status: record?.status || 'not_submitted', verified, empty, positive,
        match_count: Array.isArray(record?.matches) ? record.matches.length : 0 }];
    }));
    return { frame_slot: frame.frame_slot, sha256: frame.sha256, job_id: job?.id || null, engines };
  });
  const records = observations.flatMap(frame => Object.values(frame.engines));
  const hasResults = records.some(record => record.positive);
  const matches = frames.flatMap(frame => requiredEngines.flatMap(engine => {
    const value = frame.job?.engines?.[engine]?.matches;
    return Array.isArray(value) ? value : [];
  }));
  const hasCandidateLead = matches.some(match => {
    if (typeof match.scene_key === 'string' && match.scene_key.trim()
      || typeof match.work_key === 'string' && match.work_key.trim()
      || typeof match.publisher === 'string' && match.publisher.trim()
      || Array.isArray(match.public_credits) && match.public_credits.some(value => typeof value === 'string' && value.trim())) return true;
    const text = [match.title, match.result_text, match.snippet].filter(value => typeof value === 'string').join(' ');
    return /\b[a-z]{2,8}[-_ ]?\d{3,8}\b/i.test(text);
  });
  const complete = records.every(record => record.empty || record.positive);
  return { outcome: complete ? hasResults ? hasCandidateLead ? 'results_captured' : 'no_lead_results' : 'all_empty' : hasResults ? 'partial_results' : 'blocked',
    complete, has_results: hasResults, has_candidate_lead: hasCandidateLead, observations,
    interpretation: 'deferred', source_confirmed: false, performer_confirmed: false };
}
