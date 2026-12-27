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
 * gemini-2.5 系モデルのみ思考トークンをオフにして応答を高速化する
 * @param {string} model モデル名
 * @returns {object}
 */
function buildThinkingConfig(model) {
  return String(model || "").startsWith("gemini-2.5-")
    ? { thinkingConfig: { thinkingBudget: 0 } }
    : {};
}

/**
 * Google 検索グラウンディングを使って対象業種の直近一次情報を収集する
 * ※ responseMimeType: "application/json" と tools は同時指定不可のためプレーンテキストで取得する
 * @param {object} params 検索条件
 * @returns {Promise<{ researchSummary: string, sources: Array<{ title: string, url: string }>, modelUsed: string, webSearchQueries: string[] }>}
 */
export async function callGeminiGroundedResearch({
  apiKey,
  industryName,
  companyScale,
  consultationMemo,
}) {
  // 1. まず無料・高速・100%実在URLの公式RSS（site:go.jp＋業界最新動向）を並列取得
  const feedData = await fetchIndustryOfficialUpdates(industryName);
  if (feedData.sources.length > 0 || feedData.summaryText) {
    return {
      researchSummary: feedData.summaryText,
      sources: feedData.sources,
      modelUsed: "official-rss",
      webSearchQueries: [],
    };
  }

  // 2. RSS が空だった場合のみ Gemini Search Grounding（有料枠利用時用）を試行
  const candidateModels = [
    "gemini-3.5-flash-lite",
    "gemini-3.8-flash",
    "gemini-flash-lite-latest",
    "gemini-flash-latest",
  ];
  const researchPrompt = `あなたは日本の中小企業経営リサーチャーです。Google検索を使い、以下の業種・規模に関する直近（2025年〜2027年）の公的一次情報をファクトチェックして箇条書きで整理してください。

【対象業種】: ${industryName}
【規模感】: ${companyScale}
【相談メモ】: ${consultationMemo || "特になし"}

必ず調べる観点:
1. 所管官庁（経産省・中小企業庁・公取委・国交省・厚労省・農水省・消費者庁・警察庁・個人情報保護委員会など）による直近の法改正・許認可・規制強化
2. 最新の業界統計・市場規模・原価/人件費/価格転嫁の傾向
3. 2026〜2027年に活用できる中小企業向け補助金・税制・公的支援策
4. 現場での生成AI・DX活用の注意点

推測や未確認情報は「未確認」と明記し、簡潔な日本語箇条書きでまとめてください。`;

  for (const model of candidateModels) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 22000);
    try {
      const response = await fetch(`${GEMINI_API_BASE}/${model}:generateContent?key=${apiKey}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: researchPrompt }] }],
          tools: [{ google_search: {} }],
          generationConfig: {
            temperature: 0.2,
            maxOutputTokens: 2048,
            ...buildThinkingConfig(model),
          },
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        continue;
      }

      const payload = await response.json();
      const candidate = payload?.candidates?.[0];
      const textParts = (candidate?.content?.parts || [])
        .map((part) => (typeof part?.text === "string" ? part.text : ""))
        .filter(Boolean);
      const researchSummary = textParts.join("\n").trim();

      // groundingChunks から実在 URL とタイトルを重複除去して最大10件抽出
      const groundingMeta = candidate?.groundingMetadata || {};
      const chunks = groundingMeta.groundingChunks || [];
      const webSearchQueries = Array.isArray(groundingMeta.webSearchQueries)
        ? groundingMeta.webSearchQueries.slice(0, 8)
        : [];
      const seenUrls = new Set();
      const sources = [];
      for (const chunk of chunks) {
        const uri = chunk?.web?.uri;
        if (!uri || !/^https?:\/\//i.test(uri) || seenUrls.has(uri)) continue;
        seenUrls.add(uri);
        sources.push({
          title: sanitizeSingleLine(chunk?.web?.title || uri, 160),
          url: uri,
        });
        if (sources.length >= 10) break;
      }

      if (sources.length > 0 || researchSummary) {
        return {
          researchSummary,
          sources,
          modelUsed: model,
          webSearchQueries,
        };
      }
    } catch {
      // 検索ツール非対応・タイムアウト時も本体分析を止めずに次候補へフォールバック
    } finally {
      clearTimeout(timeoutId);
    }
  }

  return { researchSummary: "", sources: [], modelUsed: "", webSearchQueries: [] };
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
 * Gemini API へ JSON 出力をリクエストし、モデル多重フォールバック付きでオブジェクトを返す
 * @param {object} params 呼び出し設定
 * @returns {Promise<{ data: object, modelUsed: string }>}
 */
export async function callGeminiStructuredJson({
  apiKey,
  prompt,
  temperature = 0.35,
  maxOutputTokens = 8192,
}) {
  const candidateModels = [
    "gemini-3.5-flash-lite",
    "gemini-3.8-flash",
    "gemini-flash-lite-latest",
    "gemini-flash-latest",
  ];
  let lastError = "AI応答の取得に失敗しました。";

  for (const model of candidateModels) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 24000);
    try {
      const response = await fetch(`${GEMINI_API_BASE}/${model}:generateContent?key=${apiKey}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: {
            temperature,
            topP: 0.95,
            responseMimeType: "application/json",
            maxOutputTokens,
            ...buildThinkingConfig(model),
          },
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        const errBody = await response.json().catch(() => ({}));
        const message = errBody?.error?.message || `HTTP ${response.status}`;
        lastError = message;
        if (response.status === 400 && message.includes("API key not valid")) {
          throw new Error("設定されたGemini APIキーが無効です。設定画面から有効なキーを入力してください。");
        }
        continue;
      }

      const payload = await response.json();
      const rawText = (payload?.candidates?.[0]?.content?.parts || [])
        .map((part) => (typeof part?.text === "string" ? part.text : ""))
        .join("")
        .trim();

      const parsed = parseJsonResponseText(rawText);
      if (parsed && typeof parsed === "object") {
        return { data: parsed, modelUsed: model };
      }
      lastError = "AIの出力形式が不正でした。";
    } catch (error) {
      if (error instanceof Error && error.message.includes("APIキーが無効")) {
        throw error;
      }
      lastError = error?.message || "通信タイムアウトが発生しました。";
    } finally {
      clearTimeout(timeoutId);
    }
  }

  throw new Error(`AI分析に失敗しました（${lastError}）。数秒後に再実行してください。`);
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
}) {
  const candidateModels = [
    "gemini-3.5-flash-lite",
    "gemini-3.8-flash",
    "gemini-flash-lite-latest",
    "gemini-flash-latest",
  ];
  let lastError = "AI応答の取得に失敗しました。";

  for (const model of candidateModels) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 20000);
    try {
      const response = await fetch(`${GEMINI_API_BASE}/${model}:generateContent?key=${apiKey}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: {
            temperature,
            topP: 0.9,
            maxOutputTokens,
          },
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        const errBody = await response.json().catch(() => ({}));
        lastError = errBody?.error?.message || `HTTP ${response.status}`;
        continue;
      }

      const payload = await response.json();
      const answer = (payload?.candidates?.[0]?.content?.parts || [])
        .map((part) => (typeof part?.text === "string" ? part.text : ""))
        .join("")
        .trim();

      if (answer) {
        return { text: answer, modelUsed: model };
      }
    } catch (error) {
      lastError = error?.message || "通信タイムアウト";
    } finally {
      clearTimeout(timeoutId);
    }
  }

  throw new Error(`回答生成に失敗しました（${lastError}）。`);
}
