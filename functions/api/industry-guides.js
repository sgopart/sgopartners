/**
 * SGO Partners 公開ライブAPI：最新38業種データ配信
 * GET /api/industry-guides
 */
import { getLatestPublishedGuides } from "./_industryStore.js";

export async function onRequestGet({ env }) {
  const data = await getLatestPublishedGuides(env?.DB);
  return new Response(
    JSON.stringify({
      revisionId: data.revisionId,
      verifiedDate: data.verifiedDate,
      categories: data.categories,
      guides: data.guides,
      isLive: data.isLive,
    }),
    {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=300",
      },
    }
  );
}
