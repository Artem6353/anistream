#!/usr/bin/env node
/**
 * AniNova Comics operator CLI (spec 7.1–7.4).
 *
 * Works ONLY with an operator JWT (COMICS_OPERATOR_ACCESS_TOKEN or
 * --token-file). The service_role key is never used here. Reviewer/publisher
 * decisions live in /admin/comics, not in the CLI.
 *
 * Usage:
 *   node scripts/comics/cli.mjs stage --manifest <file>
 *   node scripts/comics/cli.mjs plan --import <id>
 *   node scripts/comics/cli.mjs submit --import <id>
 *   node scripts/comics/cli.mjs request-verification --import <id> --chapter <key>
 *   node scripts/comics/cli.mjs upload --import <id> [--chapter <key>] [--pages <dir>]
 *   node scripts/comics/cli.mjs verify --verification <id> [--import <id>] [--base-url <url>]
 *   node scripts/comics/cli.mjs register-text --import <id> --chapter <key> --file <path> [--format markdown|plain]
 *   node scripts/comics/cli.mjs status --import <id>
 *
 * Environment:
 *   COMICS_OPERATOR_ACCESS_TOKEN   operator JWT (or --token-file <path>)
 *   NEXT_PUBLIC_SUPABASE_URL       (or SUPABASE_URL)
 *   NEXT_PUBLIC_SUPABASE_ANON_KEY  (or SUPABASE_ANON_KEY)
 *   ANINOVA_BASE_URL               app URL for verify (default http://localhost:3000)
 *   COMICS_STATE_DIR               state directory (default .comics-state in cwd)
 *
 * Page files for `upload` are read from `<pages-dir>/<chapter_key>/<page_number>.<format>`
 * where <pages-dir> is --pages, or the directory containing the staged manifest.
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import {
  BUCKET,
  CliError,
  MAX_PAGE_BYTES,
  MAX_TEXT_BYTES,
  RpcCallError,
  STATE_DIR,
  buildUploadPlan,
  callVerify,
  canonicalJson,
  createRpcClient,
  findChapter,
  formatError,
  loadState,
  normalizeText,
  parseArgs,
  resolveRequest,
  saveState,
  sha256Hex,
  summarizeImport,
  uploadObject,
  validateManifest,
  validateNormalizedText,
} from './lib.mjs';

const USAGE = `AniNova Comics CLI

  stage --manifest <file>
  plan --import <id>
  submit --import <id>
  request-verification --import <id> --chapter <key>
  upload --import <id> [--chapter <key>] [--pages <dir>]
  verify --verification <id> [--import <id>] [--base-url <url>]
  register-text --import <id> --chapter <key> --file <path> [--format markdown|plain]
  status --import <id>

Common flags: --token-file <path> (or COMICS_OPERATOR_ACCESS_TOKEN), --request-key <key>.
State: .comics-state/<import_id>.json (override with COMICS_STATE_DIR).`;

function readToken(flags, env) {
  if (typeof flags['token-file'] === 'string') {
    const p = flags['token-file'];
    try {
      return fs.readFileSync(p, 'utf8').trim();
    } catch (e) {
      throw new CliError(`cannot read token file: ${e instanceof Error ? e.message : String(e)}`, 2);
    }
  }
  return String(env.COMICS_OPERATOR_ACCESS_TOKEN ?? '').trim();
}

function readConfig(flags, env) {
  const url = String(env.NEXT_PUBLIC_SUPABASE_URL ?? env.SUPABASE_URL ?? '').trim();
  const anonKey = String(
    env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? env.SUPABASE_ANON_KEY ?? env.NEXT_PUBLIC_SUPABASE_URL_ANON_KEY ?? '',
  ).trim();
  const token = readToken(flags, env);
  return { url, anonKey, token };
}

function requireFlag(flags, name, usage) {
  const v = flags[name];
  if (typeof v !== 'string' || v.length === 0) throw new CliError(`missing --${name} (${usage})`, 2);
  return v;
}

function applyViewToState(state, view) {
  const chapters = Array.isArray(view?.chapters) ? view.chapters : [];
  state.chapters = {};
  for (const c of chapters) {
    if (c && typeof c.chapter_key === 'string') {
      state.chapters[c.chapter_key] = {
        chapter_id: c.chapter_id ?? null,
        content_kind: c.content_kind ?? null,
      };
    }
  }
  if (view?.import?.id) state.import_id = view.import.id;
  if (view?.work?.id) state.work_id = view.work.id;
}

function decodeUtf8Strict(bytes, what) {
  try {
    /* ignoreBOM: keep a leading U+FEFF so the original text is sent as-is
       (the manifest path strips it explicitly, the DB normalizes text). */
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new CliError(`${what} is not valid UTF-8`, 2);
  }
}

export async function run(argv, io = {}) {
  const env = io.env ?? process.env;
  const cwd = io.cwd ?? process.cwd();
  const out = io.stdout ?? ((line) => console.log(line));
  const err = io.stderr ?? ((line) => console.error(line));
  const fetchImpl = io.fetchImpl ?? fetch;

  const { command, flags } = parseArgs(argv);
  if (!command || command === 'help' || command === '--help' || flags.help) {
    out(USAGE);
    return 0;
  }

  const stateDir = path.isAbsolute(String(env.COMICS_STATE_DIR ?? ''))
    ? String(env.COMICS_STATE_DIR)
    : path.join(cwd, String(env.COMICS_STATE_DIR ?? STATE_DIR));

  let cfg = null;
  let client = null;
  const api = () => {
    if (!client) {
      cfg = cfg ?? readConfig(flags, env);
      client = createRpcClient({ url: cfg.url, anonKey: cfg.anonKey, token: cfg.token, fetchImpl });
    }
    return client;
  };

  try {
    switch (command) {
      case 'stage': {
        const manifestArg = requireFlag(flags, 'manifest', 'stage --manifest <file>');
        const manifestPath = path.resolve(cwd, manifestArg);
        let raw;
        try {
          raw = fs.readFileSync(manifestPath);
        } catch (e) {
          throw new CliError(`cannot read manifest: ${e instanceof Error ? e.message : String(e)}`, 2);
        }
        const text = decodeUtf8Strict(raw, 'manifest').replace(/^\uFEFF/, '');
        let manifest;
        try {
          manifest = JSON.parse(text);
        } catch (e) {
          throw new CliError(`manifest is not valid JSON: ${e instanceof Error ? e.message : String(e)}`, 2);
        }
        const issues = validateManifest(manifest);
        if (issues.length > 0) {
          for (const issue of issues) err(`MANIFEST_INVALID ${issue.path}: ${issue.message}`);
          return 2;
        }
        const canonical = canonicalJson(manifest);
        const manifestHash = sha256Hex(canonical);
        const stageIndex = loadState(fs, stateDir, '_stage');
        const req = resolveRequest(stageIndex, 'stage', manifestHash, flags['request-key']);
        saveState(fs, stateDir, '_stage', stageIndex);

        const result = await api().rpc('comic_stage_import', { p_manifest: manifest, p_request_key: req.key });
        if (!result || typeof result.import_id !== 'string') throw new CliError('unexpected comic_stage_import response', 1);
        const importId = result.import_id;
        stageIndex.last_import_id = importId;
        stageIndex.last_work_id = result.work_id ?? null;
        saveState(fs, stateDir, '_stage', stageIndex);

        const state = loadState(fs, stateDir, importId);
        state.import_id = importId;
        state.work_id = result.work_id ?? null;
        state.manifest_path = manifestPath;
        state.canonical_sha256 = manifestHash;
        state.text_chapters = {};
        for (const ch of Array.isArray(manifest.chapters) ? manifest.chapters : []) {
          if (ch && ch.content_kind === 'text' && ch.text) {
            state.text_chapters[ch.chapter_key] = { format: ch.text.format, sha256: ch.text.sha256 };
          }
        }
        state.requests = state.requests ?? {};
        state.requests['stage'] = { key: req.key, hash: manifestHash };
        saveState(fs, stateDir, importId, state);

        out(`import_id: ${importId}`);
        out(`work_id: ${result.work_id}`);
        out(`status: ${result.status ?? 'staged'}`);
        out(`request_key: ${req.key}`);
        out(`deduped: ${result.deduped === true}`);
        return 0;
      }

      case 'plan': {
        const importId = requireFlag(flags, 'import', 'plan --import <id>');
        const view = await api().rpc('comic_import_view', { p_import_id: importId });
        const state = loadState(fs, stateDir, importId);
        applyViewToState(state, view);
        saveState(fs, stateDir, importId, state);
        const groups = buildUploadPlan(view, typeof flags.chapter === 'string' ? flags.chapter : null);
        if (groups.length === 0) {
          out('no pages in this import (text-only chapters are registered with register-text)');
          return 0;
        }
        for (const g of groups) {
          const ver = g.verification ? `${g.verification.status}${g.verification.id ? ` (${g.verification.id})` : ''}` : 'none';
          out(`chapter ${g.chapter_key} -> ${g.chapter_id} [verification: ${ver}, registered: ${g.content_registered === true}]`);
          for (const p of g.pages) {
            out(`  page ${p.page_number}: ${p.storage_path} (${p.format}, ${p.byte_size} bytes)`);
          }
        }
        return 0;
      }

      case 'submit': {
        const importId = requireFlag(flags, 'import', 'submit --import <id>');
        const state = loadState(fs, stateDir, importId);
        applyViewToState(state, await api().rpc('comic_import_view', { p_import_id: importId }));
        const bodyHash = sha256Hex(canonicalJson({ p_import_id: importId }));
        const req = resolveRequest(state, 'submit', bodyHash, flags['request-key']);
        saveState(fs, stateDir, importId, state);
        const result = await api().rpc('comic_submit_import', { p_import_id: importId, p_request_key: req.key });
        out(`status: ${result?.status ?? 'submitted'}`);
        if (result?.submitted_at) out(`submitted_at: ${result.submitted_at}`);
        out(`request_key: ${req.key}`);
        out(`deduped: ${result?.deduped === true}`);
        return 0;
      }

      case 'request-verification': {
        const importId = requireFlag(flags, 'import', 'request-verification --import <id> --chapter <key>');
        const chapterKey = requireFlag(flags, 'chapter', 'request-verification --import <id> --chapter <key>');
        const view = await api().rpc('comic_import_view', { p_import_id: importId });
        const state = loadState(fs, stateDir, importId);
        applyViewToState(state, view);
        saveState(fs, stateDir, importId, state);
        const ch = findChapter(view, chapterKey);
        if (!ch || !ch.chapter_id) throw new CliError(`chapter "${chapterKey}" not found in import ${importId}`, 2);
        /* The same pending/rejected context reuses the key on retry; a new
         * verification state (e.g. after rejection) produces a fresh key. */
        const context = canonicalJson({
          p_chapter_id: ch.chapter_id,
          prev_verification_id: ch.verification?.id ?? null,
          prev_verification_status: ch.verification?.status ?? null,
        });
        const bodyHash = sha256Hex(context);
        const req = resolveRequest(state, `request-verification:${ch.chapter_id}`, bodyHash, flags['request-key']);
        saveState(fs, stateDir, importId, state);
        const result = await api().rpc('comic_request_page_verification', {
          p_chapter_id: ch.chapter_id,
          p_request_key: req.key,
        });
        const verificationId = result?.verification_request_id ?? null;
        state.last_verification = {
          id: verificationId,
          chapter_key: chapterKey,
          chapter_id: ch.chapter_id,
          request_key: req.key,
        };
        saveState(fs, stateDir, importId, state);
        out(`verification_request_id: ${verificationId}`);
        out(`chapter_id: ${ch.chapter_id}`);
        out(`status: ${result?.status ?? 'pending'}`);
        out(`reused: ${result?.reused === true}`);
        out(`request_key: ${req.key}`);
        out(`deduped: ${result?.deduped === true}`);
        if (verificationId) out(`next: node scripts/comics/cli.mjs verify --verification ${verificationId}`);
        return 0;
      }

      case 'upload': {
        const importId = requireFlag(flags, 'import', 'upload --import <id> [--chapter <key>]');
        const onlyChapter = typeof flags.chapter === 'string' ? flags.chapter : null;
        const view = await api().rpc('comic_import_view', { p_import_id: importId });
        const state = loadState(fs, stateDir, importId);
        applyViewToState(state, view);
        saveState(fs, stateDir, importId, state);
        const groups = buildUploadPlan(view, onlyChapter);
        if (groups.length === 0) {
          out('nothing to upload (no pages in this import)');
          return 0;
        }
        const pagesDir =
          typeof flags.pages === 'string'
            ? path.resolve(cwd, flags.pages)
            : path.dirname(typeof state.manifest_path === 'string' ? state.manifest_path : path.resolve(cwd, 'manifest.json'));
        const c = cfg ?? readConfig(flags, env);
        if (!c.url || !c.anonKey || !c.token) throw new CliError('Supabase URL, anon key and operator token are required', 2);
        let failed = false;
        let uploaded = 0;
        let skipped = 0;
        for (const g of groups) {
          if (g.content_registered === true) {
            out(`chapter ${g.chapter_key}: content already registered — nothing to upload`);
            continue;
          }
          const ver = g.verification;
          if (!ver || ver.status !== 'pending' || !ver.id) {
            err(`chapter ${g.chapter_key}: no pending verification request — run request-verification first`);
            failed = true;
            continue;
          }
          out(`chapter ${g.chapter_key}: uploading ${g.pages.length} page(s) for verification ${ver.id}`);
          for (const p of g.pages) {
            const file = path.join(pagesDir, g.chapter_key, `${p.page_number}.${p.format}`);
            if (!fs.existsSync(file)) {
              err(`missing page file: ${file}`);
              failed = true;
              continue;
            }
            const bytes = fs.readFileSync(file);
            if (bytes.length > MAX_PAGE_BYTES) {
              err(`page ${g.chapter_key}/${p.page_number}: file is ${bytes.length} bytes (max ${MAX_PAGE_BYTES})`);
              failed = true;
              continue;
            }
            if (bytes.length !== p.byte_size || sha256Hex(bytes) !== p.sha256) {
              err(
                `page ${g.chapter_key}/${p.page_number}: local file does not match manifest (size ${bytes.length}/${p.byte_size}, sha256 ${sha256Hex(bytes).slice(0, 12)}…/${String(p.sha256).slice(0, 12)}…)`,
              );
              failed = true;
              continue;
            }
            try {
              const r = await uploadObject({
                url: c.url,
                anonKey: c.anonKey,
                token: c.token,
                bucket: BUCKET,
                objectName: p.storage_path,
                bytes,
                format: p.format,
                fetchImpl,
              });
              uploaded += 1;
              out(`uploaded [${r.method}]: ${p.storage_path} (${bytes.length} bytes)`);
            } catch (e) {
              if (e instanceof CliError && e.httpStatus === 409) {
                skipped += 1;
                out(`already present: ${p.storage_path}`);
              } else {
                err(`upload failed: ${p.storage_path}: ${e instanceof Error ? e.message : String(e)}`);
                failed = true;
              }
            }
          }
        }
        out(`upload summary: ${uploaded} uploaded, ${skipped} already present, failed=${failed}`);
        if (!failed) out(`next: node scripts/comics/cli.mjs verify --verification <verification_id>`);
        return failed ? 1 : 0;
      }

      case 'verify': {
        const verificationId = requireFlag(flags, 'verification', 'verify --verification <id>');
        const c = cfg ?? readConfig(flags, env);
        if (!c.token) throw new CliError('operator access token is required (COMICS_OPERATOR_ACCESS_TOKEN or --token-file)', 2);
        const baseUrl = String(flags['base-url'] ?? env.ANINOVA_BASE_URL ?? 'http://localhost:3000');
        const result = await callVerify({ baseUrl, token: c.token, verificationId, fetchImpl });
        if (typeof flags.import === 'string') {
          const state = loadState(fs, stateDir, flags.import);
          state.last_verification_result = {
            verification_id: verificationId,
            status: result?.status ?? null,
            code: result?.code ?? null,
            at: new Date().toISOString(),
          };
          saveState(fs, stateDir, flags.import, state);
        }
        out(`status: ${result?.status}`);
        out(`verification_id: ${result?.verification_id ?? verificationId}`);
        out(`chapter_id: ${result?.chapter_id ?? ''}`);
        if (typeof result?.page_count === 'number') out(`page_count: ${result.page_count}`);
        if (typeof result?.mismatches === 'number') out(`mismatches: ${result.mismatches}`);
        if (result?.code) out(`code: ${result.code}`);
        return result?.status === 'confirmed' ? 0 : 1;
      }

      case 'register-text': {
        const importId = requireFlag(flags, 'import', 'register-text --import <id> --chapter <key> --file <path>');
        const chapterKey = requireFlag(flags, 'chapter', 'register-text --import <id> --chapter <key> --file <path>');
        const fileArg = requireFlag(flags, 'file', 'register-text --import <id> --chapter <key> --file <path>');
        const filePath = path.resolve(cwd, fileArg);
        let raw;
        try {
          raw = fs.readFileSync(filePath);
        } catch (e) {
          throw new CliError(`cannot read text file: ${e instanceof Error ? e.message : String(e)}`, 2);
        }
        if (raw.length > MAX_TEXT_BYTES) throw new CliError(`text file is ${raw.length} bytes (max ${MAX_TEXT_BYTES})`, 2);
        const text = decodeUtf8Strict(raw, 'text file');

        const view = await api().rpc('comic_import_view', { p_import_id: importId });
        const state = loadState(fs, stateDir, importId);
        applyViewToState(state, view);
        saveState(fs, stateDir, importId, state);
        const ch = findChapter(view, chapterKey);
        if (!ch || !ch.chapter_id) throw new CliError(`chapter "${chapterKey}" not found in import ${importId}`, 2);
        if (ch.content_kind !== 'text') {
          throw new CliError(`chapter "${chapterKey}" is not a text chapter (content_kind=${ch.content_kind})`, 2);
        }
        const descriptor = state.text_chapters?.[chapterKey] ?? null;
        const format = typeof flags.format === 'string' ? flags.format : descriptor?.format ?? null;
        if (format !== 'markdown' && format !== 'plain') {
          throw new CliError('text format is unknown locally: pass --format markdown|plain', 2);
        }
        const normalized = normalizeText(text);
        const invalid = validateNormalizedText(normalized);
        if (invalid) throw new CliError(`text rejected locally: ${invalid}`, 2);
        const sha = sha256Hex(normalized);
        if (descriptor) {
          if (descriptor.format !== format) {
            err(`warning: format ${format} differs from manifest format ${descriptor.format}`);
          }
          if (descriptor.sha256 !== sha) {
            throw new CliError(
              `text does not match manifest: normalized sha256 is ${sha}, manifest expects ${descriptor.sha256}`,
              1,
            );
          }
        }
        const bodyHash = sha256Hex(canonicalJson({ p_chapter_id: ch.chapter_id, p_format: format, sha256: sha }));
        const req = resolveRequest(state, `register-text:${ch.chapter_id}`, bodyHash, flags['request-key']);
        saveState(fs, stateDir, importId, state);
        const result = await api().rpc('comic_register_text', {
          p_chapter_id: ch.chapter_id,
          p_content: text,
          p_format: format,
          p_request_key: req.key,
        });
        out(`text_id: ${result?.text_id}`);
        out(`chapter_id: ${result?.chapter_id ?? ch.chapter_id}`);
        out(`format: ${result?.format ?? format}`);
        out(`sha256: ${result?.sha256 ?? sha}`);
        out(`char_count: ${result?.char_count ?? ''}`);
        out(`request_key: ${req.key}`);
        out(`deduped: ${result?.deduped === true}`);
        return 0;
      }

      case 'status': {
        const importId = requireFlag(flags, 'import', 'status --import <id>');
        const view = await api().rpc('comic_import_view', { p_import_id: importId });
        const state = loadState(fs, stateDir, importId);
        applyViewToState(state, view);
        saveState(fs, stateDir, importId, state);
        out(JSON.stringify(summarizeImport(view), null, 2));
        return 0;
      }

      default:
        err(`unknown command: ${command}`);
        err(USAGE);
        return 2;
    }
  } catch (error) {
    err(formatError(error));
    if (error instanceof CliError && typeof error.exitCode === 'number') return error.exitCode;
    if (error instanceof RpcCallError) return 1;
    return 1;
  }
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  run(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(formatError(error));
      process.exitCode = 1;
    },
  );
}