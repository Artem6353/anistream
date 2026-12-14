/* Единая сводка automation-отчётов для GitHub Step Summary. */
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const SECRET_RE = /([?&](?:token|key|apikey|access_token|secret)=)[^&\s]+/gi;
const SECRET_JSON_RE = /("?(?:token|key|apikey|access_token|secret)"?\s*[:=]\s*"?)[^"',}\s]+/gi;
const BEARER_RE = /Bearer\s+[A-Za-z0-9._~+\/-]+/gi;
export const redact = (value) => String(value ?? '').replace(SECRET_RE, '$1[redacted]').replace(SECRET_JSON_RE, '$1[redacted]').replace(BEARER_RE, 'Bearer [redacted]');

const STATUS_ORDER = ['success', 'dry_run', 'no_work', 'partial', 'complete', 'interrupted', 'disabled', 'unavailable', 'failed', 'report_only'];

export function summarizeReport(report) {
  if (!report || typeof report !== 'object') {
    return { status: 'unknown', usefulWork: false, warnings: ['Отчёт не сформирован.'] };
  }
  const status = String(report.status ?? report.outcome ?? 'unknown');
  const warnings = [];
  const usefulWork =
    report.usefulWork ??
    (Number(report.savedEpisodes ?? 0) > 0 || Number(report.insertedEpisodes ?? 0) > 0 || Number(report.insertedRows ?? 0) > 0 || Number(report.written ?? 0) > 0);

  if (!STATUS_ORDER.includes(status)) warnings.push('Отчёт не содержит понятного статуса прогона (status=' + redact(status) + ').');
  if (status === 'disabled') warnings.push('Работа не выполнялась: обязательный провайдер/токен отключён.');
  else if (status === 'no_work') {
    const processed = Number(report.processed ?? report.processedEpisodes ?? 0);
    warnings.push('Полезной работы нет: записей не записано' + (processed > 0 ? ' (проверено ' + processed + ')' : '') + ' — это не success.');
  }
  else if (status === 'complete') warnings.push('Полезной работы нет: изменения не требовались (это не ошибка, но и не успешный sync).');
  else if (status === 'partial') warnings.push('Часть работы завершилась ошибкой; прогресс сохранён, нужен повторный запуск.');
  else if (status === 'failed' || status === 'error') warnings.push('Прогон завершился ошибкой.');
  else if (status === 'unavailable') warnings.push('Внешняя зависимость недоступна; запись не выполнялась.');
  else if (status === 'dry_run') warnings.push('Dry-run: изменения не записывались.');
  else if (status === 'interrupted') warnings.push('Прогон прерван; чекпоинт сохранён, нужен повторный запуск.');
  else if (status === 'report_only') warnings.push('Отчёт боевого прогона отсутствует: проверьте, что sync выполнился до coverage-шага.');
  if (status === 'success' && !usefulWork) warnings.push('Status=success, но полезная работа не подтверждена — не считайте это успехом.');
  if (report.checkpointError) warnings.push('Чекпоинт не прочитан: ' + redact(report.checkpointError));
  if (['partial', 'unverified', 'failed'].includes(report.persistence?.status)) {
    warnings.push('Сохранение источников не подтверждено (' + report.persistence.status + ').');
  }
  if (Number(report.providerErrors ?? 0) > 0) warnings.push('Ошибок провайдеров: ' + report.providerErrors + '.');
  if (Number(report.providerDisabled ?? 0) > 0) warnings.push('Провайдер отключён в ' + report.providerDisabled + ' проверках (не success).');
  if (report.provider?.rateLimited) warnings.push('Провайдер сообщил rate limit; часть запросов могла быть пропущена.');
  if (report.provider?.timedOut) warnings.push('Провайдер отвечал с таймаутом; часть запросов могла быть пропущена.');
  if (Number(report.provider?.errors ?? 0) > 0) warnings.push('Ошибок провайдера: ' + report.provider.errors + '.');
  if (Number(report.unmappedFound ?? 0) > 0) warnings.push('Найдено без anime_id (не сохранено): ' + report.unmappedFound + '.');
  if (Number(report.requestErrors ?? 0) > 0) warnings.push('Ошибок запросов Hydrate: ' + report.requestErrors + '.');
  if (Number(report.inventoryErrors ?? 0) > 0) warnings.push('Инвентарь покрытия неполон: ошибок ' + report.inventoryErrors + '.');
  if (report.checkpointReset) warnings.push('Чекпоинт был повреждён и сброшен — прогресс мог потеряться.');
  for (const warning of Array.isArray(report.providerWarnings) ? report.providerWarnings : []) {
    warnings.push('Провайдер/лимитер: ' + redact(warning));
  }
  const counts = report.providerStatusCounts ?? {};
  if (Number(counts.rate_limited ?? 0) > 0) warnings.push('Провайдеры ответили rate limit: ' + counts.rate_limited + ' проверок.');
  if (Number(counts.timeout ?? 0) > 0) warnings.push('Таймауты провайдеров: ' + counts.timeout + ' проверок.');
  if (Number(counts.unavailable ?? 0) > 0) warnings.push('Недоступные провайдеры: ' + counts.unavailable + ' проверок.');
  if (Number(counts.error ?? 0) > 0 && Number(report.providerErrors ?? 0) === 0) warnings.push('Ошибки провайдеров: ' + counts.error + ' проверок.');
  if (report.limited) warnings.push('Ограниченный прогон (--limit): обработана только часть дельты.');
  if (report.drift) warnings.push('Обнаружен drift: ' + redact(JSON.stringify(report.drift)));
  return { status: STATUS_ORDER.includes(status) ? status : 'unknown', usefulWork: Boolean(usefulWork), warnings };
}

function metricRows(report) {
  const keys = [
    'mode', 'cycle', 'status', 'usefulWork', 'planned', 'processed', 'succeeded', 'failed',
    'insertedRows', 'written', 'episodesFound', 'savedEpisodes', 'resolvedEpisodes',
    'unresolvedEpisodes', 'requestErrors', 'providerErrors', 'providerDisabled', 'noMatchChecks',
    'directSourcesFound', 'insertedEpisodes', 'alreadyExistsEpisodes', 'plannedEpisodes', 'processedEpisodes',
    'newRows', 'changedRows', 'unchangedRows', 'unmappedFound', 'inventoryErrors', 'limited', 'durationSeconds', 'elapsedSeconds', 'throughputEpsPerSec',
  ];
  const rows = [];
  for (const key of keys) {
    if (report[key] === undefined || report[key] === null || report[key] === '') continue;
    if (typeof report[key] === 'object') continue;
    rows.push([key, redact(report[key])]);
  }
  if (report.provider?.status) rows.push(['provider', report.provider.id + ': ' + report.provider.status]);
  if (report.persistence?.status) rows.push(['persistence', report.persistence.status]);
  if (report.providerStatusCounts) rows.push(['providerStatusCounts', JSON.stringify(report.providerStatusCounts)]);
  if (Array.isArray(report.providerWarnings) && report.providerWarnings.length) {
    rows.push(['providerWarnings', report.providerWarnings.map(redact).join('; ')]);
  }
  return rows;
}

function escapeMarkdownTableCell(value) {
  return String(value)
    .replace(/[\r\n]+/g, ' ')
    .replaceAll('\\', '\\\\')
    .replaceAll('|', '\\|');
}

export function renderMarkdown(report) {
  const summary = summarizeReport(report);
  const lines = ['## Automation summary', '', '| metric | value |', '|---|---|'];
  for (const [key, value] of metricRows(report)) lines.push('| ' + escapeMarkdownTableCell(key) + ' | ' + escapeMarkdownTableCell(value) + ' |');
  if (!metricRows(report).length) lines.push('| report | empty |');
  if (summary.warnings.length) {
    lines.push('', '### Warnings');
    for (const warning of summary.warnings) lines.push('- ' + redact(warning));
  }
  lines.push('');
  return lines.join('\n');
}

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    out[arg.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : '';
  }
  return out;
}

export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const file = args.file;
  if (!file) throw new Error('--file is required');
  let report = null;
  if (existsSync(file)) {
    try {
      report = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      report = { status: 'failed', checkpointError: 'invalid report JSON: ' + String(error) };
    }
  } else {
    report = { status: 'failed', checkpointError: 'report file not found: ' + file };
  }
  const summary = summarizeReport(report);
  for (const warning of summary.warnings) console.log('::warning::' + redact(warning));
  process.stdout.write(renderMarkdown(report));
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error('::error::' + redact(error instanceof Error ? error.message : String(error)));
    process.exit(1);
  }
}
