// D1 row → 프론트엔드 공통 기사 카드 JSON (scripts/pipeline/publisher.py 의 row_to_card 와 동일 형태)

export function parseJson(text, fallback) {
  if (typeof text !== "string" || !text) return fallback;
  try {
    return JSON.parse(text);
  } catch (err) {
    return fallback;
  }
}

export function rowToCard(row) {
  const summary = parseJson(row.summary_json, {});
  const tags = parseJson(row.tags_json, []);
  const related = parseJson(row.related_urls_json, []);
  const snippets = parseJson(row.extracted_snippets_json, {});
  return {
    id: row.id,
    cluster_id: row.cluster_id,
    title_ko: row.title_ko,
    title_orig: row.title_orig,
    summary: {
      summary_3lines: Array.isArray(summary.summary_3lines) ? summary.summary_3lines : [],
      why_it_matters: summary.why_it_matters || "",
      action_tip: summary.action_tip || "",
    },
    category: row.category,
    difficulty: row.difficulty,
    tags: Array.isArray(tags) ? tags : [],
    source: {
      name: row.source_name,
      id: row.source_id,
      tier: row.source_tier,
      lang: row.source_lang,
    },
    url: row.url,
    related: Array.isArray(related) ? related : [],
    score: row.score,
    votes: row.votes,
    published_at: row.published_at,
    summary_status: row.summary_status,
    utility_score: row.utility_score,
    hype_score: row.hype_score,
    pricing_tier: row.pricing_tier,
    is_breaking: Boolean(row.is_breaking),
    snippets: snippets && typeof snippets === "object" ? snippets : {},
    week_key: row.week_key,
  };
}
