/**
 * Тестовый ESM-лоадер: подменяет `web-push` заглушкой, которая пишет вызовы
 * в JSONL-файл (WEB_PUSH_STUB_LOG) и умеет падать с заданным statusCode для
 * одного endpoint. Нужен, чтобы запускать scripts/send-push.mjs в дочернем
 * процессе без реальной сети и без реальных VAPID-ключей.
 */
import { register } from 'node:module';

const stubSource = [
  "import { appendFileSync } from 'node:fs';",
  'const log = process.env.WEB_PUSH_STUB_LOG;',
  "const write = (entry) => { if (log) appendFileSync(log, JSON.stringify(entry) + '\\n'); };",
  'export default {',
  '  setVapidDetails(subject, publicKey, privateKey) {',
  "    write({ type: 'vapid', subject, publicKey, privateKey });",
  '  },',
  '  async sendNotification(subscription, payload, options) {',
  "    write({ type: 'send', endpoint: subscription.endpoint, keys: subscription.keys, payload: JSON.parse(payload), options: options ?? null });",
  "    const failEndpoint = process.env.WEB_PUSH_STUB_FAIL_ENDPOINT || '';",
  '    const failStatus = Number(process.env.WEB_PUSH_STUB_FAIL_STATUS || 0);',
  '    if (failStatus && subscription.endpoint === failEndpoint) {',
  "      const err = new Error('stub push failure ' + failStatus);",
  '      err.statusCode = failStatus;',
  '      throw err;',
  '    }',
  '    return { statusCode: 201 };',
  '  },',
  '};',
].join('\n');

const stubUrl = 'data:text/javascript,' + encodeURIComponent(stubSource);
const hookSource = [
  'export async function resolve(specifier, context, nextResolve) {',
  "  if (specifier === 'web-push') return { url: " + JSON.stringify(stubUrl) + ', shortCircuit: true };',
  '  return nextResolve(specifier, context);',
  '}',
].join('\n');

register('data:text/javascript,' + encodeURIComponent(hookSource));