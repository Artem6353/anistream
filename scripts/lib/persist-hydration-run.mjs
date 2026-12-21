import { existsSync, readFileSync } from 'node:fs';
import { assertStagingSupabase, checkHydrationSchema, upsertHydrationRun } from './supabase-hydration-store.mjs';

const phase = process.argv[2];
if (!['start', 'finish'].includes(phase)) {
  console.error('Usage: node scripts/lib/persist-hydration-run.mjs start|finish');
  process.exit(2);
}
function readReport() {
  const file = '.cache/hydrate-report.json';
  if (!existsSync(file)) return null;
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    return value && typeof value === 'object' ? value : null;
  } catch { return null; }
}
const githubRunId = String(process.env.GITHUB_RUN_ID || 'local');
const attempt = Math.max(1, Number(process.env.GITHUB_RUN_ATTEMPT) || 1);
const runKey = githubRunId + ':' + attempt;
const repository = String(process.env.GITHUB_REPOSITORY || 'unknown');
const runUrl = process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY
  ? process.env.GITHUB_SERVER_URL + '/' + process.env.GITHUB_REPOSITORY + '/actions/runs/' + githubRunId
  : null;

try {
  assertStagingSupabase();
  await checkHydrationSchema();
  const now = new Date().toISOString();
  if (phase === 'start') {
    await upsertHydrationRun({
      run_key: runKey,
      github_run_id: githubRunId,
      github_run_attempt: attempt,
      workflow: 'hydrate',
      mode: String(process.env.HYDRATE_MODE || 'gaps'),
      status: 'running',
      started_at: now,
      finished_at: null,
      git_sha: process.env.GITHUB_SHA || null,
      repository,
      run_url: runUrl,
      summary: {
        event_name: process.env.GITHUB_EVENT_NAME || null,
        ref: process.env.GITHUB_REF_NAME || null,
        inventory_source: process.env.HYDRATE_INVENTORY_SOURCE || 'db',
      },
      error_message: null,
    });
    console.log('Supabase run opened: ' + runKey + ' (staging lbuqkcwlvqfyfzwgokdu).');
  } else {
    const report = readReport();
    const stepOutcome = String(process.env.HYDRATE_STEP_OUTCOME || 'unknown');
    const status = report?.status || (stepOutcome === 'success' ? 'completed_without_report' : 'failed');
    const errors = [];
    if (!report) errors.push('Hydrate report was not created.');
    if (stepOutcome !== 'success') errors.push('GitHub hydrate step outcome: ' + stepOutcome);
    if (report?.persistence?.status && !['verified', 'skipped'].includes(report.persistence.status)) {
      errors.push('Source persistence: ' + report.persistence.status);
    }
    if (Number(report?.providerStateWriteErrors || 0) > 0) errors.push('Provider state writes failed: ' + report.providerStateWriteErrors);
    await upsertHydrationRun({
      run_key: runKey,
      github_run_id: githubRunId,
      github_run_attempt: attempt,
      workflow: 'hydrate',
      mode: String(report?.mode || process.env.HYDRATE_MODE || 'gaps'),
      status,
      finished_at: now,
      updated_at: now,
      git_sha: process.env.GITHUB_SHA || null,
      repository,
      run_url: runUrl,
      summary: report || {},
      error_message: errors.length ? errors.join(' ').slice(0, 1000) : null,
    });
    console.log('Supabase run finalized: ' + runKey + ' status=' + status + '.');
  }
} catch (error) {
  console.error('Hydration run persistence failed: ' + (error instanceof Error ? error.message : String(error)));
  process.exit(1);
}
