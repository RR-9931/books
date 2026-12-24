// 书斋 · 荐书（Supabase Edge Function：books-ai）
// 读书架上的书和阅读状态，请 AI（Gemini 或 Claude）推荐几本书架上没有的书。
// 部署：Edge Functions → Deploy a new function → Via Editor，名字填 books-ai，贴上这整个文件 → Deploy。
// 部署后把 Verify JWT 关掉（这里自己检查登入 token）。
// AI 二选一，钥匙放在 Edge Functions → Secrets：
//   GEMINI_API_KEY    —— Google Gemini（aistudio.google.com 拿，有免费额度）。两把都有的话优先用这个。
//   ANTHROPIC_API_KEY —— Claude（别拖了拍照建待办用的是同一把）。
// 想换模型：在 Secrets 加 BOOKS_AI_MODEL，例如 gemini-flash-latest、gemini-pro-latest、claude-sonnet-5-5。
//   名字是 claude 开头就用 Claude，gemini 开头就用 Gemini。

const BASE = Deno.env.get("SUPABASE_URL")!;
const APIKEY = Deno.env.get("SUPABASE_ANON_KEY") || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const out = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

// only people who can log in to 书斋 may spend the API key
async function userOf(req: Request): Promise<string | null> {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  try {
    const r = await fetch(BASE + "/auth/v1/user", { headers: { apikey: APIKEY, Authorization: "Bearer " + token } });
    if (r.ok) { const u = await r.json(); return u?.id || null; }
  } catch (_) { /* fall through */ }
  // fallback: let the database check the token's signature
  try {
    const r = await fetch(BASE + "/rest/v1/docs?select=id&limit=1", { headers: { apikey: APIKEY, Authorization: "Bearer " + token } });
    if (!r.ok) return null;
    const p = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    return p.sub && p.role === "authenticated" && (!p.exp || p.exp * 1000 > Date.now()) ? p.sub : null;
  } catch (_) { return null; }
}

const clip = (s: unknown, n: number) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    if (req.method !== "POST") return out({ ok: false, error: "要用 POST" }, 405);
    const uid = await userOf(req);
    if (!uid) return out({ ok: false, error: "auth" }, 401);
    const gKey = Deno.env.get("GEMINI_API_KEY"), aKey = Deno.env.get("ANTHROPIC_API_KEY");
    const want = (Deno.env.get("BOOKS_AI_MODEL") || "").trim();
    const useGemini = want ? /^gemini/i.test(want) : !!gKey;
    if (useGemini ? !gKey : !aKey) return out({ ok: false, error: "nokey", need: useGemini ? "GEMINI_API_KEY" : (gKey ? "ANTHROPIC_API_KEY" : "GEMINI_API_KEY") });

    const body: any = await req.json().catch(() => ({}));
    const shelf = (Array.isArray(body.shelf) ? body.shelf : []).slice(0, 80).map((b: any) => {
      const bits = ["《" + clip(b.title, 80) + "》"];
      if (b.author) bits.push("作者：" + clip(b.author, 40));
      if (b.group) bits.push("分组：" + clip(b.group, 20));
      bits.push(clip(b.state, 20) || "未开始");
      if (b.minutes) bits.push("读了 " + Math.round(Number(b.minutes) || 0) + " 分钟");
      if (b.lang === "en") bits.push("英文书");
      return "- " + bits.join("，");
    });
    const exclude = (Array.isArray(body.exclude) ? body.exclude : []).slice(-60).map((t: unknown) => clip(t, 80)).filter(Boolean);
    const focus = clip(body.group, 20);

    const prompt = "你是一个很懂中文网络小说、出版小说和英文书的选书顾问。下面是一位读者书架上的书和阅读状态。"
      + "「已读」最能代表口味，读的时间越长越喜欢；「读不下」是他不喜欢的，推荐时要避开同类型。\n"
      + "请根据他的口味推荐 6 本他书架上没有的书。\n要求：\n"
      + (focus ? "- 这次只推荐跟他「" + focus + "」这个分组同类的书。\n" : "- 大部分推荐中文书（网文或出版书都可以）；书架上有英文书的话，可以推荐 1 到 2 本英文书。\n")
      + "- 只推荐真实存在、你很有把握的书，书名和作者必须准确；没把握的不要写。\n"
      + "- 不要推荐书架上已有的书" + (exclude.length ? "，也不要推荐「已经推荐过」里的书" : "") + "。\n"
      + "- 推荐理由用简体中文，一到两句，具体说出跟他书架上哪一本像、或为什么适合他。\n"
      + "只输出 JSON 数组，不要任何其他文字。格式：[{\"title\":\"书名（不要书名号）\",\"author\":\"作者\",\"tag\":\"类型，例如 历史穿越\",\"reason\":\"推荐理由\"}]\n\n"
      + "书架：\n" + (shelf.join("\n") || "（书架是空的）")
      + (exclude.length ? "\n\n已经推荐过：\n" + exclude.map((t: string) => "- " + t).join("\n") : "");

    let text = "";
    if (useGemini) {
      const model = want || "gemini-flash-latest";
      const r = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(model) + ":generateContent", {
        method: "POST",
        headers: { "x-goog-api-key": gKey!, "content-type": "application/json" },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: { responseMimeType: "application/json", maxOutputTokens: 8192 } }),
      });
      const j: any = await r.json().catch(() => ({}));
      if (!r.ok) return out({ ok: false, error: "Gemini（" + model + "）：" + (j?.error?.message || r.status) }, 502);
      text = (j?.candidates?.[0]?.content?.parts || []).map((p: any) => p.text || "").join("");
      if (!text) return out({ ok: false, error: "Gemini 没给答案（" + (j?.candidates?.[0]?.finishReason || j?.promptFeedback?.blockReason || "空的") + "）" }, 502);
    } else {
      const model = want || "claude-sonnet-5-5";
      const r = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "x-api-key": aKey!, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({ model, max_tokens: 2000, messages: [{ role: "user", content: prompt }] }),
      });
      const j: any = await r.json().catch(() => ({}));
      if (!r.ok) return out({ ok: false, error: "Claude（" + model + "）：" + (j?.error?.message || r.status) }, 502);
      text = (j.content || []).map((c: any) => c.text || "").join("");
    }
    let recs: any;
    try { recs = JSON.parse(text.slice(text.indexOf("["), text.lastIndexOf("]") + 1)); }
    catch (_) { return out({ ok: false, error: "看不懂 AI 的回答：" + text.slice(0, 200) }, 502); }
    recs = (Array.isArray(recs) ? recs : []).slice(0, 8).map((x: any) => ({
      title: clip(x?.title, 80).replace(/[《》]/g, ""), author: clip(x?.author, 60), tag: clip(x?.tag, 30), reason: clip(x?.reason, 300),
    })).filter((x: any) => x.title);
    return out({ ok: true, recs });
  } catch (e: any) {
    return out({ ok: false, error: String(e?.message || e) }, 500);
  }
});
