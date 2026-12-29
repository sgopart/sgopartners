/**
 * SGO Advisory Studio 共通ヘルパー（Cloudflare Pages Functions 用）
 * - D1 テーブル自動初期化
 * - 政府公式・最新動向 RSS の直接取得＋構造化生成（無料枠でも実在URLを100%返却）
 */
import { fetchIndustryOfficialUpdates } from "../_govFeeds.js";

const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";

/**
 * JSON レスポンスをキャッシュ無効で返却する
 * @param {object} body レスポンス本文
 * @param {number} status HTTPステータスコード
 * @returns {Response}
 */
export function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

/**
 * 制御文字を除去し、指定最大長でトリミングする
 * @param {unknown} value 入力値
 * @param {number} maxLen 最大文字数
 * @returns {string}
 */
export function sanitizeText(value, maxLen = 5000) {
  return String(value ?? "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .trim()
    .slice(0, maxLen);
}

/**
 * 単一行テキスト向けに改行をスペースへ正規化する
 * @param {unknown} value 入力値
 * @param {number} maxLen 最大文字数
 * @returns {string}
 */
export function sanitizeSingleLine(value, maxLen = 200) {
  return sanitizeText(value, maxLen).replace(/[\r\n]+/g, " ");
}

/**
 * D1 の advisory_cases テーブルとインデックスが存在しない場合に自動作成する
 * @param {object} db Cloudflare D1 バインディング
 */
export async function ensureAdvisoryTable(db) {
  if (!db) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS advisory_cases (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        inquiry_id INTEGER,
        client_name TEXT NOT NULL,
        industry_id TEXT NOT NULL DEFAULT 'custom',
        industry_name TEXT NOT NULL,
        company_scale TEXT NOT NULL DEFAULT '1-5',
        consultation_memo TEXT NOT NULL,
        owner_notes TEXT NOT NULL DEFAULT '',
        analysis_json TEXT,
        proposal_json TEXT,
        qa_history_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'draft',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`
    )
    .run();

  await db
    .prepare(
      `CREATE INDEX IF NOT EXISTS idx_advisory_cases_updated_at ON advisory_cases(updated_at DESC)`
    )
    .run();
}

/**
 * 環境変数の GEMINI_API_KEY を最優先で取得し、未設定時のみクライアント指定キーを使う
 * @param {object} env Cloudflare 環境変数
 * @param {string} clientKey リクエスト内の一時指定キー
 * @returns {string}
 */
export function resolveGeminiKey(env, clientKey = "") {
  let serverKey = "";
  for (const [keyName, keyValue] of Object.entries(env || {})) {
    if (keyName.trim() === "GEMINI_API_KEY" && typeof keyValue === "string") {
      serverKey = keyValue.trim().replace(/^['"]|['"]$/g, "");
      break;
    }
  }
  const fallbackKey = String(clientKey || "").trim().replace(/^['"]|['"]$/g, "");
  return serverKey || fallbackKey;
}

/**
 * DB 行データを API 返却用のキャメルケース・パース済みオブジェクトへ変換する
 * @param {object} row D1 の生行オブジェクト
 * @returns {object}
 */
export function formatCaseRow(row) {
  const safeParse = (raw, fallback) => {
    if (!raw) return fallback;
    try {
      return JSON.parse(raw);
    } catch {
      return fallback;
    }
  };
  return {
    id: row.id,
    inquiryId: row.inquiry_id ?? null,
    clientName: row.client_name,
    industryId: row.industry_id || "custom",
    industryName: row.industry_name,
    companyScale: row.company_scale || "1-5",
    consultationMemo: row.consultation_memo || "",
    ownerNotes: row.owner_notes || "",
    analysis: safeParse(row.analysis_json, null),
    proposal: safeParse(row.proposal_json, null),
    qaHistory: safeParse(row.qa_history_json, []),
    status: row.status || "draft",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * モデル世代に応じて思考トークンを最小化し、応答速度を最適化する
 * @param {string} model モデル名
 * @returns {object}
 */
function buildThinkingConfig(model) {
  const name = String(model || "");
  if (name.startsWith("gemini-3.")) {
    return { thinkingConfig: { thinkingLevel: "MINIMAL" } };
  }
  if (name.startsWith("gemini-2.5-")) {
    return { thinkingConfig: { thinkingBudget: 0 } };
  }
  return {};
}

/**
 * 対象業種の直近一次情報を政府公式RSS・最新動向RSSから収集する
 * ※ 無料枠で確実に429となる Search Grounding への直列フォールバックは遅延原因のため行わない
 * @param {object} params 検索条件
 * @returns {Promise<{ researchSummary: string, sources: Array<{ title: string, url: string }>, modelUsed: string, webSearchQueries: string[] }>}
 */
export async function callGeminiGroundedResearch({ industryName }) {
  // 無料・高速・100%実在URLの公式RSS（Google News site:go.jp＋6省庁公式RSS補完）を並列取得
  const feedData = await fetchIndustryOfficialUpdates(industryName);
  if (feedData.sources.length > 0 || feedData.summaryText) {
    return {
      researchSummary: feedData.summaryText,
      sources: feedData.sources,
      modelUsed: "official-rss",
      webSearchQueries: [],
    };
  }

  return { researchSummary: "", sources: [], modelUsed: "none", webSearchQueries: [] };
}

/**
 * Gemini から構造化 JSON テキストを抽出して安全にパースする
 * @param {string} rawText モデル応答文字列
 * @returns {object|null}
 */
function parseJsonResponseText(rawText) {
  if (!rawText || typeof rawText !== "string") return null;
  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch {
    const startIdx = cleaned.indexOf("{");
    const endIdx = cleaned.lastIndexOf("}");
    if (startIdx !== -1 && endIdx > startIdx) {
      try {
        return JSON.parse(cleaned.slice(startIdx, endIdx + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * Gemini API へ単発リクエストを送信する（HTTP 400 の thinking 非対応エラー時のみ自動再試行）
 * @param {object} params リクエスト設定
 * @returns {Promise<{ response: Response, payload: object|null, errorText: string }>}
 */
async function postGeminiWithThinkingGuard({
  apiKey,
  model,
  prompt,
  generationConfig,
  signal,
}) {
  const sendRequest = async (config) => {
    const response = await fetch(`${GEMINI_API_BASE}/${model}:generateContent?key=${apiKey}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: config,
      }),
      signal,
    });
    const payload = await response.json().catch(() => ({}));
    return { response, payload };
  };

  let { response, payload } = await sendRequest(generationConfig);
  if (!response.ok) {
    const errMessage = String(payload?.error?.message || "");
    // thinkingConfig 非対応モデル（HTTP 400）の場合は即座に思考設定を外して1回だけ再試行
    if (
      response.status === 400 &&
      generationConfig.thinkingConfig &&
      /thinking/i.test(errMessage)
    ) {
      const { thinkingConfig: _removed, ...fallbackConfig } = generationConfig;
      ({ response, payload } = await sendRequest(fallbackConfig));
    }
  }

  if (!response.ok) {
    const errMessage = sanitizeSingleLine(
      payload?.error?.message || `HTTP ${response.status}`,
      140
    );
    return {
      response,
      payload,
      errorText: `${model}: HTTP ${response.status}${errMessage ? ` (${errMessage})` : ""}`,
      rawErrorMessage: String(payload?.error?.message || ""),
    };
  }

  return { response, payload, errorText: "", rawErrorMessage: "" };
}

/**
 * 例外内容を判別しやすい短いエラー文字列へ整形する
 * @param {string} model モデル名
 * @param {unknown} error 例外オブジェクト
 * @param {number} timeoutMs タイムアウト(ms)
 * @returns {string}
 */
function formatModelException(model, error, timeoutMs) {
  const name = error?.name || "";
  const message = String(error?.message || "");
  if (name === "AbortError" || /aborted/i.test(message)) {
    return `${model}: timeout(${Math.round(timeoutMs / 1000)}s)`;
  }
  return `${model}: ${sanitizeSingleLine(message || "通信エラー", 100)}`;
}

/**
 * Gemini API へ JSON 出力をリクエストし、モデル多重フォールバック付きでオブジェクトを返す
 * @param {object} params 呼び出し設定
 * @returns {Promise<{ data: object, modelUsed: string }>}
 */
export async function callGeminiStructuredJson({
  apiKey,
  prompt,
  temperature = 0.35,
  maxOutputTokens = 6144,
  timeoutMs = 48000,
}) {
  const candidateModels = [
    "gemini-3.5-flash-lite",
    "gemini-3.8-flash",
    "gemini-flash-lite-latest",
  ];
  const attemptErrors = [];

  for (const model of candidateModels) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const { response, payload, errorText, rawErrorMessage } =
        await postGeminiWithThinkingGuard({
          apiKey,
          model,
          prompt,
          generationConfig: {
            temperature,
            topP: 0.95,
            responseMimeType: "application/json",
            maxOutputTokens,
            ...buildThinkingConfig(model),
          },
          signal: controller.signal,
        });

      if (!response.ok) {
        if (response.status === 400 && rawErrorMessage.includes("API key not valid")) {
          throw new Error("設定されたGemini APIキーが無効です。設定画面から有効なキーを入力してください。");
        }
        attemptErrors.push(errorText);
        continue;
      }

      const rawText = (payload?.candidates?.[0]?.content?.parts || [])
        .map((part) => (typeof part?.text === "string" ? part.text : ""))
        .join("")
        .trim();

      const parsed = parseJsonResponseText(rawText);
      if (parsed && typeof parsed === "object") {
        return { data: parsed, modelUsed: model };
      }
      attemptErrors.push(`${model}: invalid_json`);
    } catch (error) {
      if (error instanceof Error && error.message.includes("APIキーが無効")) {
        throw error;
      }
      attemptErrors.push(formatModelException(model, error, timeoutMs));
    } finally {
      clearTimeout(timeoutId);
    }
  }

  const summary = attemptErrors.length
    ? attemptErrors.join(" / ")
    : "AI応答の取得に失敗しました。";
  throw new Error(`AI分析に失敗しました（${summary}）。数秒後に再実行してください。`);
}

/**
 * Gemini API へプレーンテキスト回答をリクエストする（深掘りQ&A用）
 * @param {object} params 呼び出し設定
 * @returns {Promise<{ text: string, modelUsed: string }>}
 */
export async function callGeminiText({
  apiKey,
  prompt,
  temperature = 0.4,
  maxOutputTokens = 2048,
  timeoutMs = 35000,
}) {
  const candidateModels = [
    "gemini-3.5-flash-lite",
    "gemini-3.8-flash",
    "gemini-flash-lite-latest",
  ];
  const attemptErrors = [];

  for (const model of candidateModels) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const { response, payload, errorText, rawErrorMessage } =
        await postGeminiWithThinkingGuard({
          apiKey,
          model,
          prompt,
          generationConfig: {
            temperature,
            topP: 0.9,
            maxOutputTokens,
            ...buildThinkingConfig(model),
          },
          signal: controller.signal,
        });

      if (!response.ok) {
        if (response.status === 400 && rawErrorMessage.includes("API key not valid")) {
          throw new Error("設定されたGemini APIキーが無効です。設定画面から有効なキーを入力してください。");
        }
        attemptErrors.push(errorText);
        continue;
      }

      const answer = (payload?.candidates?.[0]?.content?.parts || [])
        .map((part) => (typeof part?.text === "string" ? part.text : ""))
        .join("")
        .trim();

      if (answer) {
        return { text: answer, modelUsed: model };
      }
      attemptErrors.push(`${model}: empty_response`);
    } catch (error) {
      if (error instanceof Error && error.message.includes("APIキーが無効")) {
        throw error;
      }
      attemptErrors.push(formatModelException(model, error, timeoutMs));
    } finally {
      clearTimeout(timeoutId);
    }
  }

  const summary = attemptErrors.length
    ? attemptErrors.join(" / ")
    : "AI応答の取得に失敗しました。";
  throw new Error(`回答生成に失敗しました（${summary}）。`);
}
