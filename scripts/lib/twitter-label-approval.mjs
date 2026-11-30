/**
 * Convert a workbench `correct` label into a pending archive-approval draft.
 *
 * This never writes the cloud and never marks an approval as approved. The
 * coordinator must still verify the official scene, credit and age evidence.
 */

const SHA1 = /^[A-Fa-f0-9]{40}$/;

export function buildApprovalDraft({ label, task, result, runId, now = new Date().toISOString() }) {
  const checks = [];
  const add = (name, ok, detail = '') => checks.push({ name, ok: Boolean(ok), detail });
  const taskId = label?.task_id || result?.task_id || task?.task_id || null;
  const sceneId = label?.judged_scene_id || label?.scene_id || null;
  const candidate = (result?.candidates || []).find(row => row.scene_id === sceneId)
    || (result?.best?.scene_id === sceneId ? result.best : null);
  const fileId = task?.members?.[0]?.file_id || label?.file_id || null;
  const sha1 = String(task?.sha1 || label?.sha1 || '').toUpperCase();

  add('label_correct', label?.label === 'correct', label?.label || 'missing');
  add('scene_present', Boolean(sceneId), sceneId || 'missing');
  add('task_present', Boolean(task), taskId || 'missing');
  add('candidate_present', Boolean(candidate), candidate?.scene_id || 'missing');
  add('task_not_archived', Boolean(task) && !['archived', 'complete'].includes(task.status), task?.status || 'missing');
  add('sha1_present', SHA1.test(sha1), sha1 || 'missing');
  add('file_id_present', Boolean(fileId), fileId || 'missing');
  add('age_authorization_evidence', false, 'coordinator_review_required');
  const hardChecks = checks.filter(check => check.name !== 'age_authorization_evidence');
  const status = hardChecks.every(check => check.ok) ? 'pending' : 'rejected';

  return {
    schema_version: 1,
    task_id: taskId,
    status,
    source: 'twitter-match-workbench',
    run_id: runId || null,
    reviewed_at_utc: label?.updated_at_utc || label?.labeled_at_utc || now,
    label_ref: taskId ? `data/twitter-match/labels/${taskId}.json` : null,
    label: {
      label: label?.label || null,
      scene_id: label?.scene_id || null,
      judged_scene_id: label?.judged_scene_id || label?.scene_id || null,
      auto_scene_id: label?.auto_scene_id || null,
      auto_decision: label?.auto_decision || null,
      label_scope: label?.label_scope || null,
      task_revision: label?.task_revision ?? null,
    },
    candidate_id: sceneId,
    scene_id: sceneId,
    candidate_url: candidate?.url || label?.candidate_url || null,
    candidate_title: candidate?.title || label?.candidate_title || null,
    sha1: SHA1.test(sha1) ? sha1 : null,
    file_id: fileId,
    target_frame_refs: (result?.frames || []).slice(0, 6),
    candidate_image_refs: (candidate?.previews || []).slice(0, 9),
    checks,
    cloud_writes: 0,
    archive_approval_written: false,
    note: 'Draft only. Coordinator must verify official scene, credit, age/authorization and task blocker before any archive.',
  };
}
