// 실시간 질의 임베딩 (v3.1 하드닝 ③ — Workers AI Neurons 보존)
//
// EMBEDDING_SPACE 하나로 배치(scripts/pipeline/embeddings.py)와 같은 벡터 공간을 사용한다:
//   - "gemini-768" (기본): Gemini text-embedding-004 (768d). Workers AI Neurons 0 소모.
//   - "bge-m3-1024":       Workers AI @cf/baai/bge-m3 (1024d, env.AI 바인딩).
// 두 모델은 차원과 임베딩 공간이 달라 섞어 쓸 수 없다. Vectorize 인덱스 차원도
// EMBEDDING_SPACE 와 일치시켜야 한다(wrangler.toml.example / docs/ARCHITECTURE.md 참고).

export async function embedQuery(env, text) {
  const space = String(env.EMBEDDING_SPACE || "gemini-768").toLowerCase();
  if (space.indexOf("bge-m3") === 0 || space === "bge_m3") {
    if (!env.AI) throw new Error("Workers AI binding(AI)이 없습니다");
    const result = await env.AI.run("@cf/baai/bge-m3", { text: [String(text).slice(0, 2000)] });
    const vector = result && result.data && result.data[0];
    if (!vector || !vector.length) throw new Error("bge-m3 빈 응답");
    return { vector, provider: "workers-ai-bge-m3", dim: vector.length };
  }
  if (!env.GEMINI_API_KEY) throw new Error("GEMINI_API_KEY secret 이 없습니다");
  const model = env.GEMINI_EMBED_MODEL || "text-embedding-004";
  const resp = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:embedContent`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": env.GEMINI_API_KEY,
      },
      body: JSON.stringify({
        model: `models/${model}`,
        content: { parts: [{ text: String(text).slice(0, 4000) }] },
        taskType: "RETRIEVAL_QUERY",
      }),
    }
  );
  if (!resp.ok) throw new Error("Gemini embedding HTTP " + resp.status);
  const data = await resp.json();
  const vector = data && data.embedding && data.embedding.values;
  if (!vector || !vector.length) throw new Error("Gemini embedding 빈 응답");
  return { vector, provider: "gemini-" + model, dim: vector.length };
}
