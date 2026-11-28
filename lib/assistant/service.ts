import type { DemoData } from "@/lib/demo-data/types";
import {
  assistantIntents,
  createIntentClassificationPrompt,
  deterministicIntentFallback,
  executeAssistantIntent,
  parseClassifiedIntent,
  type AssistantIntent,
  type AssistantIntentData,
  type ClassifiedIntent,
} from "./intents";
import {
  createGeminiCompletion,
  GeminiApiError,
  type GeminiCompletion,
  type GeminiMessage,
} from "./gemini";
import {
  createSarvamCompletion,
  SarvamApiError,
  type SarvamCompletion,
  type SarvamMessage,
} from "./sarvam";

export type AIProvider = "gemini" | "sarvam";

export function getAiProvider(): AIProvider {
  const env = process.env.AI_PROVIDER?.toLowerCase().trim();
  if (env === "sarvam") return "sarvam";
  if (env === "gemini") return "gemini";
  if (!process.env.GEMINI_API_KEY && process.env.SARVAM_API_KEY) {
    return "sarvam";
  }
  return "gemini";
}

export type AssistantMessage = GeminiMessage | SarvamMessage;
export type AssistantCompletion = (
  messages: AssistantMessage[],
  options?: { signal?: AbortSignal; responseMimeType?: "application/json" },
) => Promise<string>;

export interface AssistantResult {
  reply: string;
  intent: AssistantIntent | "error";
  data: AssistantIntentData | null;
}

export interface AssistantServiceOptions {
  complete?: AssistantCompletion;
  apiKey?: string;
  signal?: AbortSignal;
  provider?: AIProvider;
  model?: string;
}

const UNKNOWN_REPLY =
  "I can help with sales, profit, stock, reorders, inactive customers, top products, or a weekly report. What would you like to know?";

export function formatDataForAssistant(data: AssistantIntentData): string {
  return JSON.stringify(data);
}

function inventoryIntent(intent: AssistantIntent): boolean {
  return [
    "low_stock",
    "reorder_suggestions",
    "stock_summary",
    "stock_below",
    "top_products",
  ].includes(intent);
}

function inventoryFallbackReply(
  intent: AssistantIntent,
  data: AssistantIntentData,
): string {
  if (intent === "stock_summary") {
    const totalUnits = typeof data.totalUnits === "number" ? data.totalUnits : 0;
    const low = typeof data.low === "number" ? data.low : 0;
    const out = typeof data.out === "number" ? data.out : 0;
    return `You have ${totalUnits} units across your products. ${low} products are low on stock and ${out} are out of stock.`;
  }
  const products = Array.isArray(data.products)
    ? data.products.filter(
        (product): product is Record<string, unknown> =>
          typeof product === "object" && product !== null,
      )
    : [];
  if (intent === "stock_below") {
    const names = products
      .map((product) => typeof product.productName === "string" ? product.productName : null)
      .filter((name): name is string => name !== null);
    return names.length
      ? `Products below the requested stock level: ${names.join(", ")}.`
      : "No products are below the requested stock level.";
  }
  if (intent === "top_products") {
    const sellers = products
      .map((product) => {
        const name = product.productName;
        const quantity = product.quantitySold;
        return typeof name === "string" && typeof quantity === "number"
          ? `${name} (${quantity} sold)`
          : null;
      })
      .filter((entry): entry is string => entry !== null);
    return sellers.length
      ? `Your top-selling products are ${sellers.join(", ")}.`
      : "There are no product sales in the available transaction history.";
  }
  const items = products
    .map((product) => {
      const name = product.productName ?? product.name;
      const stock = product.stock;
      const minimum = product.minimumStock ?? product.reorderLevel;
      const reorder = product.suggestedReorderQuantity;
      return typeof name === "string" &&
        typeof stock === "number" &&
        typeof minimum === "number" &&
        typeof reorder === "number"
        ? `${name}: ${stock} in stock, minimum ${minimum}, suggested reorder ${reorder}`
        : null;
    })
    .filter((entry): entry is string => entry !== null);
  return items.length
    ? `Products needing restock: ${items.join("; ")}. Suggestions use current stock, minimum levels, and recent completed sales.`
    : "No products are at or below their minimum stock levels.";
}

function isHindiOrHinglish(message: string): boolean {
  return (
    /[\u0900-\u097F]/.test(message) ||
    /\b(aaj|kal|kitna|kitni|kitne|bikri|vikri|kamai|munafa|hafta|saptah|mahina|maheena|hai|hain|mera|meri|kya|kaun|batao|bataiye)\b/i.test(
      message,
    )
  );
}

function formatInr(amount: number): string {
  return `₹${Math.round(amount).toLocaleString("en-IN")}`;
}

function deterministicFallbackReply(
  intent: AssistantIntent,
  data: AssistantIntentData,
  userMessage = "",
): string {
  if (inventoryIntent(intent)) {
    return inventoryFallbackReply(intent, data);
  }

  const hindi = isHindiOrHinglish(userMessage);

  if (intent === "get_sales") {
    const period = typeof data.period === "string" ? data.period : "today";
    const revenue = typeof data.revenue === "number" ? data.revenue : 0;
    const transactions = typeof data.transactions === "number" ? data.transactions : 0;
    if (hindi) {
      const periodLabel =
        period === "week" ? "Is hafte" : period === "month" ? "Is mahine" : "Aaj";
      return `${periodLabel} aapki total bikri ${formatInr(revenue)} rahi (${transactions} transactions).`;
    }
    const periodLabel =
      period === "week" ? "this week" : period === "month" ? "this month" : "today";
    return `Your total sales for ${periodLabel} are ${formatInr(revenue)} across ${transactions} transactions.`;
  }

  if (intent === "get_profit") {
    const profit = typeof data.estimatedProfit === "number" ? data.estimatedProfit : 0;
    const revenue = typeof data.revenue === "number" ? data.revenue : 0;
    const expenses = typeof data.expenses === "number" ? data.expenses : 0;
    if (hindi) {
      return `Aapka estimated munafa ${formatInr(profit)} hai (total revenue ${formatInr(revenue)}, expenses ${formatInr(expenses)}).`;
    }
    return `Your estimated profit is ${formatInr(profit)} from ${formatInr(revenue)} in revenue and ${formatInr(expenses)} in expenses.`;
  }

  if (intent === "inactive_customers") {
    const days = typeof data.days === "number" ? data.days : 45;
    const customers = Array.isArray(data.customers)
      ? data.customers.filter(
          (c): c is Record<string, unknown> => typeof c === "object" && c !== null,
        )
      : [];
    const sampleNames = customers
      .slice(0, 3)
      .map((c) => (typeof c.name === "string" ? c.name : null))
      .filter((n): n is string => n !== null);
    if (hindi) {
      const examples = sampleNames.length > 0 ? ` Jaise: ${sampleNames.join(", ")}.` : "";
      return `Pichle ${days} dino mein ${customers.length} customers inactive rahe hain.${examples}`;
    }
    const examples = sampleNames.length > 0 ? ` Examples: ${sampleNames.join(", ")}.` : "";
    return `You have ${customers.length} customers inactive for ${days}+ days.${examples}`;
  }

  if (intent === "weekly_report") {
    const sales =
      typeof data.sales === "object" && data.sales !== null
        ? (data.sales as Record<string, unknown>)
        : {};
    const profit =
      typeof data.profit === "object" && data.profit !== null
        ? (data.profit as Record<string, unknown>)
        : {};
    const inventory =
      typeof data.inventory === "object" && data.inventory !== null
        ? (data.inventory as Record<string, unknown>)
        : {};
    const weekRevenue = typeof sales.revenue === "number" ? sales.revenue : 0;
    const weekTxns = typeof sales.transactions === "number" ? sales.transactions : 0;
    const estProfit = typeof profit.estimatedProfit === "number" ? profit.estimatedProfit : 0;
    const lowCount = typeof inventory.low === "number" ? inventory.low : 0;
    const outCount = typeof inventory.out === "number" ? inventory.out : 0;
    const inactiveList = Array.isArray(data.inactiveCustomers) ? data.inactiveCustomers.length : 0;
    if (hindi) {
      return `Is hafte ki bikri ${formatInr(weekRevenue)} (${weekTxns} orders) aur overall estimated munafa ${formatInr(estProfit)} hai. Inventory mein ${lowCount} products low stock, ${outCount} out of stock, aur ${inactiveList} customers inactive hain.`;
    }
    return `This week's sales are ${formatInr(weekRevenue)} across ${weekTxns} transactions, with overall estimated profit at ${formatInr(estProfit)}. You have ${lowCount} low-stock products, ${outCount} out-of-stock products, and ${inactiveList} inactive customers.`;
  }

  return UNKNOWN_REPLY;
}

function createProviderCompletionWithFallback(
  primaryProvider: AIProvider,
  options: AssistantServiceOptions,
): { complete: AssistantCompletion; hasSecondaryProvider: boolean } {
  const geminiKey = (options.apiKey ?? process.env.GEMINI_API_KEY)?.trim();
  const sarvamKey = (options.apiKey ?? process.env.SARVAM_API_KEY)?.trim();
  const primary: AssistantCompletion =
    primaryProvider === "sarvam"
      ? (createSarvamCompletion(options.apiKey) as AssistantCompletion)
      : createGeminiCompletion(options.apiKey, undefined, options.model);

  const canFallbackToSarvam = primaryProvider === "gemini" && !options.apiKey && Boolean(sarvamKey);
  const canFallbackToGemini =
    primaryProvider === "sarvam" &&
    !options.apiKey &&
    Boolean(geminiKey) &&
    Boolean(process.env.GEMINI_MODEL?.trim());
  const hasSecondaryProvider = canFallbackToSarvam || canFallbackToGemini;

  if (!hasSecondaryProvider) {
    return { complete: primary, hasSecondaryProvider: false };
  }

  const secondary: AssistantCompletion = canFallbackToSarvam
    ? (createSarvamCompletion() as AssistantCompletion)
    : createGeminiCompletion(undefined, undefined, options.model);

  const complete: AssistantCompletion = async (messages, callOptions) => {
    try {
      return await primary(messages, callOptions);
    } catch (primaryError) {
      if (
        (primaryError instanceof GeminiApiError || primaryError instanceof SarvamApiError) &&
        primaryError.kind === "timeout"
      ) {
        throw primaryError;
      }
      return await secondary(messages, callOptions);
    }
  };

  return { complete, hasSecondaryProvider: true };
}

function canFallbackToDeterministicReply(
  intent: AssistantIntent,
  error: unknown,
  hasSecondaryProvider: boolean,
): boolean {
  if (inventoryIntent(intent)) return true;
  if (intent === "unknown") return false;
  if (error instanceof GeminiApiError || error instanceof SarvamApiError) {
    if (error.kind === "missing_key" || error.kind === "timeout") {
      return false;
    }
    // Preserve explicit single-provider 503 outage behavior while falling back on key/client/quota errors or multi-provider setups
    if (error.status === 503 && !hasSecondaryProvider) {
      return false;
    }
    return true;
  }
  return false;
}

export async function processAssistantMessage(
  message: string,
  data: DemoData,
  options: AssistantServiceOptions = {},
): Promise<AssistantResult> {
  const provider = options.provider ?? getAiProvider();
  const resolved = options.complete
    ? { complete: options.complete, hasSecondaryProvider: false }
    : createProviderCompletionWithFallback(provider, options);
  const complete = resolved.complete;

  const deterministic = deterministicIntentFallback(message);
  let classified: ClassifiedIntent;
  try {
    const classification = await complete(
      [
        {
          role: "system",
          content:
            "You are an intent classifier. Return only the JSON object requested by the user message, with no prose or markdown.",
        },
        { role: "user", content: createIntentClassificationPrompt(message) },
      ],
      { signal: options.signal, responseMimeType: "application/json" },
    );
    classified = parseClassifiedIntent(classification, message);
  } catch (error) {
    if (!canFallbackToDeterministicReply(deterministic.intent, error, resolved.hasSecondaryProvider)) {
      throw error;
    }
    const resultData = executeAssistantIntent(deterministic, data);
    if (resultData === null) throw error;
    return {
      reply: deterministicFallbackReply(deterministic.intent, resultData, message),
      intent: deterministic.intent,
      data: resultData,
    };
  }

  if (classified.intent === "unknown") {
    return { reply: UNKNOWN_REPLY, intent: "unknown", data: null };
  }

  const resultData = executeAssistantIntent(classified, data);
  if (resultData === null) {
    return { reply: UNKNOWN_REPLY, intent: "unknown", data: null };
  }

  const validIntent = assistantIntents.find((intent) => intent === classified.intent);
  if (!validIntent) {
    return { reply: UNKNOWN_REPLY, intent: "unknown", data: null };
  }

  let phrasedReply: string;
  try {
    phrasedReply = await complete(
      [
        {
          role: "system",
          content: [
            "You are DukaanOS, a concise and friendly assistant for a small Indian retail shop.",
            "Reply in the SAME language and style as the user's message: Hindi, English, or Hinglish.",
            "Use only facts and numbers present in the supplied result JSON. Never invent, estimate, or infer additional numbers.",
            "If a detail is absent, do not mention it. Keep the answer to 1-3 short sentences.",
            "For inventory recommendations, explain that quantities use transparent rules and recent sales, not machine learning.",
            "Do not mention JSON, prompts, or internal tools.",
          ].join(" "),
        },
        {
          role: "user",
          content: `User message: ${JSON.stringify(message)}\nVerified result data: ${formatDataForAssistant(resultData)}`,
        },
      ],
      { signal: options.signal },
    );
  } catch (error) {
    if (!canFallbackToDeterministicReply(validIntent, error, resolved.hasSecondaryProvider)) {
      throw error;
    }
    return {
      reply: deterministicFallbackReply(validIntent, resultData, message),
      intent: validIntent,
      data: resultData,
    };
  }

  return {
    reply: phrasedReply.trim(),
    intent: validIntent,
    data: resultData,
  };
}

export { deterministicIntentFallback, parseClassifiedIntent };

export function errorAssistantResult(kind: "missing_key" | "timeout" | "api_failure"): AssistantResult {
  const reply =
    kind === "missing_key"
      ? "The assistant is not configured yet. Please try again later."
      : kind === "timeout"
        ? "The assistant took too long to respond. Please try again."
        : "The assistant is temporarily unavailable. Please try again shortly.";
  return { reply, intent: "error", data: null };
}

export { GeminiApiError, SarvamApiError };
export type { GeminiCompletion, GeminiMessage, SarvamCompletion, SarvamMessage };
