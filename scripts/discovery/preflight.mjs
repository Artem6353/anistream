import { pathToFileURL } from "node:url";

const PROJECT_REF = "lbuqkcwlvqfyfzwgokdu";
const SOURCE_KEY = "wikidata";
const RPC_NAME = "discovery_rpc_source_get";

/**
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ url: string, key: string }}
 */
export function configuration(env = process.env) {
  const rawUrl = String(env.NEXT_PUBLIC_SUPABASE_URL || env.SUPABASE_URL || "").trim();
  const key = String(env.SUPABASE_SERVICE_KEY || "").trim();

  if (!rawUrl || !key) {
    throw new Error("Missing staging Supabase URL or service key.");
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Supabase URL is invalid.");
  }

  if (parsed.protocol !== "https:" || parsed.hostname !== PROJECT_REF + ".supabase.co") {
    throw new Error("Refusing to probe a non-staging Supabase project.");
  }

  return { url: parsed.origin, key };
}

// Architecture B: the read goes through public.discovery_rpc_source_get
// (SECURITY DEFINER, EXECUTE only for service_role). The discovery schema is
// not exposed to the Data API, so no Accept-Profile header is sent.
export function buildSourceRequest(url, key) {
  return {
    url: url + "/rest/v1/rpc/" + RPC_NAME,
    init: {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: "Bearer " + key,
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-AniNova-Discovery": "read-only-preflight",
      },
      body: JSON.stringify({ p_source_key: SOURCE_KEY }),
      signal: AbortSignal.timeout(20_000),
    },
  };
}

/**
 * @param {unknown} rows
 * @returns {Record<string, unknown>}
 */
export function assertApprovedSourceRow(rows) {
  if (!Array.isArray(rows) || rows.length !== 1) {
    throw new Error("Expected exactly one discovery.sources.wikidata registry row; received " + (Array.isArray(rows) ? rows.length : "non-array") + ".");
  }

  const source = rows[0];
  const approved =
    source.source_key === SOURCE_KEY &&
    source.terms_review_status === "approved" &&
    source.metadata_allowed === true &&
    source.direct_api_allowed === true &&
    source.language_availability_allowed === false;

  if (!approved) {
    throw new Error("Wikidata source registry is not in the required metadata-only approved state.");
  }

  return source;
}

/**
 * @typedef {{
 *   ok: boolean,
 *   status: number,
 *   json: () => Promise<unknown>,
 * }} PreflightResponse
 */

/**
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   fetchImpl?: (url: string, init?: RequestInit) => Promise<PreflightResponse>,
 *   log?: (line: string) => void,
 * }} [options]
 */
export async function runPreflight({ env = process.env, fetchImpl = fetch, log = console.log } = {}) {
  const { url, key } = configuration(env);
  const request = buildSourceRequest(url, key);
  const response = await fetchImpl(request.url, request.init);

  if (!response.ok) {
    let code = "unknown";
    try {
      const body = await response.json();
      if (body && typeof body === "object" && "code" in body && typeof body.code === "string") {
        code = body.code;
      }
    } catch {
      // Do not print raw response bodies or credentials.
    }
    throw new Error(
      "Supabase discovery RPC read failed: HTTP " + response.status + " (code " + code + "). " +
      "Check that public." + RPC_NAME + " is installed on staging and executable by service_role; " +
      "the discovery schema itself must stay unexposed.",
    );
  }

  const rows = await response.json();
  assertApprovedSourceRow(rows);

  log("Discovery Data API preflight: PASS");
  log("Project ref: " + PROJECT_REF);
  log("Schema: discovery");
  log("RPC: public." + RPC_NAME);
  log("Source: wikidata (approved, metadata-only)");
  log("No database writes or external source requests were made.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runPreflight().catch((error) => {
    console.error("Discovery Data API preflight: FAIL");
    console.error(error instanceof Error ? error.message : "Unknown preflight error.");
    process.exitCode = 1;
  });
}
