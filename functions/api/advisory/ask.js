/**
 * SGO Advisory Studio - 案件コンテキスト付き AI 深掘り質問 API
 * POST /api/advisory/ask
 */
import { authenticateAdmin } from "../_auth.js";
import {
  callGeminiText,
  jsonResponse,
  resolveGeminiKey,
  sanitizeSingleLine,
  sanitizeText,
} from "./_shared.js";

export async function onRequestPost({ request, env }) {
  const session = await authenticateAdmin(request, env);
  if (!session) {
    return jsonResponse({ error: "認証が必要です。" }, 401);
  }

  try {
    const body = await request.json().catch(() => ({}));
    const apiKey = resolveGeminiKey(env, body.apiKey);
    if (!apiKey) {
      return jsonResponse(
        {
          error:
            "Gemini APIキーが未設定です。CloudflareのGEMINI_API_KEYを設定するか、右上の「⚙️ APIキー設定」に入力してください。",
        },
        400
      );
    }

    const industryName = sanitizeSingleLine(body.industryName || "対象業種", 150);
    const companyScale = sanitizeSingleLine(body.companyScale || "1-5", 40);
    const consultationMemo = sanitizeText(body.consultationMemo || "", 3000);
    const ownerNotes = sanitizeText(body.ownerNotes || "", 2000);
    const question = sanitizeText(body.question || "", 1500);
    const analysisBrief = body.analysis?.executiveBrief
      ? sanitizeText(body.analysis.executiveBrief, 800)
      : "";

    if (!question) {
      return jsonResponse({ error: "質問内容を入力してください。" }, 400);
    }

    const prompt = `あなたは経営歴25年の外部事業推進パートナー「SGO Partners」の参謀アドバイザーです。
代表（私）が未経験の業種について理解を深めたり、顧客への的確な説明・提案を組み立てたりできるよう、以下の案件状況を踏まえて質問に明快かつ実務的に答えてください。

ルール:
- 専門用語を使う場合は必ず身近な例えを添えること。
- 確認が必要な事項や推測部分は「※要確認」と正直に明記すること。
- スマホでも読みやすいよう、要点→具体例→面談で使える一言の順で簡潔な日本語にすること。

【対象業種】: ${industryName}（規模: ${companyScale}）
【相談メモ】: ${consultationMemo || "なし"}
【運営者メモ】: ${ownerNotes || "なし"}
${analysisBrief ? `【事前分析要約】: ${analysisBrief}` : ""}

【質問】
${question}`;

    const { text, modelUsed } = await callGeminiText({
      apiKey,
      prompt,
      temperature: 0.35,
      maxOutputTokens: 2048,
    });

    return jsonResponse({ ok: true, answer: text, modelUsed }, 200);
  } catch (error) {
    console.error("Advisory ask error:", error);
    return jsonResponse(
      { error: error?.message || "回答の生成中にエラーが発生しました。" },
      500
    );
  }
}
