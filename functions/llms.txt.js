/**
 * 動的 llms.txt 配信 Function（D1 の最新38業種リビジョンを AI 検索へ即時反映）
 */
import { getLatestPublishedGuides, renderLlmsTxt } from "./api/_industryStore.js";

export async function onRequestGet({ request, env }) {
  try {
    const data = await getLatestPublishedGuides(env?.DB);
    if (!data.isLive && env?.ASSETS) {
      return await env.ASSETS.fetch(request);
    }
    return new Response(renderLlmsTxt(data), {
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
