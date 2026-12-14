import { authenticateAdmin } from "./_auth.js";

const VALID_EMPLOYEE_COUNTS = ["individual", "1-5", "6-20", "21-50", "51-100", "101-plus"];
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DEFAULT_TO_EMAIL = "info@sgopartners.jp";
const DEFAULT_FROM_EMAIL = "SGO Partners <noreply@sgopartners.com>";

/**
 * 制御文字を除去して安全な文字列へ整形する
 */
function sanitize(str = "", maxLen = 1000) {
  return String(str).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim().slice(0, maxLen);
}

/**
 * 改行を除去して1行テキストへ整形する
 */
function sanitizeSingleLine(str = "", maxLen = 200) {
  return sanitize(str, maxLen).replace(/[\r\n]+/g, " ");
}

/**
 * HTMLメール用のエスケープ処理
 */
function escapeHtml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * 通知メールの件名・プレーンテキスト・HTML本文を生成する
 */
function buildNotificationEmail(data) {
  const sourceLabel =
    data.source === "corporate"
      ? "コーポレートページ (/corporate)"
      : data.source === "industry-guide"
      ? "業種別ガイド (/industry-guide)"
      : "トップページ (/)";

  const jstTime = new Date(data.createdAt).toLocaleString("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });

  const subject = `【HPお問い合わせ】${data.companyName} ${data.fullName}様より (ID: ${data.inquiryId})`;

  const text = [
    "SGO Partners Webサイトより新しいお問い合わせがありました。",
    "（※このメールにそのまま返信すると、お問い合わせ者のメールアドレス宛に返信できます）",
    "",
    "==========================================",
    `受付ID      : ${data.inquiryId}`,
    `受付日時    : ${jstTime} (JST)`,
    `送信元ページ: ${sourceLabel}`,
    `お名前      : ${data.fullName}`,
    `会社名・屋号: ${data.companyName}`,
    `メール      : ${data.email}`,
    `ご希望形式  : ${data.contactMethod || "未指定"}`,
    `ご相談テーマ: ${data.topics.join(" / ")}`,
    data.phone ? `電話番号    : ${data.phone}` : null,
    data.availableHours ? `連絡可能時間: ${data.availableHours}` : null,
    "==========================================",
    "",
    "【お問い合わせ内容】",
    data.message,
    "",
    "------------------------------------------",
    "管理画面: https://sgopartners.com/admin",
  ]
    .filter((line) => line !== null)
    .join("\n");

  const rows = [
    ["受付ID", `#${data.inquiryId}`],
    ["受付日時", `${jstTime} (JST)`],
    ["送信元ページ", sourceLabel],
    ["お名前", data.fullName],
    ["会社名・屋号", data.companyName],
    ["メールアドレス", data.email],
    ["ご希望の進め方", data.contactMethod || "未指定"],
    ["ご相談テーマ", data.topics.join(" / ")],
    ...(data.phone ? [["電話番号", data.phone]] : []),
    ...(data.availableHours ? [["連絡可能時間", data.availableHours]] : []),
  ];

  const rowsHtml = rows
    .map(
      ([label, val]) => `
        <tr>
          <th style="text-align:left;padding:10px 14px;border-bottom:1px solid #e4e4e7;background:#f4f4f5;color:#52525b;font-size:12px;width:140px;vertical-align:top;">${escapeHtml(label)}</th>
          <td style="padding:10px 14px;border-bottom:1px solid #e4e4e7;color:#18181b;font-size:14px;line-height:1.6;">${escapeHtml(val)}</td>
        </tr>`
    )
    .join("");

  const html = `
<!DOCTYPE html>
<html lang="ja">
<body style="margin:0;padding:24px;background:#f5f5f2;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','Hiragino Sans','Noto Sans JP',sans-serif;color:#18181b;">
  <div style="max-width:640px;margin:0 auto;background:#ffffff;border:1px solid #e4e4e7;">
    <div style="background:#09090b;color:#ffffff;padding:20px 24px;">
      <div style="font-size:11px;letter-spacing:0.16em;color:#a1a1aa;">SGO PARTNERS / NEW INQUIRY</div>
      <h1 style="margin:8px 0 0;font-size:18px;font-weight:500;">Webサイトより新しいお問い合わせがありました</h1>
    </div>
    <div style="padding:24px;">
      <p style="margin:0 0 16px;font-size:13px;color:#52525b;line-height:1.7;">
        このメールにそのまま返信すると、お問い合わせ者（<strong>${escapeHtml(data.email)}</strong>）宛に返信されます。
      </p>
      <table style="width:100%;border-collapse:collapse;border-top:1px solid #e4e4e7;margin-bottom:24px;">
        ${rowsHtml}
      </table>
      <div style="font-size:12px;font-weight:600;color:#52525b;margin-bottom:8px;">お問い合わせ内容</div>
      <div style="padding:16px;background:#fafafa;border:1px solid #e4e4e7;font-size:14px;line-height:1.8;white-space:pre-wrap;color:#18181b;">${escapeHtml(data.message)}</div>
      <div style="margin-top:24px;padding-top:16px;border-top:1px solid #e4e4e7;font-size:12px;color:#71717a;">
        管理画面で確認する: <a href="https://sgopartners.com/admin" style="color:#18181b;">https://sgopartners.com/admin</a>
      </div>
    </div>
  </div>
</body>
</html>`.trim();

  return { subject, text, html };
}

/**
 * Resend API を用いて通知メールを送信する
 */
async function sendViaResend(env, mailData) {
  const apiKey = sanitizeSingleLine(env?.RESEND_API_KEY || "", 200);
  if (!apiKey) {
    return { ok: false, provider: "resend", skipped: true, error: "RESEND_API_KEY is not configured" };
  }

  const fromEmail = sanitizeSingleLine(env?.RESEND_FROM_EMAIL || DEFAULT_FROM_EMAIL, 200);
  const toList = sanitizeSingleLine(env?.INQUIRY_TO_EMAIL || DEFAULT_TO_EMAIL, 500)
    .split(",")
    .map((addr) => addr.trim())
    .filter(Boolean);

  const { subject, text, html } = buildNotificationEmail(mailData);

  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: fromEmail,
        to: toList,
        reply_to: mailData.email,
        subject,
        text,
        html,
      }),
    });

    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.error("Resend email notification failed:", response.status, JSON.stringify(result));
      return {
        ok: false,
        provider: "resend",
        status: response.status,
        error: result?.message || `Resend HTTP ${response.status}`,
      };
    }

    return { ok: true, provider: "resend", messageId: result?.id || null };
  } catch (error) {
    console.error("Resend fetch error:", error);
    return { ok: false, provider: "resend", error: String(error?.message || error) };
  }
}

/**
 * Resend APIキー未設定時の過渡期フォールバック（FormSubmit に必須ヘッダーを付与して送信）
 */
async function sendViaFormSubmitFallback(request, env, mailData) {
  const toEmail = sanitizeSingleLine(env?.INQUIRY_TO_EMAIL || DEFAULT_TO_EMAIL, 254).split(",")[0].trim();
  const referer = request.headers.get("Referer") || "https://sgopartners.com/";
  const origin = request.headers.get("Origin") || "https://sgopartners.com";
  const { subject } = buildNotificationEmail(mailData);

  try {
    const response = await fetch(`https://formsubmit.co/ajax/${encodeURIComponent(toEmail)}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Referer: referer,
        Origin: origin,
        "User-Agent": request.headers.get("User-Agent") || "Mozilla/5.0 (compatible; SGOPartners/1.0)",
      },
      body: JSON.stringify({
        name: mailData.fullName,
        company: mailData.companyName,
        email: mailData.email,
        topics: mailData.topics.join(", "),
        contactMethod: mailData.contactMethod || "未指定",
        message: mailData.message,
        _subject: subject,
        _url: referer,
        _captcha: "false",
      }),
    });

    const result = await response.json().catch(() => ({}));
    const isSuccess = response.ok && (result?.success === true || result?.success === "true");
    if (!isSuccess) {
      console.error("FormSubmit fallback failed:", response.status, JSON.stringify(result));
      return {
        ok: false,
        provider: "formsubmit-fallback",
        status: response.status,
        error: result?.message || `FormSubmit HTTP ${response.status}`,
      };
    }

    return { ok: true, provider: "formsubmit-fallback" };
  } catch (error) {
    console.error("FormSubmit fallback error:", error);
    return { ok: false, provider: "formsubmit-fallback", error: String(error?.message || error) };
  }
}

/**
 * 問い合わせテーブルが存在しない場合に自動作成する
 */
async function ensureInquiriesTable(db) {
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS consultation_inquiries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      full_name TEXT NOT NULL,
      company_name TEXT NOT NULL,
      email TEXT NOT NULL,
      employee_count TEXT NOT NULL,
      topics TEXT NOT NULL,
      message TEXT NOT NULL,
      contact_method TEXT,
      phone TEXT,
      available_hours TEXT,
      privacy_accepted INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'new',
      created_at TEXT NOT NULL
    )
  `).run();
}

export async function onRequestPost({ request, env }) {
  try {
    const body = await request.json();
    const {
      fullName,
      companyName,
      email,
      employeeCount,
      topics,
      message,
      contactMethod,
      phone,
      availableHours,
      privacyAccepted,
      website,
      formStartedAt,
      source,
    } = body || {};

    // 1. スパムボット防御（ハニーポット & 送信速度チェック）
    if (website) {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (formStartedAt && Date.now() - Number(formStartedAt) < 1500) {
      return new Response(JSON.stringify({ error: "送信が早すぎます。内容をご確認のうえ、もう一度お試しください。" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    // 2. 必須項目・形式バリデーション（/corporate 等の簡易フォームにも対応）
    const cleanSource = sanitizeSingleLine(source || "lp", 50);
    const cleanFullName = sanitizeSingleLine(fullName, 100);
    const cleanCompanyName = sanitizeSingleLine(companyName, 150) || "個人・未記入";
    const cleanEmail = sanitizeSingleLine(email, 254);
    const cleanEmployeeCount = sanitizeSingleLine(employeeCount, 32) || "individual";
    const cleanMessage = sanitize(message, 5000);
    const cleanContactMethod = sanitizeSingleLine(contactMethod, 100);
    const cleanPhone = sanitizeSingleLine(phone, 40);
    const cleanAvailableHours = sanitizeSingleLine(availableHours, 200);

    if (!cleanFullName || !cleanEmail || !cleanMessage || !privacyAccepted) {
      return new Response(JSON.stringify({ error: "必須項目（お名前・メールアドレス・メッセージ・プライバシーポリシー同意）をご入力ください。" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (!EMAIL_REGEX.test(cleanEmail)) {
      return new Response(JSON.stringify({ error: "有効なメールアドレスをご入力ください。" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (!VALID_EMPLOYEE_COUNTS.includes(cleanEmployeeCount)) {
      return new Response(JSON.stringify({ error: "従業員規模の選択が不正です。" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    const rawTopics = Array.isArray(topics) ? topics : [];
    let cleanTopics = rawTopics.map((t) => sanitizeSingleLine(t, 100)).filter(Boolean).slice(0, 20);
    if (cleanTopics.length === 0) {
      cleanTopics = [
        cleanSource === "corporate" ? "コーポレートサイトからのお問い合わせ" : "お問い合わせ",
      ];
    }

    const createdAt = new Date().toISOString();

    // 3. Cloudflare D1 データベースへの保存
    let inquiryId = Date.now();
    let savedToDb = false;
    if (env.DB) {
      await ensureInquiriesTable(env.DB);

      const result = await env.DB.prepare(`
        INSERT INTO consultation_inquiries (
          full_name, company_name, email, employee_count, topics,
          message, contact_method, phone, available_hours, privacy_accepted, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', ?)
      `).bind(
        cleanFullName,
        cleanCompanyName,
        cleanEmail,
        cleanEmployeeCount,
        JSON.stringify(cleanTopics),
        cleanMessage,
        cleanContactMethod || null,
        cleanPhone || null,
        cleanAvailableHours || null,
        privacyAccepted ? 1 : 0,
        createdAt
      ).run();

      if (result?.meta?.last_row_id) {
        inquiryId = result.meta.last_row_id;
      }
      savedToDb = true;
    }

    // 4. メール通知（Resend API を優先し、キー未設定時のみ FormSubmit フォールバックを実行）
    const mailData = {
      inquiryId,
      createdAt,
      source: cleanSource,
      fullName: cleanFullName,
      companyName: cleanCompanyName,
      email: cleanEmail,
      employeeCount: cleanEmployeeCount,
      topics: cleanTopics,
      message: cleanMessage,
      contactMethod: cleanContactMethod,
      phone: cleanPhone,
      availableHours: cleanAvailableHours,
    };

    let mailResult = await sendViaResend(env, mailData);
    if (mailResult.skipped) {
      mailResult = await sendViaFormSubmitFallback(request, env, mailData);
    }

    // DB保存もメール送信も両方失敗した場合はエラーを返却
    if (!savedToDb && !mailResult.ok) {
      return new Response(
        JSON.stringify({
          error: "送信処理に失敗しました。時間をおいて再度お試しいただくか、info@sgopartners.jp まで直接ご連絡ください。",
        }),
        {
          status: 500,
          headers: { "Content-Type": "application/json" },
        }
      );
    }

    return new Response(
      JSON.stringify({
        ok: true,
        id: inquiryId,
        savedToDb,
        mailSent: Boolean(mailResult.ok),
        mailProvider: mailResult.provider,
      }),
      {
        status: 201,
        headers: { "Content-Type": "application/json" },
      }
    );
  } catch (error) {
    console.error("Inquiry submission error:", error);
    return new Response(JSON.stringify({ error: "送信中にエラーが発生しました。時間をおいて再度お試しください。" }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
}

export async function onRequestGet({ request, env }) {
  const session = await authenticateAdmin(request, env);
  if (!session) {
    return new Response(JSON.stringify({ error: "認証が必要です。" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  try {
    if (!env.DB) {
      return new Response(JSON.stringify({ inquiries: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    await ensureInquiriesTable(env.DB);

    const { results } = await env.DB.prepare(`
      SELECT * FROM consultation_inquiries ORDER BY created_at DESC
    `).all();

    const inquiries = (results || []).map((row) => {
      let parsedTopics = [];
      try {
        parsedTopics = JSON.parse(row.topics || "[]");
      } catch {
        parsedTopics = [row.topics];
      }
      return {
        id: row.id,
        fullName: row.full_name,
        companyName: row.company_name,
        email: row.email,
        employeeCount: row.employee_count,
        topics: parsedTopics,
        message: row.message,
        contactMethod: row.contact_method,
        phone: row.phone,
        availableHours: row.available_hours,
        status: row.status,
        createdAt: row.created_at,
      };
    });

    return new Response(JSON.stringify({ inquiries }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch (error) {
    console.error("Inquiries fetch error:", error);
    return new Response(JSON.stringify({ error: "一覧の取得に失敗しました。" }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
}
