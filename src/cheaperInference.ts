import type { OmniRouteModel } from "./types";

export const CHEAPER_INFERENCE_URL = "https://api.cheaperinference.com/v1";
export const CHEAPER_INFERENCE_KEY = "omnicopilot.cheaperInference.apiKey";

interface CatalogEntry extends Omit<OmniRouteModel, "pricing"> {
  features?: string[];
  is_free?: boolean;
  pricing?: OmniRouteModel["pricing"] & { input_per_million?: string | number; output_per_million?: string | number };
}

/** The catalog says whether a model reasons, not which levels it takes. The API reference names one
 * family with a shorter range, Gemini 3 (`minimal` to `high`, `none` is a 400), so the hosted vendor
 * stays inside it. */
const HOSTED_EFFORT_TIERS = ["low", "medium", "high"];

/** The level to send for the one asked for. A level above the range is sent as the top one. Anything
 * else outside it (`none` included) is left out, and the model decides. */
export function hostedEffort(effort: string | undefined): string | undefined {
  if (effort === "xhigh" || effort === "max") return "high";
  return effort && HOSTED_EFFORT_TIERS.includes(effort) ? effort : undefined;
}

function rate(value: string | number | undefined): number | undefined {
  if (value == null || String(value).trim() === "") return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/** This vendor goes straight to chat/completions. It cannot translate a Responses-only model. */
export function cheaperInferenceModels(rows: CatalogEntry[]): OmniRouteModel[] {
  const models: OmniRouteModel[] = [];
  for (const row of rows) {
    if (!row?.id || row.type !== "text" || row.capabilities?.streaming !== true) continue;
    if (!row.supported_endpoints?.includes("/v1/chat/completions")) continue;
    models.push({
      id: row.id,
      name: row.name,
      owned_by: row.owned_by,
      context_length: row.context_length,
      max_output_tokens: row.max_output_tokens,
      type: "chat",
      supported_endpoints: ["chat"],
      capabilities: {
        tool_calling: row.features?.includes("tool-use") === true,
        vision: row.capabilities.vision === true,
        reasoning: row.capabilities.reasoning === true,
        ...(row.capabilities.reasoning === true ? { effort_tiers: [...HOSTED_EFFORT_TIERS] } : {}),
      },
      free: row.is_free === true,
      pricing: {
        input: rate(row.pricing?.input_per_million),
        output: rate(row.pricing?.output_per_million),
      },
    });
  }
  return models;
}
