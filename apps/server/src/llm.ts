import { readFileSync } from "node:fs";

const DEFAULT_BASE_URL = "https://inference-api.nousresearch.com/v1";
const MODEL = process.env.FBS_LLM_MODEL ?? "upstage/solar-mini-4-5:free";
const ENV_PATH = "/Users/iap/.hermes/.env";
const AUTH_PATH = "/Users/iap/.hermes/auth.json";

/**
 * Read the credential and its own base URL from the same Nous pool entry.
 * Cross-provider fallbacks (e.g. an OpenRouter key against the Nous
 * endpoint) fail auth, so none are attempted.
 */
function readCredential(): { key: string; baseUrl: string } | null {
  try {
    const d = JSON.parse(readFileSync(AUTH_PATH, "utf8")) as {
      credential_pool?: Record<string, unknown>;
    };
    const pool = d.credential_pool ?? {};
    for (const [provider, entries] of Object.entries(pool)) {
      if (!provider.toLowerCase().includes("nous")) continue;
      const list = Array.isArray(entries) ? entries : [entries];
      for (const entry of list) {
        const key =
          (entry as { api_key?: unknown })?.api_key ??
          (entry as { agent_key?: unknown })?.agent_key ??
          (entry as { access_token?: unknown })?.access_token;
        const url = (entry as { inference_base_url?: unknown })?.inference_base_url;
        if (typeof key === "string" && key.length > 0) {
          return {
            key,
            baseUrl:
              typeof url === "string" && url.length > 0
                ? url.replace(/\/+$/, "")
                : DEFAULT_BASE_URL,
          };
        }
      }
    }
  } catch {
    // fall through to the env override
  }
  if (process.env.FBS_LLM_API_KEY) {
    return {
      key: process.env.FBS_LLM_API_KEY,
      baseUrl: process.env.FBS_LLM_BASE_URL ?? DEFAULT_BASE_URL,
    };
  }
  return null;
}

/**
 * Ask the model provider for one free-form bot line. Returns null when there
 * is no usable credential or the call fails, so callers fall back to a
 * deterministic line and the dungeon chat keeps working.
 */
export async function llmBotReply(prompt: string): Promise<string | null> {
  const credential = readCredential();
  if (!credential) return null;
  const { key, baseUrl } = credential;
  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: "user", content: prompt }],
        max_tokens: 160,
        temperature: 0.9,
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const text = data.choices?.[0]?.message?.content;
    return typeof text === "string" && text.trim() ? text.trim() : null;
  } catch {
    return null;
  }
}

function readApiKey(): string | null {
  try {
    const d = JSON.parse(readFileSync(AUTH_PATH, "utf8")) as {
      credential_pool?: Record<string, unknown>;
    };
    const pool = d.credential_pool ?? {};
    for (const [provider, entries] of Object.entries(pool)) {
      if (!provider.toLowerCase().includes("nous")) continue;
      const list = Array.isArray(entries) ? entries : [entries];
      for (const entry of list) {
        const key =
          (entry as { api_key?: unknown })?.api_key ?? (entry as { agent_key?: unknown })?.agent_key ?? (entry as { access_token?: unknown })?.access_token;
        if (typeof key === "string" && key.length > 0) return key;
      }
    }
  } catch {
    // fall through to the env file
  }
  try {
    for (const line of readFileSync(ENV_PATH, "utf8").split("\n")) {
      const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
      if (m && (m[1] === "OPENROUTER_API_KEY" || m[1] === "NOUS_API_KEY")) {
        return m[2].replace(/^["']|["']$/g, "");
      }
    }
  } catch {
    // no env file
  }
  return null;
}
