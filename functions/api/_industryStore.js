/**
 * SGO Partners 業種別ガイド D1 世代管理・検証・Markdown生成ヘルパー
 * - D1 に最新リビジョンがあれば優先配信し、未設定・障害・検証不合格時は静的ベースラインへ安全フォールバック
 */
import {
  BASELINE_CATEGORIES,
  BASELINE_GUIDES,
  BASELINE_SITE_CONFIG,
  BASELINE_VERIFIED_DATE,
} from "./_industryBaseline.js";

/**
 * 業種リストから業種数順のカテゴリ配列と整列済みガイド配列を算出する
 * @param {Array<object>} guides 全業種配列
 * @returns {{ categories: Array<object>, guides: Array<object> }}
 */
export function buildSortedCategoriesAndGuides(guides) {
  const categoryLabels = BASELINE_CATEGORIES.map((c) => ({ id: c.id, label: c.label }));
  const categories = categoryLabels
    .map((cat) => ({
      ...cat,
      count: guides.filter((g) => g.categoryId === cat.id).length,
    }))
    .sort((a, b) => b.count - a.count);

  const orderMap = Object.fromEntries(categories.map((cat, idx) => [cat.id, idx]));
  const sortedGuides = [...guides].sort(
    (a, b) => (orderMap[a.categoryId] ?? 99) - (orderMap[b.categoryId] ?? 99)
  );
  return { categories, guides: sortedGuides };
}

/**
 * D1 の industry_guide_revisions テーブルとインデックスを作成する
 * @param {object} db Cloudflare D1 バインディング
 */
export async function ensureIndustryRevisionsTable(db) {
  if (!db) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS industry_guide_revisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        verified_date TEXT NOT NULL,
        guides_json TEXT NOT NULL,
        diff_summary_json TEXT NOT NULL DEFAULT '[]',
        sources_json TEXT NOT NULL DEFAULT '[]',
        trigger_source TEXT NOT NULL DEFAULT 'cron',
        status TEXT NOT NULL DEFAULT 'published',
        created_at TEXT NOT NULL
      )`
    )
    .run();

  await db
    .prepare(
      `CREATE INDEX IF NOT EXISTS idx_industry_revisions_created_at
       ON industry_guide_revisions(created_at DESC)`
    )
    .run();
}

/**
 * 安全検証ゲート：更新後の全業種配列に欠損・重複・不正値がないか厳格に検証する
 * @param {Array<object>} baseGuides 基準となる業種配列（38業種）
 * @param {Array<object>} mergedGuides 検証対象の業種配列
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateMergedGuides(baseGuides, mergedGuides) {
  const errors = [];
  if (!Array.isArray(mergedGuides)) {
    return { ok: false, errors: ["guides が配列ではありません。"] };
  }
  if (mergedGuides.length !== baseGuides.length) {
    errors.push(
      `業種数が一致しません（期待: ${baseGuides.length}, 実際: ${mergedGuides.length}）。`
    );
  }

  const expectedIds = new Set(baseGuides.map((g) => g.id));
  const seenIds = new Set();

  for (const g of mergedGuides) {
    if (!g || typeof g !== "object") {
      errors.push("不正な業種オブジェクトが含まれています。");
      continue;
    }
    if (!expectedIds.has(g.id)) {
      errors.push(`未知の業種IDが含まれています: ${String(g.id)}`);
      continue;
    }
    if (seenIds.has(g.id)) {
      errors.push(`業種IDが重複しています: ${g.id}`);
      continue;
    }
    seenIds.add(g.id);

    if (typeof g.name !== "string" || g.name.trim().length < 2) {
      errors.push(`${g.id}: name が不正です。`);
    }
    if (typeof g.realityPain !== "string" || g.realityPain.trim().length < 40) {
      errors.push(`${g.id}: realityPain が短すぎます（40文字以上必要）。`);
    }
    if (typeof g.firstAction !== "string" || g.firstAction.trim().length < 30) {
      errors.push(`${g.id}: firstAction が短すぎます（30文字以上必要）。`);
    }
    if (typeof g.ownerLine !== "string" || g.ownerLine.trim().length < 20) {
      errors.push(`${g.id}: ownerLine が短すぎます（20文字以上必要）。`);
    }
    if (typeof g.factSource !== "string" || g.factSource.trim().length < 5) {
      errors.push(`${g.id}: factSource が短すぎます（5文字以上必要）。`);
    }
    if (
      !Array.isArray(g.hiddenTopics) ||
      g.hiddenTopics.length < 2 ||
      g.hiddenTopics.length > 5 ||
      g.hiddenTopics.some((t) => typeof t !== "string" || t.trim().length < 5)
    ) {
      errors.push(`${g.id}: hiddenTopics は5文字以上の文字列2〜5件である必要があります。`);
    }
  }

  for (const expectedId of expectedIds) {
    if (!seenIds.has(expectedId)) {
      errors.push(`必須の業種IDが欠落しています: ${expectedId}`);
    }
  }

  return { ok: errors.length === 0, errors };
}

/**
 * 現在の最新公開済み業種データを取得する（D1 優先・安全フォールバック付き）
 * @param {object} db Cloudflare D1 バインディング
 * @returns {Promise<object>}
 */
export async function getLatestPublishedGuides(db) {
  const fallback = {
    revisionId: null,
    verifiedDate: BASELINE_VERIFIED_DATE,
    categories: BASELINE_CATEGORIES,
    guides: BASELINE_GUIDES,
    diffSummary: [],
    sources: [],
    createdAt: null,
    isLive: false,
  };

  if (!db) return fallback;

  try {
    await ensureIndustryRevisionsTable(db);
    const row = await db
      .prepare(
        `SELECT * FROM industry_guide_revisions
         WHERE status = 'published'
         ORDER BY id DESC
         LIMIT 1`
      )
      .first();

    if (!row || !row.guides_json) return fallback;

    const parsedGuides = JSON.parse(row.guides_json);
    const validation = validateMergedGuides(BASELINE_GUIDES, parsedGuides);
    if (!validation.ok) {
      console.error("D1 industry revision validation failed, falling back:", validation.errors);
      return fallback;
    }

    const { categories, guides } = buildSortedCategoriesAndGuides(parsedGuides);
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
      revisionId: row.id,
      verifiedDate: row.verified_date || BASELINE_VERIFIED_DATE,
      categories,
      guides,
      diffSummary: Array.isArray(diffSummary) ? diffSummary : [],
      sources: Array.isArray(sources) ? sources : [],
      createdAt: row.created_at || null,
      isLive: true,
    };
  } catch (error) {
    console.error("getLatestPublishedGuides error, falling back to baseline:", error);
    return fallback;
  }
}

/**
 * HTML 特殊文字エスケープ
 * @param {unknown} raw 対象値
 * @returns {string}
 */
export function escapeHtml(raw) {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * 最新業種データから AI 検索向け llms.txt を生成する
 * @param {object} data getLatestPublishedGuides() の返却オブジェクト
 * @returns {string}
 */
export function renderLlmsTxt(data) {
  const categorySummary = data.categories
    .map((cat) => `- **${cat.label}**（${cat.count}業種）`)
    .join("\n");

  return `# SGO Partners (エスジーオー・パートナーズ)

> 事業の輪郭を、ともに描く。理想を現実に。
> 経営者の外部事業推進パートナー（横浜拠点／神奈川・東京・全国オンライン対応）

SGO Partnersは、中小企業・小規模事業者・個人事業主・起業家のための外部事業推進パートナーです。助言だけで終わるコンサルティングとも、作業だけの外注とも違い、一緒に考え、調査し、整理し、意思決定を支え、必要に応じて実務の実行・AI活用まで伴走します。

## 主要サービス（3つの支援領域）
1. **事業立ち上げ支援 (Business Launch)** — アイデアを、実行可能な事業へ。
   - 起業・新規事業・店舗開業の構想整理、市場・競合調査、11観点での事業成立検証（Business Reality Check）、事業計画、開業準備、立ち上げ実行支援。
2. **経営伴走・顧問 (Executive Advisory)** — 経営者が一人で抱え込まないための、外部パートナー。
   - 経営課題の整理、意思決定の壁打ち、売上・粗利改善、経営数値の可視化、定期伴走。
3. **実行支援・業務改善 (Hands-on & Improvement)** — 考えて終わらせず、実行まで。
   - リサーチ、資料作成、企画推進、業務改善、生成AIの実務導入、営業支援、外部業者調整。

## 業種別・経営課題とAI活用ガイド（全${data.categories.length}領域・${data.guides.length}業種収録）
- URL: https://sgopartners.com/industry-guide
- 最終ファクトチェック日: ${data.verifiedDate}
- 収録カテゴリー（業種数順）:
${categorySummary}
- 特徴: 建設・飲食・店舗・製造・BtoB・エンタメ（音楽・ライブ・法人イベント）・医療介護ペットまで、各業種の「現場で起きやすい課題」「最初の一手」「社長が手放してはいけない判断ライン」を一次統計・法改正動向と照合して公開しています。

## ご相談スタイル（Easy Contact）
- 準備不要・ニックネーム可・無理な勧誘なし。
- ご希望の進め方を選択可能：「まずはテキスト返信だけ」「オンライン壁打ち（30分・無料）」「電話・対面希望（※事前確認のため初回はメールでやり取り後に日程をご案内）」。

## 基本情報
- 屋号: SGO Partners（エスジーオー・パートナーズ）
- 所在地: ${BASELINE_SITE_CONFIG.officeAddress}（${BASELINE_SITE_CONFIG.officeAccessNote}）
- 対応エリア: 神奈川県・東京都・日本全国（オンライン）
- メール: ${BASELINE_SITE_CONFIG.contactEmail}
- 公式サイト: https://sgopartners.com/
- お問い合わせ: https://sgopartners.com/#contact

## 関連ドキュメント
- [業種別・経営課題とAI活用ガイド](https://sgopartners.com/industry-guide)
- [詳細版ナレッジ (llms-full.txt)](https://sgopartners.com/llms-full.txt)
- [事業情報 (Profile)](https://sgopartners.com/corporate)
- [プライバシーポリシー](https://sgopartners.com/privacy)
`;
}

/**
 * 最新業種データから AI 検索向け詳細ナレッジ llms-full.txt を生成する
 * @param {object} data getLatestPublishedGuides() の返却オブジェクト
 * @returns {string}
 */
export function renderLlmsFullTxt(data) {
  const industrySections = data.categories
    .map((cat) => {
      const items = data.guides.filter((g) => g.categoryId === cat.id);
      const body = items
        .map(
          (g) => `#### ${g.name}（${g.summaryTag}）
- **いま現場で起きやすい課題**: ${g.realityPain}
- **まず手を付ける実務の一手**: ${g.firstAction}
- **社長が手放してはいけない判断ライン**: ${g.ownerLine}
- **個別相談での主な設計テーマ**: ${(g.hiddenTopics || []).join(" ／ ")}
- **参照一次情報**: ${g.factSource}（最終検証：${g.updatedAt}）`
        )
        .join("\n\n");
      return `### ${cat.label}（${cat.count}業種）\n\n${body}`;
    })
    .join("\n\n");

  return `# SGO Partners (エスジーオー・パートナーズ) — Full AI Context

最終検証・更新日: ${data.verifiedDate}

## 1. ブランドアイデンティティ
- **屋号**: SGO Partners（エスジーオー・パートナーズ）
- **代表者**: Keigo Suzuki
- **タグライン**: 「事業の輪郭を、ともに描く。」「理想を現実に。」
- **ポジション**: 中小企業・個人事業主・起業家のための外部事業推進パートナー
- **公式URL**: https://sgopartners.com/
- **特設LP（業種別ガイド）**: https://sgopartners.com/industry-guide
- **事業情報**: https://sgopartners.com/corporate
- **プライバシーポリシー**: https://sgopartners.com/privacy
- **拠点**: ${BASELINE_SITE_CONFIG.officeAddress}（${BASELINE_SITE_CONFIG.officeAccessNote}）
- **対応エリア**: 神奈川県・東京都を中心に、オンラインで全国対応
- **関連事業**: SGO Entertainment（音楽・エンターテインメント・イベント企画運営。事業推進・収支設計・AI活用支援の知見をSGO Partnersの法人イベント・エンタメ支援にも還元しています）

## 2. 3つの支援領域 (Expertise)
1. **01 / Business Launch（事業立ち上げ支援）**: 起業・新規事業・店舗開業の構想整理、市場・競合調査、収益性検証（11観点：市場・顧客・競合・価格・売上・粗利・固定費・資金・営業・法規・実現可能性）、開業準備、立ち上げ実行伴走。
2. **02 / Executive Advisory（経営伴走・顧問）**: 日々の経営課題整理、意思決定の壁打ち、売上・粗利改善、経営数値整理、定期伴走。
3. **03 / Hands-on & Improvement（実行支援・業務改善）**: リサーチ、資料作成、企画推進、業務整理、生成AIの安全な実務導入、外部業者調整。

## 3. 事業理念と3つの公理 (Philosophy)
- 01: 何をやるかではなく、何をやらないか。
- 02: 自社と自身の、本当の強みは何か。
- 03: その事業は現実に成立し、社会に貢献するか。
- FOUNDER メッセージ：「立派な理論ではなく現実を知ろうとする者だけが、描ける輪郭がある。」建設・設備の現場実務から音楽・イベント事業の運営・プロデュースまで25年間、創業・拡大・撤退・再起のすべてを当事者として経験。現場の肌感覚を知る当事者視点と、AIをはじめとする現代の実行力を掛け合わせ、意思決定者の隣で事業を前へ動かします。

## 4. 業種別・経営課題とAI活用ガイド（全${data.categories.length}領域・${data.guides.length}業種）
URL: https://sgopartners.com/industry-guide

${industrySections}

## 5. お問い合わせ・ご相談ルール (Easy Contact)
- フォームURL: https://sgopartners.com/#contact
- メール: ${BASELINE_SITE_CONFIG.contactEmail}
- ニックネーム可・準備資料不要・無理な営業なし。
- ご希望の進め方は「まずはテキスト返信だけ」「オンライン壁打ち（30分・無料）」「電話・対面希望（※事前確認のため、お電話も含めまずは一度メールからやり取りさせていただいた後に日程をご案内）」から選択可能です。

## 6. 公式SNS
- Instagram: https://www.instagram.com/sgo_partners_official
- X: https://x.com/sgo_partners_
- Facebook: https://www.facebook.com/share/1DpXE86p9d/
`;
}

/**
 * プリレンダリング HTML 内の業種セクション HTML 文字列を生成する
 * @param {object} data 最新データ
 * @returns {string}
 */
export function renderIndustryGuideSectionsHtml(data) {
  return data.categories
    .map((cat) => {
      const items = data.guides.filter((g) => g.categoryId === cat.id);
      const articles = items
        .map(
          (g) => `        <article>
          <h3>${escapeHtml(g.name)} — ${escapeHtml(g.summaryTag)}</h3>
          <p><strong>いま現場で起きやすい課題：</strong>${escapeHtml(g.realityPain)}</p>
          <p><strong>まず手を付ける実務の一手：</strong>${escapeHtml(g.firstAction)}</p>
          <p><strong>社長が手放してはいけない判断ライン：</strong>${escapeHtml(g.ownerLine)}</p>
          <ul>
${(g.hiddenTopics || []).map((t) => `            <li>${escapeHtml(t)}</li>`).join("\n")}
          </ul>
          <p><small>参照一次情報：${escapeHtml(g.factSource)}（最終検証：${escapeHtml(g.updatedAt)}）</small></p>
        </article>`
        )
        .join("\n");

      return `      <section>
        <h2>${escapeHtml(cat.label)}（${cat.count}業種）</h2>
${articles}
      </section>`;
    })
    .join("\n");
}
