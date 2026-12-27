/**
 * SGO Advisory Studio - 個別案件の取得・部分更新・削除 API
 * GET    /api/advisory/cases/:id
 * PATCH  /api/advisory/cases/:id
 * DELETE /api/advisory/cases/:id
 */
import { authenticateAdmin } from "../../_auth.js";
import {
  ensureAdvisoryTable,
  formatCaseRow,
  jsonResponse,
  sanitizeSingleLine,
  sanitizeText,
} from "../_shared.js";

const VALID_STATUSES = ["draft", "analyzed", "proposed", "archived"];

function parseId(params) {
  const numericId = Number(params?.id);
  return Number.isFinite(numericId) && numericId > 0 ? numericId : null;
}

export async function onRequestGet({ params, request, env }) {
  const session = await authenticateAdmin(request, env);
  if (!session) {
    return jsonResponse({ error: "認証が必要です。" }, 401);
  }
  const caseId = parseId(params);
  if (!caseId) {
    return jsonResponse({ error: "不正な案件IDです。" }, 400);
  }
  if (!env.DB) {
    return jsonResponse({ error: "クラウドDB（D1）が設定されていません。" }, 500);
  }

  try {
    await ensureAdvisoryTable(env.DB);
    const row = await env.DB.prepare(`SELECT * FROM advisory_cases WHERE id = ?`)
      .bind(caseId)
      .first();
    if (!row) {
      return jsonResponse({ error: "該当する案件が見つかりません。" }, 404);
    }
    return jsonResponse({ item: formatCaseRow(row) }, 200);
  } catch (error) {
    console.error("Advisory case get error:", error);
    return jsonResponse({ error: "案件の取得に失敗しました。" }, 500);
  }
}

export async function onRequestPatch({ params, request, env }) {
  const session = await authenticateAdmin(request, env);
  if (!session) {
    return jsonResponse({ error: "認証が必要です。" }, 401);
  }
  const caseId = parseId(params);
  if (!caseId) {
    return jsonResponse({ error: "不正な案件IDです。" }, 400);
  }
  if (!env.DB) {
    return jsonResponse({ error: "クラウドDB（D1）が設定されていません。" }, 500);
  }

  try {
    await ensureAdvisoryTable(env.DB);
    const existing = await env.DB.prepare(`SELECT id FROM advisory_cases WHERE id = ?`)
      .bind(caseId)
      .first();
    if (!existing) {
      return jsonResponse({ error: "該当する案件が見つかりません。" }, 404);
    }

    const body = await request.json().catch(() => ({}));
    const sets = [];
    const bindings = [];

    if (body.clientName !== undefined) {
      sets.push("client_name = ?");
      bindings.push(sanitizeSingleLine(body.clientName || "新規相談案件", 150));
    }
    if (body.industryId !== undefined) {
      sets.push("industry_id = ?");
      bindings.push(sanitizeSingleLine(body.industryId || "custom", 80));
    }
    if (body.industryName !== undefined) {
      sets.push("industry_name = ?");
      bindings.push(sanitizeSingleLine(body.industryName, 150));
    }
    if (body.companyScale !== undefined) {
      sets.push("company_scale = ?");
      bindings.push(sanitizeSingleLine(body.companyScale, 40));
    }
    if (body.consultationMemo !== undefined) {
      sets.push("consultation_memo = ?");
      bindings.push(sanitizeText(body.consultationMemo, 6000));
    }
    if (body.ownerNotes !== undefined) {
      sets.push("owner_notes = ?");
      bindings.push(sanitizeText(body.ownerNotes, 6000));
    }
    if (body.analysis !== undefined) {
      sets.push("analysis_json = ?");
      bindings.push(body.analysis ? JSON.stringify(body.analysis) : null);
    }
    if (body.proposal !== undefined) {
      sets.push("proposal_json = ?");
      bindings.push(body.proposal ? JSON.stringify(body.proposal) : null);
    }
    if (body.qaHistory !== undefined) {
      sets.push("qa_history_json = ?");
      bindings.push(Array.isArray(body.qaHistory) ? JSON.stringify(body.qaHistory.slice(-40)) : "[]");
    }
    if (body.status !== undefined && VALID_STATUSES.includes(body.status)) {
      sets.push("status = ?");
      bindings.push(body.status);
    }

    sets.push("updated_at = ?");
    bindings.push(new Date().toISOString());
    bindings.push(caseId);

    await env.DB.prepare(
      `UPDATE advisory_cases SET ${sets.join(", ")} WHERE id = ?`
    )
      .bind(...bindings)
      .run();

    const updated = await env.DB.prepare(`SELECT * FROM advisory_cases WHERE id = ?`)
      .bind(caseId)
      .first();

    return jsonResponse({ ok: true, item: formatCaseRow(updated) }, 200);
  } catch (error) {
    console.error("Advisory case patch error:", error);
    return jsonResponse({ error: "案件の更新に失敗しました。" }, 500);
  }
}

export async function onRequestDelete({ params, request, env }) {
  const session = await authenticateAdmin(request, env);
  if (!session) {
    return jsonResponse({ error: "認証が必要です。" }, 401);
  }
  const caseId = parseId(params);
  if (!caseId) {
    return jsonResponse({ error: "不正な案件IDです。" }, 400);
  }
  if (!env.DB) {
    return jsonResponse({ error: "クラウドDB（D1）が設定されていません。" }, 500);
  }

  try {
    await ensureAdvisoryTable(env.DB);
    await env.DB.prepare(`DELETE FROM advisory_cases WHERE id = ?`).bind(caseId).run();
    return jsonResponse({ ok: true, id: caseId }, 200);
  } catch (error) {
    console.error("Advisory case delete error:", error);
    return jsonResponse({ error: "案件の削除に失敗しました。" }, 500);
  }
}
