/**
 * SGO Advisory Studio - 案件一覧取得・新規保存・更新 API
 * GET  /api/advisory/cases          -> 案件一覧（最大100件）
 * GET  /api/advisory/cases?id=123   -> 単一案件のフルデータ
 * POST /api/advisory/cases          -> 案件の作成または上書き保存
 */
import { authenticateAdmin } from "../_auth.js";
import {
  ensureAdvisoryTable,
  formatCaseRow,
  jsonResponse,
  sanitizeSingleLine,
  sanitizeText,
} from "./_shared.js";

const VALID_STATUSES = ["draft", "analyzed", "proposed", "archived"];

export async function onRequestGet({ request, env }) {
  const session = await authenticateAdmin(request, env);
  if (!session) {
    return jsonResponse({ error: "認証が必要です。" }, 401);
  }

  if (!env.DB) {
    return jsonResponse({ cases: [] }, 200);
  }

  try {
    await ensureAdvisoryTable(env.DB);
    const url = new URL(request.url);
    const singleId = url.searchParams.get("id");

    if (singleId) {
      const numericId = Number(singleId);
      if (!Number.isFinite(numericId)) {
        return jsonResponse({ error: "不正な案件IDです。" }, 400);
      }
      const row = await env.DB.prepare(
        `SELECT * FROM advisory_cases WHERE id = ?`
      )
        .bind(numericId)
        .first();
      if (!row) {
        return jsonResponse({ error: "該当する案件が見つかりません。" }, 404);
      }
      return jsonResponse({ item: formatCaseRow(row) }, 200);
    }

    const { results } = await env.DB.prepare(
      `SELECT
         id,
         inquiry_id,
         client_name,
         industry_id,
         industry_name,
         company_scale,
         consultation_memo,
         owner_notes,
         status,
         created_at,
         updated_at,
         (analysis_json IS NOT NULL) AS has_analysis,
         (proposal_json IS NOT NULL) AS has_proposal
       FROM advisory_cases
       ORDER BY updated_at DESC
       LIMIT 100`
    ).all();

    const cases = (results || []).map((row) => ({
      id: row.id,
      inquiryId: row.inquiry_id ?? null,
      clientName: row.client_name,
      industryId: row.industry_id || "custom",
      industryName: row.industry_name,
      companyScale: row.company_scale || "1-5",
      consultationMemo: row.consultation_memo || "",
      ownerNotes: row.owner_notes || "",
      status: row.status || "draft",
      hasAnalysis: Boolean(row.has_analysis),
      hasProposal: Boolean(row.has_proposal),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));

    return jsonResponse({ cases }, 200);
  } catch (error) {
    console.error("Advisory cases fetch error:", error);
    return jsonResponse({ error: "案件データの取得に失敗しました。" }, 500);
  }
}

export async function onRequestPost({ request, env }) {
  const session = await authenticateAdmin(request, env);
  if (!session) {
    return jsonResponse({ error: "認証が必要です。" }, 401);
  }

  if (!env.DB) {
    return jsonResponse({ error: "クラウドDB（D1）が設定されていません。" }, 500);
  }

  try {
    await ensureAdvisoryTable(env.DB);
    const body = await request.json().catch(() => ({}));
    const now = new Date().toISOString();

    const numericId = body.id ? Number(body.id) : null;
    const inquiryId = body.inquiryId ? Number(body.inquiryId) : null;
    const clientName = sanitizeSingleLine(body.clientName || "新規相談案件", 150) || "新規相談案件";
    const industryId = sanitizeSingleLine(body.industryId || "custom", 80) || "custom";
    const industryName = sanitizeSingleLine(body.industryName, 150);
    const companyScale = sanitizeSingleLine(body.companyScale || "1-5", 40) || "1-5";
    const consultationMemo = sanitizeText(body.consultationMemo || "", 6000);
    const ownerNotes = sanitizeText(body.ownerNotes || "", 6000);
    const status = VALID_STATUSES.includes(body.status) ? body.status : "draft";

    if (!industryName) {
      return jsonResponse({ error: "業種名を入力してください。" }, 400);
    }

    const analysisJson =
      body.analysis && typeof body.analysis === "object"
        ? JSON.stringify(body.analysis)
        : null;
    const proposalJson =
      body.proposal && typeof body.proposal === "object"
        ? JSON.stringify(body.proposal)
        : null;
    const qaHistoryJson = Array.isArray(body.qaHistory)
      ? JSON.stringify(body.qaHistory.slice(-40))
      : "[]";

    if (numericId && Number.isFinite(numericId)) {
      await env.DB.prepare(
        `UPDATE advisory_cases
         SET inquiry_id = ?,
             client_name = ?,
             industry_id = ?,
             industry_name = ?,
             company_scale = ?,
             consultation_memo = ?,
             owner_notes = ?,
             analysis_json = COALESCE(?, analysis_json),
             proposal_json = COALESCE(?, proposal_json),
             qa_history_json = ?,
             status = ?,
             updated_at = ?
         WHERE id = ?`
      )
        .bind(
          Number.isFinite(inquiryId) ? inquiryId : null,
          clientName,
          industryId,
          industryName,
          companyScale,
          consultationMemo,
          ownerNotes,
          analysisJson,
          proposalJson,
          qaHistoryJson,
          status,
          now,
          numericId
        )
        .run();

      const updatedRow = await env.DB.prepare(
        `SELECT * FROM advisory_cases WHERE id = ?`
      )
        .bind(numericId)
        .first();
      if (updatedRow) {
        return jsonResponse({ ok: true, item: formatCaseRow(updatedRow) }, 200);
      }
    }

    const insertResult = await env.DB.prepare(
      `INSERT INTO advisory_cases (
        inquiry_id, client_name, industry_id, industry_name, company_scale,
        consultation_memo, owner_notes, analysis_json, proposal_json,
        qa_history_json, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        Number.isFinite(inquiryId) ? inquiryId : null,
        clientName,
        industryId,
        industryName,
        companyScale,
        consultationMemo,
        ownerNotes,
        analysisJson,
        proposalJson,
        qaHistoryJson,
        status,
        now,
        now
      )
      .run();

    const newId = insertResult?.meta?.last_row_id;
    const insertedRow = await env.DB.prepare(
      `SELECT * FROM advisory_cases WHERE id = ?`
    )
      .bind(newId)
      .first();

    return jsonResponse({ ok: true, item: formatCaseRow(insertedRow) }, 201);
  } catch (error) {
    console.error("Advisory case save error:", error);
    return jsonResponse({ error: "案件データの保存に失敗しました。" }, 500);
  }
}
