/**
 * SGO Partners 週次一次情報リサーチ＆完全自動更新 API
 * GET  /api/cron/refresh-industry -> 過去15件のリビジョン履歴（運営者セッション必須）
 * POST /api/cron/refresh-industry -> 自動更新実行／ドライラン／ロールバック（X-Cron-Secret または運営者セッション必須）
 */
import { authenticateAdmin, timingSafeEqualStr } from "../_auth.js";
import { fetchWeeklyOfficialUpdates } from "../_govFeeds.js";
import {
  ensureIndustryRevisionsTable,
  escapeHtml,
  getLatestPublishedGuides,
  validateMergedGuides,
} from "../_industryStore.js";
import {
  callGeminiStructuredJson,
  jsonResponse,
  resolveGeminiKey,
  sanitizeSingleLine,
  sanitizeText,
} from "../advisory/_shared.js";

const DEFAULT_FROM_EMAIL = "SGO Partners <noreply@sgopartners.com>";
const DEFAULT_REPORT_RECIPIENT = "sgopartners@gmail.com";

/**
 * 日本標準時（JST）の YYYY-MM-DD を返す
 */
function getTodayJst() {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

/**
 * Cron 共有シークレットまたは運営者セッションで厳格に認証する
 */
async function authorizeRefreshRequest(request, env) {
  const secretHeader = request.headers.get("X-Cron-Secret") || "";
  const envCronSecret = String(env?.CRON_SECRET || "").trim();
  if (envCronSecret.length >= 16 && secretHeader) {
    const matched = await timingSafeEqualStr(secretHeader.trim(), envCronSecret);
    if (matched) return { ok: true, mode: "cron-secret" };
  }
  const adminSession = await authenticateAdmin(request, env);
  if (adminSession) return { ok: true, mode: "admin-session" };
  return { ok: false, mode: null };
}

/**
 * 1グループ分の Google 検索グラウンディング一次情報調査を実行する
 * - gemini-2.5 系モデルには thinkingBudget: 0 を設定して思考待ち遅延を排除
 * - dryRun 診断用にモデルごとの応答ステータス・所要時間・取得チャンク数を収集する
 */
async function runGroundedGroupSearch({ apiKey, groupLabel, queryScope }) {
  const candidateModels = [
    "gemini-3.5-flash-lite",
    "gemini-3.8-flash",
    "gemini-flash-lite-latest",
    "gemini-flash-latest",
  ];
  const todayJst = getTodayJst();
  const attempts = [];
  const prompt = `あなたは日本の中小企業向け公的一次情報アナリストです。本日は ${todayJst} です。
Google検索を使い、直近1〜2週間以内に公表・施行・閣議決定・改定された「公式一次情報」のみを調べて日本語箇条書きで報告してください。

【調査対象グループ】: ${groupLabel}
【対象省庁・テーマ】: ${queryScope}

厳守事項:
- 政府・省庁（.go.jp）・自治体・公的業界団体の正式発表のみを採用し、推測や民間まとめ記事の未確認情報は書かないこと。
- 必ず「公表日（または施行日）」「省庁・団体名」「正式施策・統計名」「中小企業実務への影響要点」を含めること。
- 直近1〜2週間で特筆すべき新発表がなければ「直近の新規重要発表なし」と正直に記載すること。`;

  for (const model of candidateModels) {
    const startedAt = Date.now();
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 22000);
    const thinkingCfg = model.startsWith("gemini-2.5-")
      ? { thinkingConfig: { thinkingBudget: 0 } }
      : {};
    try {
      const response = await fetch(`${GEMINI_API_BASE}/${model}:generateContent?key=${apiKey}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          tools: [{ google_search: {} }],
          generationConfig: {
            temperature: 0.15,
            maxOutputTokens: 2048,
            ...thinkingCfg,
          },
        }),
        signal: controller.signal,
      });

      const elapsedMs = Date.now() - startedAt;
      if (!response.ok) {
        const errBody = await response.json().catch(() => ({}));
        const errMsg = sanitizeSingleLine(errBody?.error?.message || `HTTP ${response.status}`, 180);
        attempts.push({ model, status: response.status, elapsedMs, chunkCount: 0, queryCount: 0, error: errMsg });
        continue;
      }

      const payload = await response.json();
      const candidate = payload?.candidates?.[0];
      const summary = (candidate?.content?.parts || [])
        .map((p) => (typeof p?.text === "string" ? p.text : ""))
        .join("\n")
        .trim();

      const groundingMeta = candidate?.groundingMetadata || {};
      const chunks = groundingMeta.groundingChunks || [];
      const webSearchQueries = Array.isArray(groundingMeta.webSearchQueries)
        ? groundingMeta.webSearchQueries.slice(0, 8)
        : [];
      const seen = new Set();
      const sources = [];
      for (const ch of chunks) {
        const uri = ch?.web?.uri;
        if (!uri || !/^https?:\/\//i.test(uri) || seen.has(uri)) continue;
        seen.add(uri);
        sources.push({
          title: sanitizeSingleLine(ch?.web?.title || uri, 160),
          url: uri,
        });
        if (sources.length >= 10) break;
      }
      attempts.push({
        model,
        status: response.status,
        elapsedMs,
        chunkCount: sources.length,
        queryCount: webSearchQueries.length,
        summaryLen: summary.length,
        error: "",
      });
      if (summary || sources.length > 0) {
        return { groupLabel, summary, sources, webSearchQueries, attempts };
      }
    } catch (err) {
      attempts.push({
        model,
        status: 0,
        elapsedMs: Date.now() - startedAt,
        chunkCount: 0,
        queryCount: 0,
        error: sanitizeSingleLine(err?.message || "timeout_or_network_error", 160),
      });
    } finally {
      clearTimeout(timeoutId);
    }
  }
  return { groupLabel, summary: "", sources: [], webSearchQueries: [], attempts };
}

/**
 * Resend API 経由で週次更新レポートメールを送信する
 */
async function sendWeeklyReportEmail(env, report) {
  const apiKey = sanitizeSingleLine(env?.RESEND_API_KEY || "", 200);
  if (!apiKey) return { ok: false, skipped: true };

  const fromEmail = sanitizeSingleLine(env?.RESEND_FROM_EMAIL || DEFAULT_FROM_EMAIL, 200);
  const extraRecipients = sanitizeSingleLine(env?.INQUIRY_TO_EMAIL || "", 400)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const toList = Array.from(new Set([DEFAULT_REPORT_RECIPIENT, ...extraRecipients]));

  const updateCount = report.diffSummary.length;
  const subject = report.failed
    ? `【SGO自動更新エラー】業種別AI活用ガイド 週次チェック要確認（${report.verifiedDate}）`
    : `【SGO自動更新】業種別AI活用ガイド 週次チェック完了（更新 ${updateCount}件｜${report.verifiedDate}）`;

  const diffText = updateCount
    ? report.diffSummary
        .map(
          (d, i) =>
            `${i + 1}. ${d.name} (${d.id})\n   理由: ${d.reason}\n   Before: ${d.beforeSummary}\n   After : ${d.afterSummary}\n   出典  : ${d.factSource}`
        )
        .join("\n\n")
    : "今週は公的一次情報に基づく大幅な書き換えが必要な業種はありませんでした（最終検証日のみ更新）。";

  const sourceText = (report.sources || [])
    .slice(0, 10)
    .map((s) => `- ${s.title}: ${s.url}`)
    .join("\n");

  const text = [
    `SGO Partners 業種別・経営課題とAI活用ガイド 週次自動更新レポート`,
    `検証日: ${report.verifiedDate} / 実行元: ${report.triggerSource} / リビジョン: #${report.revisionId || "-"}`,
    "",
    report.failed ? `【エラー詳細】\n${report.errorMessage}` : `【今週の総括】\n${report.weeklyHeadline}`,
    "",
    "【更新された業種（Before / After）】",
    diffText,
    "",
    sourceText ? `【参照した一次情報リンク】\n${sourceText}` : "",
    "",
    "------------------------------------------",
    "履歴確認・ワンクリック差し戻し: https://sgopartners.com/admin/advisory",
    "公開ガイド確認: https://sgopartners.com/industry-guide",
  ]
    .filter((line) => line !== "")
    .join("\n");

  const diffRowsHtml = updateCount
    ? report.diffSummary
        .map(
          (d) => `
      <tr>
        <td style="padding:10px;border:1px solid #e4e4e7;font-size:13px;font-weight:600;color:#09090b;vertical-align:top;">${escapeHtml(d.name)}</td>
        <td style="padding:10px;border:1px solid #e4e4e7;font-size:12px;color:#3f3f46;vertical-align:top;">
          <div><strong>理由:</strong> ${escapeHtml(d.reason)}</div>
          <div style="margin-top:4px;color:#71717a;"><strong>Before:</strong> ${escapeHtml(d.beforeSummary)}</div>
          <div style="margin-top:4px;color:#059669;"><strong>After:</strong> ${escapeHtml(d.afterSummary)}</div>
          <div style="margin-top:4px;font-size:11px;color:#52525b;">出典: ${escapeHtml(d.factSource)}</div>
        </td>
      </tr>`
        )
        .join("")
    : `<tr><td colspan="2" style="padding:12px;border:1px solid #e4e4e7;font-size:13px;color:#52525b;">今週は公的一次情報に基づく大幅な書き換えが必要な業種はありませんでした（最終検証日のみ更新）。</td></tr>`;

  const sourceListHtml = (report.sources || [])
    .slice(0, 10)
    .map(
      (s) =>
        `<li style="margin-bottom:4px;"><a href="${escapeHtml(s.url)}" style="color:#1d4ed8;">${escapeHtml(s.title)}</a></li>`
    )
    .join("");

  const html = `<!doctype html>
<html lang="ja">
<body style="margin:0;padding:24px;background:#f5f5f2;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','Noto Sans JP',sans-serif;color:#18181b;">
  <div style="max-width:680px;margin:0 auto;background:#ffffff;border:1px solid #e4e4e7;">
    <div style="background:${report.failed ? "#991b1b" : "#09090b"};color:#ffffff;padding:18px 22px;">
      <div style="font-size:11px;letter-spacing:0.14em;color:#a1a1aa;">SGO PARTNERS / WEEKLY AUTO UPDATE</div>
      <h1 style="margin:6px 0 0;font-size:18px;">${report.failed ? "週次自動更新でエラーが発生しました" : `業種別ガイド 週次チェック完了（更新 ${updateCount}件）`}</h1>
    </div>
    <div style="padding:22px;">
      <p style="margin:0 0 12px;font-size:13px;color:#52525b;">
        検証日: <strong>${escapeHtml(report.verifiedDate)}</strong> ｜ 実行元: ${escapeHtml(report.triggerSource)} ｜ リビジョン: #${escapeHtml(report.revisionId || "-")}
      </p>
      <p style="margin:0 0 18px;padding:12px;background:#fafafa;border-left:3px solid ${report.failed ? "#dc2626" : "#059669"};font-size:13px;line-height:1.7;">
        ${escapeHtml(report.failed ? report.errorMessage : report.weeklyHeadline)}
      </p>
      <table style="width:100%;border-collapse:collapse;margin-bottom:18px;">
        <tr>
          <th style="width:30%;text-align:left;padding:8px 10px;border:1px solid #e4e4e7;background:#f4f4f5;font-size:12px;">業種名</th>
          <th style="text-align:left;padding:8px 10px;border:1px solid #e4e4e7;background:#f4f4f5;font-size:12px;">更新内容・一次情報根拠</th>
        </tr>
        ${diffRowsHtml}
      </table>
      ${sourceListHtml ? `<div style="font-size:12px;font-weight:600;margin-bottom:6px;">参照した一次情報リンク</div><ul style="margin:0 0 18px;padding-left:18px;font-size:12px;">${sourceListHtml}</ul>` : ""}
      <div style="padding-top:14px;border-top:1px solid #e4e4e7;font-size:12px;color:#52525b;">
        <a href="https://sgopartners.com/industry-guide" style="color:#09090b;margin-right:16px;">公開ガイドを見る</a>
        <a href="https://sgopartners.com/admin/advisory" style="color:#1d4ed8;">管理画面（履歴・ロールバック）</a>
      </div>
    </div>
  </div>
</body>
</html>`;

  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: fromEmail,
        to: toList,
        subject,
        text,
        html,
      }),
    });
    return { ok: res.ok, status: res.status };
  } catch (err) {
    console.error("Weekly report email error:", err);
    return { ok: false, error: String(err?.message || err) };
  }
}

export async function onRequestGet({ request, env }) {
  const session = await authenticateAdmin(request, env);
  if (!session) {
    return jsonResponse({ error: "認証が必要です。" }, 401);
  }

  if (!env?.DB) {
    return jsonResponse({ revisions: [] }, 200);
  }

  try {
    await ensureIndustryRevisionsTable(env.DB);
    const { results } = await env.DB.prepare(
      `SELECT id, verified_date, diff_summary_json, sources_json, trigger_source, status, created_at
       FROM industry_guide_revisions
       ORDER BY id DESC
       LIMIT 15`
    ).all();

    const revisions = (results || []).map((row) => {
      let diffSummary = [];
      let sources = [];
      try {
        diffSummary = JSON.parse(row.diff_summary_json || "[]");
      } catch {
        diffSummary = [];
      }
      try {
        sources = JSON.parse(row.sources_json || "[]");
      } catch {
        sources = [];
      }
      return {
        id: row.id,
        verifiedDate: row.verified_date,
        diffSummary: Array.isArray(diffSummary) ? diffSummary : [],
        sources: Array.isArray(sources) ? sources : [],
        triggerSource: row.trigger_source,
        status: row.status,
        createdAt: row.created_at,
      };
    });

    return jsonResponse({ revisions }, 200);
  } catch (error) {
    console.error("List revisions error:", error);
    return jsonResponse({ error: "更新履歴の取得に失敗しました。" }, 500);
  }
}

export async function onRequestPost({ request, env }) {
  const auth = await authorizeRefreshRequest(request, env);
  if (!auth.ok) {
    return jsonResponse({ error: "認証が必要です。" }, 401);
  }

  const body = await request.json().catch(() => ({}));
  const dryRun = Boolean(body?.dryRun);
  const rollbackToId = body?.rollbackToId ? Number(body.rollbackToId) : null;
  const triggerSource = sanitizeSingleLine(body?.triggerSource || auth.mode || "cron", 40);
  const verifiedDate = getTodayJst();

  if (!env?.DB && !dryRun) {
    return jsonResponse({ error: "クラウドDB（D1）が利用できません。" }, 500);
  }

  // --- ロールバックモード ---
  if (rollbackToId && Number.isFinite(rollbackToId)) {
    try {
      await ensureIndustryRevisionsTable(env.DB);
      const targetRow = await env.DB.prepare(
        `SELECT * FROM industry_guide_revisions WHERE id = ?`
      )
        .bind(rollbackToId)
        .first();
      if (!targetRow) {
        return jsonResponse({ error: "指定されたリビジョンが見つかりません。" }, 404);
      }
      const restoredGuides = JSON.parse(targetRow.guides_json);
      const latest = await getLatestPublishedGuides(env.DB);
      const check = validateMergedGuides(latest.guides, restoredGuides);
      if (!check.ok) {
        return jsonResponse({ error: "復元データの検証に失敗しました。", details: check.errors }, 400);
      }

      const now = new Date().toISOString();
      const summary = [
        {
          id: "rollback",
          name: `世代 #${rollbackToId} へ復元`,
          reason: `管理画面からリビジョン #${rollbackToId}（検証日: ${targetRow.verified_date}）の状態へロールバック`,
          beforeSummary: `リビジョン #${latest.revisionId || "baseline"}`,
          afterSummary: `リビジョン #${rollbackToId}`,
          factSource: "管理者ロールバック操作",
        },
      ];

      const ins = await env.DB.prepare(
        `INSERT INTO industry_guide_revisions
         (verified_date, guides_json, diff_summary_json, sources_json, trigger_source, status, created_at)
         VALUES (?, ?, ?, ?, 'rollback', 'published', ?)`
      )
        .bind(
          targetRow.verified_date,
          targetRow.guides_json,
          JSON.stringify(summary),
          targetRow.sources_json || "[]",
          now
        )
        .run();

      return jsonResponse({
        ok: true,
        rolledBackTo: rollbackToId,
        revisionId: ins?.meta?.last_row_id || null,
        verifiedDate: targetRow.verified_date,
      });
    } catch (error) {
      console.error("Rollback error:", error);
      return jsonResponse({ error: "ロールバック処理に失敗しました。" }, 500);
    }
  }

  // --- 週次一次情報リサーチ＆自動更新モード ---
  const apiKey = resolveGeminiKey(env);
  if (!apiKey) {
    return jsonResponse({ error: "GEMINI_API_KEY が設定されていません。" }, 500);
  }

  try {
    const currentData = await getLatestPublishedGuides(env?.DB);

    // 政府6省庁公式RSS/Atom＋Google News (site:go.jp) から実在の一次情報を並列直接取得
    const officialFeedResult = await fetchWeeklyOfficialUpdates();
    const allSources = officialFeedResult.sources || [];

    const digestForModel = currentData.guides.map((g) => ({
      id: g.id,
      name: g.name,
      summaryTag: g.summaryTag,
      realityPain: g.realityPain,
      factSource: g.factSource,
    }));

    const patchPrompt = `あなたは SGO Partners の「業種別・経営課題とAI活用ガイド（全${currentData.guides.length}業種）」の厳格なファクトチェック編集長です。
本日は ${verifiedDate} です。
以下の【政府・省庁公式RSSから直接取得した最新一次情報一覧】と【現行データ一覧】を突き合わせ、**政府・省庁・公式団体の正式発表により実質的な書き換えが必要な業種のみ**差分パッチを作成してください。

厳守ルール:
1. 下記リストに実在する公式発表に基づく更新のみを採用すること。推測・噂・未確認情報での書き換えは厳禁。
2. 今週、実質的な変更がない業種は絶対に含めないこと（変更不要な週は updates を空配列 [] にする）。
3. 更新する業種は重要度の高いものから最大6業種まで。
4. 既存の id と一字一句完全一致させること。
5. 各文章は SGO Partners 独自の経営実務トーン（外部文章の丸コピー禁止）で簡潔かつ正確に書くこと。
6. 各フィールドの文字数制約: realityPain 50〜260文字 / firstAction 40〜220文字 / ownerLine 30〜180文字 / hiddenTopics 配列3件。

【政府・省庁公式RSSから直接取得した最新一次情報一覧（計${officialFeedResult.totalItems}件）】
${officialFeedResult.summaryText || "（取得できた新規発表なし）"}

【現行${currentData.guides.length}業種データ】
${JSON.stringify(digestForModel)}

必ず以下のJSONオブジェクト形式のみを出力してください:
{
  "weeklyHeadline": "今週の中小企業・公的動向の総括（1〜2文）",
  "updates": [
    {
      "id": "既存業種ID",
      "reason": "更新理由（どの省庁のどの発表・数値が変わったか）",
      "beforeSummary": "変更前の要点（1文）",
      "afterSummary": "変更後の要点（1文）",
      "realityPain": "更新後の課題本文",
      "firstAction": "更新後の最初の一手",
      "ownerLine": "更新後の判断ライン",
      "hiddenTopics": ["個別設計テーマ1", "個別設計テーマ2", "個別設計テーマ3"],
      "factSource": "参照した公的一次情報（省庁名・正式資料名・年月）"
    }
  ]
}`;

    const { data: patchResult, modelUsed } = await callGeminiStructuredJson({
      apiKey,
      prompt: patchPrompt,
      temperature: 0.2,
      maxOutputTokens: 8192,
    });

    const weeklyHeadline = sanitizeText(
      patchResult?.weeklyHeadline || "今週の公的一次情報を確認し、現行データの妥当性を検証しました。",
      500
    );
    const rawUpdates = Array.isArray(patchResult?.updates) ? patchResult.updates.slice(0, 6) : [];

    // 既存38業種へ差分パッチを安全に適用
    const guideMap = new Map(currentData.guides.map((g) => [g.id, { ...g }]));
    const appliedDiffs = [];
    const skippedReasons = [];

    for (const u of rawUpdates) {
      const target = guideMap.get(u?.id);
      if (!target) {
        skippedReasons.push(`未知IDスキップ: ${String(u?.id || "")}`);
        continue;
      }

      const candidate = {
        ...target,
        realityPain: sanitizeText(u.realityPain || target.realityPain, 400),
        firstAction: sanitizeText(u.firstAction || target.firstAction, 350),
        ownerLine: sanitizeText(u.ownerLine || target.ownerLine, 300),
        factSource: sanitizeSingleLine(u.factSource || target.factSource, 220),
        hiddenTopics:
          Array.isArray(u.hiddenTopics) && u.hiddenTopics.length >= 2
            ? u.hiddenTopics.slice(0, 4).map((t) => sanitizeSingleLine(t, 120)).filter(Boolean)
            : target.hiddenTopics,
        updatedAt: verifiedDate,
      };

      // 単体レベルでも品質制約を満たしている場合のみ採用
      const singleCheck = validateMergedGuides([target], [candidate]);
      if (!singleCheck.ok) {
        skippedReasons.push(`${target.id}: ${singleCheck.errors.join(", ")}`);
        continue;
      }

      guideMap.set(target.id, candidate);
      appliedDiffs.push({
        id: target.id,
        name: target.name,
        reason: sanitizeSingleLine(u.reason || "最新一次情報反映", 220),
        beforeSummary: sanitizeSingleLine(u.beforeSummary || "", 200),
        afterSummary: sanitizeSingleLine(u.afterSummary || "", 200),
        factSource: candidate.factSource,
      });
    }

    const mergedGuides = currentData.guides.map((g) => guideMap.get(g.id));
    const finalValidation = validateMergedGuides(currentData.guides, mergedGuides);

    if (!finalValidation.ok) {
      if (!dryRun) {
        await sendWeeklyReportEmail(env, {
          failed: true,
          verifiedDate,
          triggerSource,
          diffSummary: [],
          sources: allSources,
          errorMessage: `安全検証ゲート不合格のため本番反映を自動中止しました: ${finalValidation.errors.join(" / ")}`,
        });
      }
      return jsonResponse(
        {
          ok: false,
          error: "安全検証ゲートで不合格となったため更新を中止しました。",
          validationErrors: finalValidation.errors,
        },
        500
      );
    }

    if (dryRun) {
      return jsonResponse({
        ok: true,
        dryRun: true,
        modelUsed,
        verifiedDate,
        weeklyHeadline,
        updatedCount: appliedDiffs.length,
        diffSummary: appliedDiffs,
        skippedReasons,
        sourceCount: allSources.length,
        sources: allSources,
        diagnostics: {
          feeds: officialFeedResult.feedDiagnostics,
          totalItems: officialFeedResult.totalItems,
        },
      });
    }

    await ensureIndustryRevisionsTable(env.DB);
    const now = new Date().toISOString();
    const insertRes = await env.DB.prepare(
      `INSERT INTO industry_guide_revisions
       (verified_date, guides_json, diff_summary_json, sources_json, trigger_source, status, created_at)
       VALUES (?, ?, ?, ?, ?, 'published', ?)`
    )
      .bind(
        verifiedDate,
        JSON.stringify(mergedGuides),
        JSON.stringify(appliedDiffs),
        JSON.stringify(allSources),
        triggerSource,
        now
      )
      .run();

    const newRevisionId = insertRes?.meta?.last_row_id || null;
    const mailResult = await sendWeeklyReportEmail(env, {
      failed: false,
      verifiedDate,
      triggerSource,
      revisionId: newRevisionId,
      weeklyHeadline,
      diffSummary: appliedDiffs,
      sources: allSources,
    });

    return jsonResponse({
      ok: true,
      dryRun: false,
      modelUsed,
      revisionId: newRevisionId,
      verifiedDate,
      weeklyHeadline,
      updatedCount: appliedDiffs.length,
      diffSummary: appliedDiffs,
      skippedReasons,
      sourceCount: allSources.length,
      mailSent: Boolean(mailResult?.ok),
    });
  } catch (error) {
    console.error("Weekly industry refresh error:", error);
    if (!dryRun) {
      await sendWeeklyReportEmail(env, {
        failed: true,
        verifiedDate,
        triggerSource,
        diffSummary: [],
        sources: [],
        errorMessage: error?.message || "予期せぬエラーが発生しました。",
      });
    }
    return jsonResponse(
      { ok: false, error: error?.message || "週次更新処理に失敗しました。" },
      500
    );
  }
}
