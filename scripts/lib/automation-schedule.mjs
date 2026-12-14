import { pathToFileURL } from 'node:url';

/*
 * Логическое расписание GitHub Actions → режим и идентификатор цикла.
 *
 * Почему это отдельный модуль: GitHub может запустить cron-job с задержкой в
 * несколько часов. Определять режим по `date -u +%-H` на раннере нельзя —
 * запущенный в 07:10 полный проход в 03:40 будет ошибочно принят за ongoing.
 * Единственный надёжный источник — `github.event.schedule` (сама cron-строка).
 *
 * Cycle key привязан к последнему НАСТУПИВШЕМУ слоту расписания до createdAt,
 * а не к времени старта раннера. Поэтому опоздавший запуск продолжает свой
 * логический цикл, а не начинает чужой.
 */

export const WORKFLOW_SCHEDULES = Object.freeze({
  'sync-episodes': Object.freeze({
    modes: Object.freeze({ '15 */6 * * *': 'ongoing', '40 3 * * *': 'full' }),
    dispatchDefault: 'ongoing',
    dispatchModes: Object.freeze(['ongoing', 'full']),
  }),
  'sync-sources': Object.freeze({
    modes: Object.freeze({ '35 */6 * * *': 'title', '30 2 * * 0': 'bulk' }),
    dispatchDefault: 'title',
    dispatchModes: Object.freeze(['bulk', 'title']),
  }),
});

function parseField(raw, min, max) {
  const value = String(raw ?? '').trim();
  if (!value) throw new Error('empty cron field');
  const out = new Set();
  for (const part of value.split(',')) {
    const [rangePart, stepPart] = part.split('/');
    const step = stepPart === undefined ? 1 : Number(stepPart);
    if (!Number.isInteger(step) || step < 1) throw new Error('invalid cron step: ' + part);
    let start;
    let end;
    if (rangePart === '*') {
      start = min;
      end = max;
    } else if (rangePart.includes('-')) {
      const [a, b] = rangePart.split('-').map(Number);
      start = a;
      end = b;
    } else {
      start = Number(rangePart);
      end = stepPart === undefined ? start : max;
    }
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max || start > end) {
      throw new Error('invalid cron range: ' + part);
    }
    for (let n = start; n <= end; n += step) out.add(n);
  }
  return out;
}

export function parseCron(expression) {
  const fields = String(expression ?? '').trim().split(/\s+/);
  if (fields.length !== 5) throw new Error('cron must have 5 fields: ' + expression);
  const [minute, hour, dom, month, dow] = fields;
  const dowNormalized = dow === '7' ? '0' : dow;
  return {
    minute: parseField(minute, 0, 59),
    hour: parseField(hour, 0, 23),
    dom: parseField(dom, 1, 31),
    month: parseField(month, 1, 12),
    dow: parseField(dowNormalized, 0, 6),
    domRestricted: dom !== '*',
    dowRestricted: dow !== '*' && dow !== '?',
  };
}

/** Совпадает ли UTC-минута с cron-выражением (5 полей, без секунд). */
export function cronMatches(expression, date) {
  const cron = typeof expression === 'string' ? parseCron(expression) : expression;
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return false;
  if (!cron.minute.has(date.getUTCMinutes()) || !cron.hour.has(date.getUTCHours())) return false;
  if (!cron.month.has(date.getUTCMonth() + 1)) return false;
  const domOk = cron.dom.has(date.getUTCDate());
  const dowOk = cron.dow.has(date.getUTCDay());
  if (cron.domRestricted && cron.dowRestricted) return domOk || dowOk;
  if (cron.domRestricted) return domOk;
  if (cron.dowRestricted) return dowOk;
  return true;
}

/** Последний слот расписания, наступивший не позже `at` (UTC). */
export function latestCronOccurrence(expression, at) {
  const end = at instanceof Date ? new Date(at.getTime()) : new Date(at);
  if (Number.isNaN(end.getTime())) throw new Error('invalid createdAt');
  end.setUTCSeconds(0, 0);
  const cron = parseCron(expression);
  /* 9 суток покрывают недельный cron и запас на задержку GitHub. */
  for (let i = 0; i < 9 * 24 * 60; i++) {
    const candidate = new Date(end.getTime() - i * 60_000);
    if (cronMatches(cron, candidate)) return candidate;
  }
  throw new Error('no cron occurrence within 9 days: ' + expression);
}

export function resolveRunContext({
  workflow,
  eventName,
  schedule = '',
  dispatchMode = '',
  createdAt,
  runId = '',
} = {}) {
  const spec = WORKFLOW_SCHEDULES[workflow];
  if (!spec) throw new Error('unknown workflow: ' + workflow);
  const at = createdAt ? new Date(createdAt) : new Date();
  if (Number.isNaN(at.getTime())) throw new Error('invalid createdAt: ' + createdAt);
  const event = eventName || 'workflow_dispatch';

  if (event === 'workflow_dispatch') {
    const mode = dispatchMode || spec.dispatchDefault;
    if (!spec.dispatchModes.includes(mode)) throw new Error('unsupported dispatch mode: ' + mode);
    return {
      workflow,
      event,
      mode,
      schedule: '',
      scheduledAt: null,
      cycle: runId ? 'dispatch:' + runId : 'dispatch:' + at.toISOString(),
    };
  }

  if (event === 'schedule') {
    const mode = spec.modes[schedule];
    if (!mode) throw new Error('unknown schedule for ' + workflow + ': ' + schedule);
    const scheduledAt = latestCronOccurrence(schedule, at);
    return {
      workflow,
      event,
      mode,
      schedule,
      scheduledAt,
      cycle: mode + ':' + scheduledAt.toISOString(),
    };
  }

  throw new Error('unsupported event for automated run: ' + event);
}

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    out[key] = next && !next.startsWith('--') ? next : '';
    if (out[key]) i++;
  }
  return out;
}

export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const workflow = args.workflow;
  if (!workflow) throw new Error('--workflow is required');
  const ctx = resolveRunContext({
    workflow,
    eventName: args.event || process.env.GITHUB_EVENT_NAME || 'workflow_dispatch',
    schedule: args.schedule || process.env.SCHEDULE || '',
    dispatchMode: args['dispatch-mode'] || process.env.DISPATCH_MODE || '',
    createdAt: args['created-at'] || process.env.CREATED_AT || new Date().toISOString(),
    runId: args['run-id'] || process.env.GITHUB_RUN_ID || '',
  });
  process.stdout.write(
    'mode=' + ctx.mode + '\n' +
    'cycle=' + ctx.cycle + '\n' +
    'scheduled_at=' + (ctx.scheduledAt ? ctx.scheduledAt.toISOString() : '') + '\n',
  );
  return ctx;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error('::error::' + (error instanceof Error ? error.message : String(error)));
    process.exit(1);
  }
}
