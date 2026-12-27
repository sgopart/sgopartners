/**
 * 動的 /industry-guide 配信 Function
 * - ビルド済みの /industry-guide.html（最新 JS/CSS ハッシュ付き）を土台に取得
 * - D1 に最新リビジョンがある場合のみ、プリレンダリング本文と検証日・ItemList JSON-LD を安全に差し替える
 */
import {
  escapeHtml,
  getLatestPublishedGuides,
  renderIndustryGuideSectionsHtml,
} from "./api/_industryStore.js";

export async function onRequestGet({ request, env }) {
  const assetUrl = new URL("/industry-guide.html", request.url);
  const baseResponse = await env.ASSETS.fetch(new Request(assetUrl.toString()));
  if (!baseResponse.ok) {
    return baseResponse;
  }

  try {
    const data = await getLatestPublishedGuides(env?.DB);
    if (!data.isLive) {
      return baseResponse;
    }

    let html = await baseResponse.text();

    // 1. 最終検証日表記を更新
    html = html.replace(
      /（最終検証：\d{4}-\d{2}-\d{2}）/g,
      `（最終検証：${escapeHtml(data.verifiedDate)}）`
    );

    // 2. プリレンダリングされた業種別セクションを最新38業種で差し替え
    const sectionsHtml = renderIndustryGuideSectionsHtml(data);
    html = html.replace(
      /(<\/header>\s*)[\s\S]*?(\s*<section id="contact">)/,
      `$1\n${sectionsHtml}\n$2`
    );

    // 3. ItemList JSON-LD を最新38業種データへ更新
    const itemListJsonLd = {
      "@context": "https://schema.org",
      "@type": "ItemList",
      name: `業種別・経営課題とAI活用ガイド（全${data.categories.length}領域${data.guides.length}業種）`,
      description:
        "建設・飲食・小売・店舗・製造・物流・BtoB・エンタメ・医療介護まで、中小企業・個人事業主の現場で起きやすい経営課題と最初の一手を業種別に整理した実務ガイド。",
      numberOfItems: data.guides.length,
      itemListElement: data.guides.map((g, idx) => ({
        "@type": "ListItem",
        position: idx + 1,
        name: `${g.name}（${g.summaryTag}）`,
        description: `${g.realityPain} 最初の一手：${g.firstAction}`,
      })),
    };
    html = html.replace(
      /<script type="application\/ld\+json">\{"@context":"https:\/\/schema\.org","@type":"ItemList"[\s\S]*?<\/script>/,
      `<script type="application/ld+json">${JSON.stringify(itemListJsonLd)}</script>`
    );

    return new Response(html, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "public, max-age=300",
      },
    });
  } catch (error) {
    console.error("Dynamic industry-guide render error:", error);
    return baseResponse;
  }
}
