/**
 * SGO Advisory Studio - 自分用 業界解剖・商習慣・一次情報ファクトチェック分析 API
 * POST /api/advisory/analyze
 */
import { authenticateAdmin } from "../_auth.js";
import {
  callGeminiGroundedResearch,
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

    const clientName = sanitizeSingleLine(body.clientName || "新規相談案件", 150);
    const industryName = sanitizeSingleLine(body.industryName, 150);
    const companyScale = sanitizeSingleLine(body.companyScale || "1-5", 40);
    const consultationMemo = sanitizeText(body.consultationMemo || "", 5000);
    const ownerNotes = sanitizeText(body.ownerNotes || "", 3000);
    const baseGuide = body.baseGuide && typeof body.baseGuide === "object" ? body.baseGuide : null;

    if (!industryName) {
      return jsonResponse({ error: "分析対象の業種名を入力してください。" }, 400);
    }

    // 1. Google検索グラウンディングで最新一次情報を取得
    const { researchSummary, sources } = await callGeminiGroundedResearch({
      apiKey,
      industryName,
      companyScale,
      consultationMemo,
    });

    const baseGuideSection = baseGuide
      ? `【SGO既存業種ガイドの参照情報】
- 要点タグ: ${sanitizeText(baseGuide.summaryTag, 200)}
- 現場課題: ${sanitizeText(baseGuide.realityPain, 800)}
- 最初の一手: ${sanitizeText(baseGuide.firstAction, 800)}
- 判断ライン: ${sanitizeText(baseGuide.ownerLine, 800)}
- 参照元: ${sanitizeText(baseGuide.factSource, 400)}`
      : "【SGO既存業種ガイドの参照情報】: 既存ガイド未収録の業種のため、公的一次情報と業界一般構造からゼロベースで深く解説してください。";

    const groundedSection = researchSummary
      ? `【直近のWeb検索グラウンディング結果（優先して反映すること）】\n${researchSummary}`
      : "【直近のWeb検索グラウンディング結果】: 取得できなかったため、確実な法令・統計のみ verified とし、年度依存の細部数値は needs_check に分類してください。";

    // 2. 未経験業種を5分で完全理解・説明できる【自分用4領域カンペ】を構造化生成
    const prompt = `あなたは経営歴25年の外部事業推進パートナー「SGO Partners」の参謀リサーチャーです。
代表自身（私）が未経験の業種であっても、面談前の5分で「商流・儲けの構造・商習慣・専門用語・地雷ワード・最新動向・キラー質問」を完全に腹落ちし、現場の社長から「この人は分かっている」と信頼されるための【自分用内部カンペ】をJSONで作成してください。

重要ルール:
- 絶対に推測を断定せず、公的事実は "verified"、顧客に個別確認すべき事項や変動しやすい数値は "needs_check" として honesty を徹底すること。
- 難しい専門用語や経営用語は、中学生でも直感でわかる身近な例えを交えて噛み砕くこと。
- 顧客向け提出物ではない「自分用の内部カンペ」なので、綺麗事ではなく泥臭い利益の漏れ口や経営者の本音まで踏み込むこと。
- 応答速度と視認性を両立するため、各配列の項目は要点を凝縮した1〜2文（40〜90文字程度）で簡潔かつ実務密度高く記述すること。

【案件情報】
- 顧客名・屋号: ${clientName}
- 業種: ${industryName}
- 規模感: ${companyScale}
- 相談内容・事前メモ: ${consultationMemo || "（まだ詳細未入力・業種全体から準備）"}
- 運営者メモ: ${ownerNotes || "なし"}

${baseGuideSection}

${groundedSection}

必ず以下のJSONスキーマに厳密に従った単一JSONオブジェクトのみを出力してください:
{
  "executiveBrief": "この業種と今回の相談の核心を3行で掴む要約",
  "profitAndCustoms": {
    "moneyFlow": "お金と商流の流れ（誰から誰へ、決済サイト、前受/掛売、中間手数料や外注比率など）",
    "financialBenchmarks": [
      { "metric": "指標名（例：原価率、粗利率、人件費率、FLコストなど。4件）", "standard": "業界の一般的な目安水準", "checkPoint": "経営者に見るべき急所・ズレる原因" }
    ],
    "tradeCustoms": ["業界特有の商習慣・暗黙のルール（4件）"],
    "cashflowTraps": ["利益やキャッシュが溶けやすい典型的な罠（3件）"]
  },
  "terminologyAndTaboos": {
    "jargonList": [
      { "term": "専門用語・業界用語（5〜6件）", "meaning": "未経験でも一発で腹落ちする噛み砕いた解説", "usageExample": "面談での自然な使い方例" }
    ],
    "tabooPhrases": [
      { "ng": "素人扱いされるNG発言・地雷ワード（3〜4件）", "why": "現場の経営者が反発・警戒する理由", "better": "信頼されるプロの言い換え表現" }
    ]
  },
  "trendsAndFactCheck": {
    "latestTrends": ["2026〜2027年の最新業界動向・構造変化（3件）"],
    "regulationsAndPermits": ["関連する主要法令・許認可・コンプライアンス注意点（3件）"],
    "subsidiesAndSupport": ["活用余地のある補助金・税制・公的支援策と注意点（2〜3件）"],
    "factChecks": [
      { "topic": "検証テーマ（計4件）", "status": "verified", "detail": "公的一次情報で確認できる事実と出典名" },
      { "topic": "個別確認テーマ", "status": "needs_check", "detail": "推測で断定せず顧客や最新公募要領で確認すべき前提条件" }
    ],
    "referenceNames": ["参照した省庁・公的統計・法令・業界団体の正式名称リスト"]
  },
  "hypothesesAndQuestions": {
    "realityCheck11": [
      { "viewpoint": "11観点の名称（市場・顧客・競合・価格・売上・粗利・固定費・資金・営業・法規・実現可能性の中から主要な6件）", "priority": "高", "hypothesis": "この業種・相談内容で詰まっている可能性が高い具体的仮説" }
    ],
    "killerQuestions": [
      { "question": "初回30分面談でそのまま聞ける質問文（5〜6問）", "intent": "この質問で見極めるポイント", "watchOut": "こういう回答が出たら深掘りすべき危険/好機サイン" }
    ]
  }
}`;

    const { data, modelUsed } = await callGeminiStructuredJson({
      apiKey,
      prompt,
      temperature: 0.3,
      maxOutputTokens: 6144,
      timeoutMs: 48000,
    });

    return jsonResponse(
      {
        ok: true,
        modelUsed,
        analysis: {
          ...data,
          groundedSources: sources,
          generatedAt: new Date().toISOString(),
        },
      },
      200
    );
  } catch (error) {
    console.error("Advisory analyze error:", error);
    return jsonResponse(
      { error: error?.message || "業界分析の実行中にエラーが発生しました。" },
      500
    );
  }
}
