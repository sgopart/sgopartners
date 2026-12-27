/**
 * 動的 llms-full.txt 配信 Function（D1 の最新38業種詳細ナレッジを AI 検索へ即時反映）
 */
import { getLatestPublishedGuides, renderLlmsFullTxt } from "./api/_industryStore.js";

export async function onRequestGet({ request, env }) {
  try {
    const data = await getLatestPublishedGuides(env?.DB);
    if (!data.isLive && env?.ASSETS) {
      return await env.ASSETS.fetch(request);
    }
    return new Response(renderLlmsFullTxt(data), {
      status: 200,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "public, max-age=300",
      },
    });
  } catch {
    if (env?.ASSETS) return await env.ASSETS.fetch(request);
    return new Response("Not Found", { status: 404 });
  }
}
