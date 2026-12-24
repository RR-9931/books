// 书斋 · 荐书（Supabase Edge Function：books-ai）
// 两件事，都请 AI（Gemini 或 Claude）做：
//   ✨ 荐书：读书架上的书和阅读状态，推荐几本书架上没有的书。
//   📖 前情提要（action: "recap"）：读你读到的地方之前几章，整理人物和剧情，不剧透后面。
// 部署：Edge Functions → Deploy a new function → Via Editor，名字填 books-ai，贴上这整个文件 → Deploy。
// 部署后把 Verify JWT 关掉（这里自己检查登入 token）。
// AI 二选一，钥匙放在 Edge Functions → Secrets：
//   GEMINI_API_KEY    —— Google Gemini（aistudio.google.com 拿，有免费额度）。两把都有的话优先用这个。
//   ANTHROPIC_API_KEY —— Claude（别拖了拍照建待办用的是同一把）。
// 想换模型：在 Secrets 加 BOOKS_AI_MODEL，例如 gemini-flash-latest、claude-sonnet-5-5（gemini-pro-latest 要开付费，免费版额度是 0）。
//   名字是 claude 开头就用 Claude，gemini 开头就用 Gemini。
// Gemini 塞车（high demand）时：自己等一下重试 → 换 gemini-flash-lite-latest → 有 ANTHROPIC_API_KEY 的话再换 Claude。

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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Google says "high demand" / overloaded / rate limit → worth trying again or trying another model
const busy = (status: number, msg: string) => status === 429 || status >= 500 || /high demand|overloaded|unavailable|try again/i.test(msg);

async function geminiOnce(model: string, prompt: string, maxTokens: number, gKey: string) {
  const r = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(model) + ":generateContent", {
    method: "POST",
    headers: { "x-goog-api-key": gKey, "content-type": "application/json" },
    body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: { responseMimeType: "application/json", maxOutputTokens: Math.max(maxTokens, 8192) } }),
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) { const m = String(j?.error?.message || r.status); return { text: "", error: "Gemini（" + model + "）：" + m, busy: busy(r.status, m) }; }
  const text = (j?.candidates?.[0]?.content?.parts || []).map((p: any) => p.text || "").join("");
  if (!text) return { text: "", error: "Gemini 没给答案（" + (j?.candidates?.[0]?.finishReason || j?.promptFeedback?.blockReason || "空的") + "）", busy: false };
  return { text, busy: false };
}

async function claudeOnce(model: string, prompt: string, maxTokens: number, aKey: string) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": aKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model, max_tokens: Math.min(maxTokens, 4000), messages: [{ role: "user", content: prompt }] }),
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) { const m = String(j?.error?.message || r.status); return { text: "", error: "Claude（" + model + "）：" + m, busy: busy(r.status, m) }; }
  return { text: (j.content || []).map((c: any) => c.text || "").join(""), busy: false };
}

// one prompt in, the model's text out (or a readable error).
// Gemini busy → wait and retry, then the lighter Flash-Lite (its own quota), then Claude if that key exists.
async function askAI(prompt: string, maxTokens: number, useGemini: boolean, want: string, gKey?: string, aKey?: string): Promise<{ text: string; error?: string }> {
  const plan: { kind: "g" | "c"; model: string }[] = [];
  if (useGemini) {
    const main = want || "gemini-flash-latest";
    plan.push({ kind: "g", model: main }, { kind: "g", model: main });
    for (const m of ["gemini-flash-latest", "gemini-flash-lite-latest"]) if (m !== main) plan.push({ kind: "g", model: m });
    if (aKey) plan.push({ kind: "c", model: "claude-sonnet-5-5" });
  } else {
    const main = want || "claude-sonnet-5-5";
    plan.push({ kind: "c", model: main }, { kind: "c", model: main });
    if (gKey) plan.push({ kind: "g", model: "gemini-flash-latest" });
  }
  let first = "", last = "";
  for (let i = 0; i < plan.length; i++) {
    if (i) await sleep(i === 1 ? 1500 : 800);
    const p = plan[i];
    let r: { text: string; error?: string; busy: boolean };
    try { r = p.kind === "g" ? await geminiOnce(p.model, prompt, maxTokens, gKey!) : await claudeOnce(p.model, prompt, maxTokens, aKey!); }
    catch (e: any) { r = { text: "", error: String(e?.message || e), busy: true }; }
    if (!r.error) return { text: r.text };
    first = first || r.error; last = r.error;
    if (!r.busy) return { text: "", error: r.error };
  }
  return { text: "", error: "busy：" + (last || first) };
}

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
    const ask = (prompt: string, maxTokens: number) => askAI(prompt, maxTokens, useGemini, want, gKey, aKey);

    if (body.action === "recap") {
      const titles = (Array.isArray(body.titles) ? body.titles : []).slice(-300).map((t: unknown) => clip(t, 60)).filter(Boolean);
      const text = String(body.text || "").slice(-24000);
      if (!text.trim()) return out({ ok: false, error: "没有内容可以整理" }, 400);
      const prompt = "下面是一本小说《" + clip(body.title, 80) + "》" + (body.author ? "（作者：" + clip(body.author, 40) + "）" : "")
        + "里，读者读到的地方之前的内容。读者隔了几天没读，忘了前面的剧情，请帮他做前情提要。\n"
        + "要求：\n- 只根据下面给的内容和章节名写，不要剧透「读到这里」之后的任何情节，就算你读过这本书也不要讲后面。\n"
        + "- 用简体中文，口语一点，像朋友帮他回忆。\n- story：前面发生了什么，重点放在最近几章，150 到 300 字。\n"
        + "- now：他读到的那个位置，正在发生什么，一两句。\n- people：最近几章重要的人物，最多 10 个，每个一句话说他是谁、跟主角什么关系。\n"
        + "只输出 JSON，不要任何其他文字：{\"now\":\"…\",\"story\":\"…\",\"people\":[{\"name\":\"…\",\"who\":\"…\"}]}\n\n"
        + "目前读到：" + clip(body.upto, 60) + "\n\n最近的章节名（旧到新）：\n" + titles.join("\n") + "\n\n最近几章的内容：\n" + text;
      const r = await ask(prompt, 4000);
      if (r.error) return out({ ok: false, error: r.error }, 502);
      let res: any;
      try { res = JSON.parse(r.text.slice(r.text.indexOf("{"), r.text.lastIndexOf("}") + 1)); }
      catch (_) { return out({ ok: false, error: "看不懂 AI 的回答：" + r.text.slice(0, 200) }, 502); }
      const people = (Array.isArray(res.people) ? res.people : []).slice(0, 12).map((x: any) => ({ name: clip(x?.name, 30), who: clip(x?.who, 120) })).filter((x: any) => x.name);
      return out({ ok: true, now: clip(res.now, 300), story: String(res.story || "").trim().slice(0, 1500), people });
    }
    if (body.action && body.action !== "recs") return out({ ok: false, error: "action" }, 400);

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

    const ar = await ask(prompt, 8192);
    if (ar.error) return out({ ok: false, error: ar.error }, 502);
    const text = ar.text;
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
