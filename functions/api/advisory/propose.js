/**
 * SGO Advisory Studio - 顧客提出用 提案サマリー資料・チェックリスト・返信文生成 API
 * POST /api/advisory/propose
 */
import { authenticateAdmin } from "../_auth.js";
import {
  callGeminiStructuredJson,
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

    const clientName = sanitizeSingleLine(body.clientName || "貴社", 150);
    const industryName = sanitizeSingleLine(body.industryName, 150);
    const companyScale = sanitizeSingleLine(body.companyScale || "1-5", 40);
    const consultationMemo = sanitizeText(body.consultationMemo || "", 5000);
    const ownerNotes = sanitizeText(body.ownerNotes || "", 3000);
    const customInstruction = sanitizeText(body.customInstruction || "", 1500);
    const analysis = body.analysis && typeof body.analysis === "object" ? body.analysis : null;

    if (!industryName) {
      return jsonResponse({ error: "業種名が指定されていません。" }, 400);
    }

    const analysisSummary = analysis
      ? JSON.stringify({
          executiveBrief: analysis.executiveBrief,
          profitAndCustoms: analysis.profitAndCustoms,
          trendsAndFactCheck: analysis.trendsAndFactCheck,
          hypothesesAndQuestions: analysis.hypothesesAndQuestions,
        }).slice(0, 7000)
      : "事前分析データなし";

    const prompt = `あなたは「SGO Partners（経営者の外部事業推進パートナー）」の代表サポートAIです。
以下の案件情報と事前分析をもとに、**見込み顧客へそのままPDFやGoogleドキュメント・スライドで提出できる品格ある提案資料・チェックリスト・初回返信文面**をJSONで作成してください。

重要ルール:
- 自分用の生々しいメモ表現（例：「地雷ワード」「素人扱い」など）は絶対に混入させないこと。
- 「コンサルティング」と押し付けがましく語らず、同じ目線で伴走する「外部事業推進パートナー」らしい丁寧で実務的な日本語にすること。
- 補助金・法令などの変動情報は「要件確認を前提に」と誠実に添えること。
- 高額なシステム導入をいきなり勧めず、「最小コスト・短期間で効果が出る最初の一手」と「経営者ご自身が握る判断ライン」を明確に示すこと。
- 提案書として一目で読めるよう、各項目は1〜2文（40〜90文字程度）で簡潔かつ端的に記述すること。

【顧客・案件情報】
- 顧客名・屋号: ${clientName}
- 業種: ${industryName}
- 規模感: ${companyScale}
- 相談内容: ${consultationMemo || "初回ヒアリング前"}
- 運営者メモ（提案に反映すべき温度感や条件）: ${ownerNotes || "なし"}
- 追加の調整指示: ${customInstruction || "なし"}

【事前分析データ（参考根拠）】
${analysisSummary}

必ず以下のJSONスキーマに厳密に従った単一JSONオブジェクトのみを出力してください:
{
  "proposalDoc": {
    "title": "提案書メインタイトル（25文字前後で端的に）",
    "subtitle": "サブタイトル（価値・方向性を示す一文）",
    "targetLabel": "${clientName} 様向け ご提案サマリー",
    "leadSummary": "ご相談内容への共感と現状認識の要約（3〜4文）",
    "bottlenecks": [
      { "title": "現状の課題・ボトルネック見出し", "detail": "現場で起きている構造的課題の丁寧な整理（3件）" }
    ],
    "firstAction": {
      "headline": "最初に打つべき実務の一手（最小コスト・最大効果）",
      "whyFirst": "なぜ高額システム導入ではなくここから着手すべきかの明快な理由",
      "steps": ["具体的な着手アクション1", "アクション2", "アクション3"]
    },
    "roadmap90Days": [
      { "phase": "Phase 1（1〜30日目）", "theme": "現状の見える化と止血", "actions": ["アクション1", "アクション2"], "goal": "到達状態" },
      { "phase": "Phase 2（31〜60日目）", "theme": "AI・標準化フローの実装", "actions": ["アクション1", "アクション2"], "goal": "到達状態" },
      { "phase": "Phase 3（61〜90日目）", "theme": "定着と粗利・余力の拡大", "actions": ["アクション1", "アクション2"], "goal": "到達状態" }
    ],
    "ownerGovernance": ["経営者ご自身が手放してはいけない判断ライン・安全ルール（3点）"],
    "supportOptions": [
      { "planName": "スポット整理・壁打ち伴走", "fitFor": "まずは課題と優先順位を1枚に整理したい方", "scope": "現状診断・最初の一手の設計・実務テンプレート整備" },
      { "planName": "月次経営伴走・実務実行支援", "fitFor": "決めた改善を現場に定着するまで一緒に動かしたい方", "scope": "定期壁打ち・数値整理・資料作成・AI実務導入の継続伴走" }
    ]
  },
  "checklistDoc": {
    "title": "${industryName} 現状診断＆改善準備チェックリスト",
    "intro": "初回のお打ち合わせや社内状況の棚卸しにご活用いただける確認シートです。現時点で分からない項目は空欄のままで問題ありません。",
    "sections": [
      {
        "category": "01. 粗利・原価・値決め（3カテゴリ以上作成）",
        "items": [
          { "text": "具体的なチェック項目", "priority": "最優先", "note": "確認のヒント一言" }
        ]
      }
    ]
  },
  "replyDrafts": {
    "emailSubject": "【SGO Partners】ご相談ありがとうございます（${industryName}に関する初期整理のご案内）",
    "emailBody": "そのままメール送信に使える丁寧な返信文面（名乗り・共感・添付資料の案内・次回ステップ・押し売りしない結び）",
    "chatBody": "LINEやチャットツール向けの簡潔で温かみのある返信文面"
  }
}`;

    const { data, modelUsed } = await callGeminiStructuredJson({
      apiKey,
      prompt,
      temperature: 0.4,
      maxOutputTokens: 6144,
      timeoutMs: 48000,
    });

    return jsonResponse(
      {
        ok: true,
        modelUsed,
        proposal: {
          ...data,
          generatedAt: new Date().toISOString(),
        },
      },
      200
    );
  } catch (error) {
    console.error("Advisory propose error:", error);
    return jsonResponse(
      { error: error?.message || "提案資料の生成中にエラーが発生しました。" },
      500
    );
  }
}
