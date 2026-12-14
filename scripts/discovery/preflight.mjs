const PROJECT_REF = "lbuqkcwlvqfyfzwgokdu";
const SOURCE_KEY = "wikidata";

function configuration() {
  const rawUrl = String(process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || "").trim();
  const key = String(process.env.SUPABASE_SERVICE_KEY || "").trim();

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

async function main() {
  const { url, key } = configuration();
  const path = "/rest/v1/sources?select=source_key,terms_review_status,metadata_allowed,language_availability_allowed,direct_api_allowed&source_key=eq." + encodeURIComponent(SOURCE_KEY) + "&limit=1";
  const response = await fetch(url + path, {
    method: "GET",
    headers: {
      apikey: key,
      Authorization: "Bearer " + key,
      Accept: "application/json",
      "Accept-Profile": "discovery",
      "X-AniNova-Discovery": "read-only-preflight",
    },
    signal: AbortSignal.timeout(20_000),
  });

  if (!response.ok) {
    let code = "unknown";
    try {
      const body = await response.json();
      if (typeof body?.code === "string") code = body.code;
    } catch {
      // Do not print raw response bodies or credentials.
    }
    throw new Error("Supabase discovery Data API read failed: HTTP " + response.status + " (code " + code + "). Check that discovery is exposed to the Data API for service_role only.");
  }

  const rows = await response.json();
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

  console.log("Discovery Data API preflight: PASS");
  console.log("Project ref: " + PROJECT_REF);
  console.log("Schema: discovery");
  console.log("Source: wikidata (approved, metadata-only)");
  console.log("No database writes or external source requests were made.");
}

main().catch((error) => {
  console.error("Discovery Data API preflight: FAIL");
  console.error(error instanceof Error ? error.message : "Unknown preflight error.");
  process.exitCode = 1;
});
