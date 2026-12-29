/**
 * SGO Partners - 政府・省庁公式 RSS / Atom & Google News (site:go.jp) 一次情報取得ヘルパー
 * - 有料の Search Grounding クォータに依存せず、100%実在する公的一次情報 URL・公表日・見出しを高速並列取得
 * - すべてのフィード取得は個別タイムアウト＋障害分離（1省庁が落ちても他を止めない）
 */

const WEEKLY_OFFICIAL_FEEDS = [
  {
    name: "経済産業省公式",
    url: "https://www.meti.go.jp/ml_index_release_atom.xml",
    limit: 5,
  },
  {
    name: "中小企業庁公式",
    url: "https://www.chusho.meti.go.jp/rss/index.xml",
    limit: 5,
  },
  {
    name: "厚生労働省公式",
    url: "https://www.mhlw.go.jp/stf/news.rdf",
    limit: 5,
  },
  {
    name: "国土交通省公式",
    url: "https://www.mlit.go.jp/pressrelease.rdf",
    limit: 5,
  },
  {
    name: "農林水産省公式",
    url: "https://www.maff.go.jp/j/press/rss.xml",
    limit: 4,
  },
  {
    name: "消費者庁公式",
    url: "https://www.caa.go.jp/news.rss",
    limit: 4,
  },
  {
    name: "政府横断(中小企業・補助金・税制・個人情報・取適法)",
    url: "https://news.google.com/rss/search?q=site:go.jp+%E4%B8%AD%E5%B0%8F%E4%BC%81%E6%A5%AD+OR+%E8%A3%9C%E5%8A%A9%E9%87%91+OR+%E7%A8%8E%E5%88%B6+OR+%E5%8F%96%E9%81%A9%E6%B3%95+OR+%E5%80%8B%E4%BA%BA%E6%83%85%E5%A0%B1+when:14d&hl=ja&gl=JP&ceid=JP:ja",
    limit: 6,
  },
  {
    name: "政府横断(報酬改定・価格転嫁・物流・建設・観光・風営法)",
    url: "https://news.google.com/rss/search?q=site:go.jp+%E5%A0%B1%E9%85%AC%E6%94%B9%E5%AE%9A+OR+%E4%BE%A1%E6%A0%BC%E8%BB%A2%E5%AB%81+OR+%E7%89%A9%E6%B5%81+OR+%E5%BB%BA%E8%A8%AD+OR+%E8%A6%B3%E5%85%89+OR+%E9%A2%A8%E5%96%B6%E6%B3%95+when:14d&hl=ja&gl=JP&ceid=JP:ja",
    limit: 6,
  },
];

/**
 * CDATA・HTMLタグ・主要エンティティを除去しクリーンなプレーンテキストにする
 * @param {string} raw 生文字列
 * @param {number} maxLen 最大文字数
 * @returns {string}
 */
function cleanXmlText(raw, maxLen = 200) {
  return String(raw ?? "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

/**
 * ブロック内から指定タグ名の最初の値を取り出す
 * @param {string} block XML要素断片
 * @param {string[]} tagNames 候補タグ名配列
 * @returns {string}
 */
function extractTagValue(block, tagNames) {
  for (const tag of tagNames) {
    const pattern = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i");
    const match = block.match(pattern);
    if (match && match[1]) {
      return match[1];
    }
  }
  return "";
}

/**
 * RSS 2.0 / RDF 1.0 / Atom の XML 文字列から記事項目を安全に抽出する
 * @param {string} xmlText XML本文
 * @param {string} sourceName フィード表示名
 * @param {number} limit 最大取得件数
 * @returns {Array<{ title: string, url: string, publishedAt: string, sourceName: string }>}
 */
export function parseFeedXml(xmlText, sourceName, limit = 6) {
  if (!xmlText || typeof xmlText !== "string") return [];
  const blocks = xmlText.match(/<(item|entry)(?:\s[^>]*)?>[\s\S]*?<\/\1>/gi) || [];
  const items = [];

  for (const block of blocks) {
    if (items.length >= limit) break;
    const title = cleanXmlText(extractTagValue(block, ["title"]), 180);
    if (!title) continue;

    // RSS/RDF の <link>...</link> または Atom の <link href="..."/> を抽出
    let link = cleanXmlText(extractTagValue(block, ["link"]), 500);
    if (!/^https?:\/\//i.test(link)) {
      const atomLinkMatch = block.match(/<link[^>]*href=["']([^"']+)["'][^>]*\/?>/i);
      if (atomLinkMatch && atomLinkMatch[1]) {
        link = cleanXmlText(atomLinkMatch[1], 500);
      }
    }
    if (!/^https?:\/\//i.test(link)) continue;

    const rawDate = extractTagValue(block, ["pubDate", "dc:date", "updated", "published"]);
    const publishedAt = cleanXmlText(rawDate, 40);

    items.push({
      title,
      url: link,
      publishedAt,
      sourceName,
    });
  }
  return items;
}

/**
 * レスポンスのバイト列から XML 宣言・Content-Type の文字コードを自動判定してデコードする
 * （国土交通省 RDF などの Shift_JIS フィード文字化けを完全防止）
 * @param {Response} response Fetch レスポンス
 * @returns {Promise<string>}
 */
async function decodeFeedResponse(response) {
  const buffer = await response.arrayBuffer();
  const contentType = response.headers.get("Content-Type") || "";
  const headAscii = new TextDecoder("latin1").decode(buffer.slice(0, 200));
  const declared = `${contentType} ${headAscii}`.toLowerCase();
  let charset = "utf-8";
  if (declared.includes("shift_jis") || declared.includes("shift-jis") || declared.includes("sjis") || declared.includes("windows-31j")) {
    charset = "shift_jis";
  } else if (declared.includes("euc-jp")) {
    charset = "euc-jp";
  }
  try {
    return new TextDecoder(charset).decode(buffer);
  } catch {
    return new TextDecoder("utf-8").decode(buffer);
  }
}

/**
 * 単一の RSS / Atom フィードをタイムアウト付きで取得する
 * @param {{ name: string, url: string, limit?: number }} feed フィード定義
 * @param {number} timeoutMs タイムアウト(ms)
 * @returns {Promise<{ name: string, ok: boolean, status: number, items: Array, error: string }>}
 */
async function fetchSingleFeed(feed, timeoutMs = 6500) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(feed.url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; SGOPartnersOfficialTracker/1.0)",
        Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      return {
        name: feed.name,
        ok: false,
        status: response.status,
        items: [],
        error: `HTTP ${response.status}`,
      };
    }
    const xml = await decodeFeedResponse(response);
    const items = parseFeedXml(xml, feed.name, feed.limit || 6);
    return {
      name: feed.name,
      ok: items.length > 0,
      status: response.status,
      items,
      error: items.length === 0 ? "no_items_parsed" : "",
    };
  } catch (error) {
    return {
      name: feed.name,
      ok: false,
      status: 0,
      items: [],
      error: String(error?.message || "fetch_failed").slice(0, 120),
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * 複数フィードの結果をラウンドロビンでバランス良く集約・重複除去する
 * （特定省庁だけでなく全8フィードから均等に出典URLが選ばれるようにする）
 * @param {Array} results fetchSingleFeed() 結果配列
 * @param {number} maxSummaryItems サマリー最大件数
 * @param {number} maxSources ソースURL最大件数
 */
function aggregateFeedResults(results, maxSummaryItems = 36, maxSources = 16) {
  const seenUrls = new Set();
  const allItems = [];
  const feedDiagnostics = results.map((r) => ({
    name: r.name,
    ok: r.ok,
    status: r.status,
    itemCount: r.items.length,
    error: r.error,
  }));

  const maxLen = Math.max(0, ...results.map((r) => r.items.length));
  for (let i = 0; i < maxLen; i++) {
    for (const res of results) {
      const item = res.items[i];
      if (!item || seenUrls.has(item.url)) continue;
      seenUrls.add(item.url);
      allItems.push(item);
    }
  }

  const summaryItems = allItems.slice(0, maxSummaryItems);
  const summaryText = summaryItems
    .map(
      (item, idx) =>
        `${idx + 1}. [${item.sourceName}${item.publishedAt ? ` / ${item.publishedAt.slice(0, 16)}` : ""}] ${item.title}\n   URL: ${item.url}`
    )
    .join("\n");

  const sources = allItems.slice(0, maxSources).map((item) => ({
    title: `[${item.sourceName}] ${item.title}`.slice(0, 160),
    url: item.url,
  }));

  return {
    summaryText,
    sources,
    totalItems: allItems.length,
    feedDiagnostics,
  };
}

/**
 * 週次自動更新向け：政府6省庁公式RSS＋政府横断RSS（site:go.jp）を一括並列取得する
 */
export async function fetchWeeklyOfficialUpdates() {
  const results = await Promise.all(
    WEEKLY_OFFICIAL_FEEDS.map((feed) => fetchSingleFeed(feed, 6500))
  );
  return aggregateFeedResults(results, 36, 16);
}

/**
 * 個別業種分析向け（Advisory Studio）：対象業種の政府公式ニュース・業界最新動向・6省庁公式RSSを高速並列取得する
 * @param {string} industryName 対象業種名
 */
export async function fetchIndustryOfficialUpdates(industryName) {
  const cleanName = String(industryName || "").replace(/[()（）]/g, " ").trim().slice(0, 60);
  if (!cleanName) {
    return { summaryText: "", sources: [], totalItems: 0, feedDiagnostics: [] };
  }

  // 業種名から2文字以上の検索キーワードを抽出
  const industryKeywords = Array.from(
    new Set(
      cleanName
        .split(/[\s・／/、,]+/)
        .map((token) => token.trim())
        .filter((token) => token.length >= 2)
    )
  );
  const commonKeywords = [
    "中小企業",
    "補助金",
    "税制",
    "価格転嫁",
    "賃上げ",
    "法改正",
    "ガイドライン",
    "個人情報",
    "AI",
    "DX",
    "下請",
    "取適法",
    "報酬改定",
    "許認可",
  ];

  const newsFeeds = [
    {
      name: "政府公式(site:go.jp)",
      url: `https://news.google.com/rss/search?q=${encodeURIComponent(`site:go.jp ${cleanName} when:180d`)}&hl=ja&gl=JP&ceid=JP:ja`,
      limit: 6,
    },
    {
      name: "業界最新動向",
      url: `https://news.google.com/rss/search?q=${encodeURIComponent(`${cleanName} 法改正 OR 補助金 OR 統計 OR 市場動向 when:90d`)}&hl=ja&gl=JP&ceid=JP:ja`,
      limit: 6,
    },
  ];
  const ministryFeeds = WEEKLY_OFFICIAL_FEEDS.slice(0, 6);

  // 最大待ち時間を3.5秒に短縮しつつ、Google News RSSと安定稼働する6省庁公式RSSを同時取得
  const [newsResults, ministryResults] = await Promise.all([
    Promise.all(newsFeeds.map((feed) => fetchSingleFeed(feed, 3500))),
    Promise.all(ministryFeeds.map((feed) => fetchSingleFeed(feed, 3500))),
  ]);

  // 6省庁公式RSSからは業種一致を最優先、次いで中小企業向け共通キーワード一致を最大6件まで抽出
  const industryMatchedItems = [];
  const commonMatchedItems = [];
  const seenMinistryUrls = new Set();

  for (const res of ministryResults) {
    for (const item of res.items) {
      if (seenMinistryUrls.has(item.url)) continue;
      const titleLower = item.title.toLowerCase();
      if (industryKeywords.some((kw) => titleLower.includes(kw.toLowerCase()))) {
        seenMinistryUrls.add(item.url);
        industryMatchedItems.push(item);
      } else if (commonKeywords.some((kw) => titleLower.includes(kw.toLowerCase()))) {
        seenMinistryUrls.add(item.url);
        commonMatchedItems.push(item);
      }
    }
  }

  const pickedMinistryItems = [...industryMatchedItems, ...commonMatchedItems].slice(0, 6);
  const combinedResults = [
    ...newsResults,
    {
      name: "6省庁公式RSS補完",
      ok: pickedMinistryItems.length > 0,
      status: ministryResults.some((r) => r.ok) ? 200 : 0,
      items: pickedMinistryItems,
      error: pickedMinistryItems.length === 0 ? "no_matching_items" : "",
    },
  ];

  const aggregated = aggregateFeedResults(combinedResults, 12, 10);
  // 診断情報は個別の6省庁フィードも含めて記録
  aggregated.feedDiagnostics = [...newsResults, ...ministryResults].map((r) => ({
    name: r.name,
    ok: r.ok,
    status: r.status,
    itemCount: r.items.length,
    error: r.error,
  }));
  return aggregated;
}
