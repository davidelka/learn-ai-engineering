// The AI tutor chat of the hub: a settings dialog (API keys, model) and a chat panel on every page.
// It calls the provider's API straight from the browser, with the learner's own key: Anthropic (Messages API),
// OpenAI (Responses API) or Google (Gemini API). One key per provider; the chosen model decides which is used.
//
// Context sent with every request (see buildContext):
//   block 1: the tutor brief (tutor/brief.js) + the syllabus from course.js
//   block 2: the WHOLE current unit as text (lesson, lab guide, live findings, the lab's README.md and HINTS.md
//            embedded by build_hub.py as window.LABDOCS)
//   each user turn: a short bracketed note of where the learner is (unit, station, slide)
// The two blocks are the system prompt. They come first and stay the same for every question in a unit, so each
// provider can serve them from its prompt cache: Anthropic with an explicit cache_control on block 2, OpenAI and
// Gemini automatically for a repeated prefix.
// This file runs before the engine script, so it touches the page's globals only at call time.
(function () {
  "use strict";
  // Prices in USD per million tokens: inp = input, out = output, read = cached input, write = cache write.
  // Checked December 2026. They change: the answer's cost line is an estimate, and the provider's bill is the truth.
  const PROVIDERS = {
    anthropic: {
      name: "Anthropic", host: "api.anthropic.com", keyHint: "sk-ant-…",
      keyUrl: "https://platform.claude.com/keys/api-keys", keyWhere: "Claude Console",
      models: [
        { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", note: "ברירת המחדל: איכות טובה במחיר בינוני", inp: 2, out: 10, read: 0.1, write: 2.5 },
        { id: "claude-opus-5-5", name: "Claude Opus 5.5", note: "החזק ביותר, בערך פי שניים מ-Sonnet", inp: 4, out: 20, read: 0.2, write: 5 },
        { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", note: "הזול והמהיר ביותר, לשאלות קצרות", inp: 0.1, out: 0.5, read: 0.01, write: 0.125 },
      ],
      test: "claude-haiku-5-5",
    },
    openai: {
      name: "OpenAI", host: "api.openai.com", keyHint: "sk-…",
      keyUrl: "https://platform.openai.com/api-keys", keyWhere: "OpenAI Platform",
      models: [
        { id: "gpt-6.2-sol", name: "GPT-6.2 Sol", note: "איזון בין איכות למחיר", inp: 2, out: 10, read: 0.1, write: 2.5 },
        { id: "gpt-6.3-astra", name: "GPT-6.3 Astra", note: "הדגל, יקר פי ארבעה מ-Sol", inp: 8, out: 40, read: 0.4, write: 10 },
        { id: "gpt-6-luna", name: "GPT-6 Luna", note: "הזול ביותר, לשאלות קצרות", inp: 0.1, out: 0.5, read: 0.01, write: 0.1 },
      ],
      test: "gpt-6-luna",
    },
    gemini: {
      name: "Google Gemini", host: "generativelanguage.googleapis.com", keyHint: "AIza…",
      keyUrl: "https://aistudio.google.com/apikey", keyWhere: "Google AI Studio",
      models: [
        { id: "gemini-3.8-flash", name: "Gemini 3.8 Flash", note: "מהיר וזול; המחיר עולה פי שניים ב-1 בינואר 2027", inp: 0.75, out: 3.75, read: 0.075, write: 0.75 },
        { id: "gemini-4-argon", name: "Gemini 4 Argon", note: "הדגל של Google", inp: 4, out: 20, read: 0.4, write: 4 },
        { id: "gemini-3.5-flash-lite", name: "Gemini 3.5 Flash-Lite", note: "הזול ביותר, לשאלות קצרות", inp: 0.3, out: 2.5, read: 0.03, write: 0.3 },
      ],
      test: "gemini-3.5-flash-lite",
    },
  };
  const PROVIDER_IDS = Object.keys(PROVIDERS);
  const DEFAULT_MODEL = "anthropic:claude-sonnet-5-5";
  const MAX_TOKENS = 4096;
  const MAX_HISTORY = 40;
  const CHARS_PER_TOKEN = 3.5;   // rough, for text that mixes Hebrew and English; shown as an estimate only
  const K = { key: "aie-ai-key:", remember: "aie-ai-remember", model: "aie-ai-model2", custom: "aie-ai-custom:", chat: "aie-ai-chat:" };
  const QUIZ_MARK = "✔ התשובה הנכונה (למדריך בלבד)";

  /* ---------------- storage: localStorage may throw (file://, privacy modes); fall back to memory ---------------- */
  const mem = {};
  function area(session) { try { return session ? window.sessionStorage : window.localStorage; } catch (e) { return null; } }
  const store = {
    get(k, session) {
      try { const a = area(session); const v = a && a.getItem(k); if (v !== null && v !== undefined) return v; } catch (e) {}
      const m = mem[(session ? "s:" : "l:") + k]; return m === undefined ? null : m;
    },
    set(k, v, session) {
      try { const a = area(session); if (!a) throw new Error("no storage"); a.setItem(k, v); delete mem[(session ? "s:" : "l:") + k]; return true; }
      catch (e) { mem[(session ? "s:" : "l:") + k] = v; return false; }
    },
    del(k) {
      for (const s of [false, true]) { try { const a = area(s); if (a) a.removeItem(k); } catch (e) {} delete mem[(s ? "s:" : "l:") + k]; }
    },
  };
  // one key per provider; "remember" applies to all of them
  const getKey = (p) => store.get(K.key + p, false) || store.get(K.key + p, true) || "";
  const anyKey = () => PROVIDER_IDS.some((p) => getKey(p));
  const getRemember = () => store.get(K.remember, false) !== "0";
  function saveKey(p, key, remember) {
    store.del(K.key + p);
    if (key) store.set(K.key + p, key, !remember);
  }
  // the chosen model, stored as "provider:modelId"; "provider:*" means the custom model id typed for that provider
  function getChoice() {
    const v = store.get(K.model, false) || DEFAULT_MODEL;
    const i = v.indexOf(":"), p = v.slice(0, i), id = v.slice(i + 1);
    if (!PROVIDERS[p]) return parseChoice(DEFAULT_MODEL);
    if (id === "*") { const c = (store.get(K.custom + p, false) || "").trim(); return c ? { p, id: c, custom: true } : parseChoice(DEFAULT_MODEL); }
    return PROVIDERS[p].models.some((m) => m.id === id) ? { p, id } : parseChoice(DEFAULT_MODEL);
  }
  function parseChoice(v) { const i = v.indexOf(":"); return { p: v.slice(0, i), id: v.slice(i + 1) }; }
  function modelInfo(p, id) {
    const P = PROVIDERS[p] || PROVIDERS.anthropic;
    return P.models.find((x) => x.id === id) || { id, name: id, custom: true };   // a custom id: no known price
  }

  /* ---------------- small helpers ---------------- */
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const el = (html) => { const t = document.createElement("template"); t.innerHTML = html.trim(); return t.content.firstElementChild; };
  const pad = (n) => String(n).padStart(2, "0");
  const num = (n) => Number(n || 0).toLocaleString("en-US");
  const HEB = /[֐-׿]/;

  function loadScript(src) {
    return new Promise((ok, fail) => { const s = document.createElement("script"); s.src = src; s.onload = ok; s.onerror = () => fail(new Error(src)); document.head.append(s); });
  }
  const loadedFiles = new Set();
  async function loadOnce(src) { if (!src || loadedFiles.has(src)) return; await loadScript(src); loadedFiles.add(src); }

  /* ---------------- where the learner is ---------------- */
  const STATION_NAMES = ["מטרה", "מבוא", "מצגת", "מגרש משחקים", "מעבדה", "מבחן", "מסכם"];
  const STATION_KEYS = ["goal", "intro", "slides", "play", "lab", "quiz", "sum"];
  function unitId() {
    const m = location.hash.match(/^#l(\d\d)/);
    return m && window.LESSONS && window.LESSONS[m[1]] ? m[1] : null;
  }
  function unitLabel(id) {
    const t = ((window.COURSE || {}).topics || []).find((x) => pad(x.n) === id);
    return (t && t.label) || ((window.LESSONS || {})[id] || {}).label || id;
  }
  function progressOf(id) {
    try { const p = JSON.parse(store.get("aie-progress-v1", false) || "{}"); return { stations: (p.stations || {})[id] || {}, quiz: (p.quiz || {})[id] || null }; }
    catch (e) { return { stations: {}, quiz: null }; }
  }
  function whereNote() {
    const id = unitId();
    if (!id) return "הלומד בדף הבית של ה-hub (מפת הקורס), לא בתוך יחידה.";
    const L = window.LESSONS[id];
    const cur = document.querySelector('.st[aria-current="step"]');
    const si = cur ? +cur.dataset.i : -1;
    let s = `הלומד ביחידה ${unitLabel(id)} (${L.title})`;
    if (si >= 0) s += `, תחנה ${si + 1} מתוך 7: ${STATION_NAMES[si]}`;
    const sl = window.HUB_SLIDE;
    if (si === 2 && sl && sl.id === id && L.slides && L.slides[sl.i]) s += `, שקופית ${sl.i + 1} מתוך ${L.slides.length}: "${plain(L.slides[sl.i].title)}"`;
    const p = progressOf(id);
    const done = STATION_KEYS.map((k, i) => (p.stations[k] ? STATION_NAMES[i] : null)).filter(Boolean);
    s += `. תחנות שסומנו כהושלמו: ${done.length ? done.join(", ") : "אף אחת"}`;
    s += p.quiz ? `. הבוחן של היחידה הושלם (ציון אחרון ${p.quiz.last}/${p.quiz.total}).` : ". הלומד עוד לא השלים את הבוחן של היחידה.";
    return s;
  }

  /* ---------------- HTML of the course content -> Markdown-ish text for the model ---------------- */
  function plain(html) { return md(html).replace(/\s+/g, " ").trim(); }
  function tidy(s) {
    return s.replace(/[ \t]+\n/g, "\n").replace(/\n[ \t]*\n\s*/g, "\n\n").replace(/^\s+|\s+$/g, "");
  }
  function md(html) {
    if (html == null) return "";
    const t = document.createElement("template");
    t.innerHTML = String(html);
    return tidy(conv(t.content));
  }
  // richText in the engine: a string is HTML only when it holds one of these tags; otherwise it is shown as text
  const rich = (t) => (/<\/?(code|b|i|em|strong|br|a)\b/.test(t || "") ? md(t) : String(t || ""));
  function conv(n) {
    if (n.nodeType === 3) return n.nodeValue.replace(/\s+/g, " ");
    if (n.nodeType !== 1 && n.nodeType !== 11) return "";
    const kids = () => Array.from(n.childNodes).map(conv).join("");
    const tag = n.nodeName.toUpperCase();
    switch (tag) {
      case "SCRIPT": case "STYLE": case "TEMPLATE": case "VIDEO": case "AUDIO": case "CANVAS": case "BUTTON": case "INPUT": return "";
      case "SVG": { const lab = n.getAttribute("aria-label") || (n.querySelector("title") || {}).textContent; return lab ? `[איור: ${lab}]` : ""; }
      case "IMG": return n.getAttribute("alt") ? `[תמונה: ${n.getAttribute("alt")}]` : "";
      case "BR": return "\n";
      case "HR": return "\n\n---\n\n";
      case "B": case "STRONG": case "I": case "EM": {
        const raw = kids(), s = raw.trim(), mark = tag === "B" || tag === "STRONG" ? "**" : "*";
        return s ? (/^\s/.test(raw) ? " " : "") + mark + s + mark + (/\s$/.test(raw) ? " " : "") : raw;
      }
      case "CODE": return n.closest && n.closest("pre") ? n.textContent : "`" + n.textContent.replace(/\s+/g, " ").replace(/`/g, "'") + "`";
      case "PRE": return "\n\n```\n" + n.textContent.replace(/^\n+|\s+$/g, "") + "\n```\n\n";
      case "A": {
        const s = kids().trim(); const href = n.getAttribute("href") || "";
        return /^https?:\/\//.test(href) && href !== s ? `${s} (${href})` : s;
      }
      case "H1": case "H2": case "H3": case "H4": case "H5": case "H6": return `\n\n#### ${kids().trim()}\n\n`;
      case "UL": case "OL": {
        let i = 0;
        const items = Array.from(n.children).filter((c) => c.nodeName.toUpperCase() === "LI").map((li) => {
          i++;
          const body = tidy(Array.from(li.childNodes).map(conv).join("")).replace(/\n/g, "\n   ");
          return (tag === "OL" ? `${i}. ` : "- ") + body;
        });
        return "\n\n" + items.join("\n") + "\n\n";
      }
      case "DETAILS": {
        const sum = Array.from(n.children).find((c) => c.nodeName.toUpperCase() === "SUMMARY");
        const kind = n.classList.contains("again") ? "הסבר נוסף" : n.classList.contains("more") ? "הרחבה" : "בלוק מתקפל";
        const title = sum ? tidy(conv(sum)).replace(/\s+/g, " ") : "";
        const body = tidy(Array.from(n.childNodes).filter((c) => c !== sum).map(conv).join(""));
        return `\n\n[${kind}${title ? ": " + title : ""}]\n${body}\n[סוף ה${kind === "הרחבה" ? "הרחבה" : kind === "הסבר נוסף" ? "הסבר הנוסף" : "בלוק"}]\n\n`;
      }
      case "TABLE": {
        const rows = Array.from(n.querySelectorAll("tr")).map((tr) => "- " + Array.from(tr.cells).map((c) => tidy(conv(c)).replace(/\s+/g, " ")).join(" · "));
        return "\n\n" + rows.join("\n") + "\n\n";
      }
      case "DT": return `\n**${kids().trim()}**: `;
      case "DD": return kids().trim() + "\n";
      case "P": case "DIV": case "SECTION": case "ARTICLE": case "BLOCKQUOTE": case "FIGURE": case "FIGCAPTION": case "DL": case "SUMMARY":
        return `\n\n${kids().trim()}\n\n`;
      default: return kids();
    }
  }

  /* ---------------- the context: block 1 (course) and block 2 (unit) ---------------- */
  function syllabus() {
    const C = window.COURSE || { phases: [], topics: [] };
    const out = ["## הסילבוס: כל היחידות לפי השלבים", ""];
    for (const ph of C.phases) {
      out.push(`### ${ph.name}`, `${ph.sub}${ph.project ? ". " + ph.project : ""}`);
      for (const t of C.topics.filter((x) => x.phase === ph.id)) out.push(`- ${t.label || pad(t.n)} · ${t.title}: ${t.he}`);
      out.push("");
    }
    out.push("מספר היחידה הוא מה שמופיע לפני הנקודה (1 עד 28, M1, M2, F1, F2, F3). בכתובות של ה-hub (#l29) לפרויקטים יש מספרים פנימיים: M1=29, M2=30, F1=31, F2=32, F3=33.");
    return out.join("\n");
  }
  function block1() { return (window.TUTOR_BRIEF || "") + "\n\n" + syllabus(); }

  function unitText(id) {
    const L = window.LESSONS[id];
    const G = (window.LABGUIDE || {})[id] || {};
    const D = (window.LABDOCS || {})[id] || {};
    const out = [];
    const sec = (title, body) => { body = String(body || "").trim(); if (body) out.push(`## ${title}\n\n${body}`); };
    out.push(`# היחידה הנוכחית: ${unitLabel(id)} · ${L.title}\n\n${plain(L.he)}\n\nזמן משוער: ${plain(L.hours)}\n\nזה כל התוכן של היחידה כפי שהלומד רואה אותו ב-hub, תחנה אחרי תחנה, ואחריו ה-README וה-HINTS של המעבדה. הבוחן מסומן כחומר למדריך בלבד.`);
    if (L.about) sec("על הפרויקט", md(L.about));
    sec("תחנה 1, מטרה: בסוף היחידה הלומד ידע", (L.goals || []).map((g, i) => `${i + 1}. ${md(g).replace(/\n/g, "\n   ")}`).join("\n"));
    sec("איך היחידה מתחברת לשאר הקורס", md(L.connects));
    const I = L.intro || {};
    const intro = [];
    if (I.animation) intro.push(`#### אנימציה: ${plain(I.animationTitle || "")}\n\n${md(I.animationGuide || "")}`);
    if (I.lead) intro.push(md(I.lead));
    for (const c of I.clips || []) intro.push(`#### סרטון הסבר שנבנה לקורס: ${c.title}\n\n${md(c.why)}`);
    if ((I.videos || []).length) intro.push("#### סרטונים וקריאה נבחרים\n\n" + I.videos.map((v) => `- ${v.required ? "חובה" : "רשות"}: ${v.title} (${v.who}, ${v.minutes} דק׳)${v.part ? ", " + v.part : ""}. ${v.why || ""} ${v.url || ""}`).join("\n"));
    sec("תחנה 2, מבוא", intro.join("\n\n"));
    const N = (L.slides || []).length;
    sec(`תחנה 3, מצגת (${N} שקופיות)`, (L.slides || []).map((s, k) => `### שקופית ${k + 1} מתוך ${N}: ${plain(s.title)}${s.kicker ? ` (${s.kicker})` : ""}\n\n${md(s.html)}`).join("\n\n"));
    const play = [];
    for (const s of L.sims || []) play.push(`### סימולציה: ${s.title}\n\n${s.lead || ""}\n\nמשימות:\n${(s.tasks || []).map((t, i) => `${i + 1}. ${md(t)}`).join("\n")}\n\n(הסימולציה עצמה רצה בדפדפן; אתה לא רואה את המצב שלה. אם צריך, בקש מהלומד לתאר מה הוא רואה.)`);
    if (!(L.sims || []).length && L.play) {
      const P = L.play;
      play.push(`### ${P.title || "שאלות חשיבה"}\n\n${md(P.html || "")}`);
      (P.tasks || []).forEach((t, i) => play.push(`#### שאלה ${i + 1}: ${t.q}\n\nהתשובה (מוסתרת אצל הלומד מאחורי "תשובה"):\n\n${md(t.a)}`));
    }
    sec("תחנה 4, מגרש משחקים", play.join("\n\n"));
    const lab = [];
    const B = L.lab || {};
    if (B.intro) lab.push(md(B.intro));
    if (B.repoPath) lab.push(`התיקייה בריפו: ${B.repoPath}`);
    const gd = G.guide || {};
    if (gd.goal) lab.push("#### מה באים לעשות במעבדה\n\n" + md(gd.goal));
    if (gd.flow) lab.push("#### איך המעבדה בנויה\n\n" + md(gd.flow));
    if (gd.untested) lab.push("#### מה נבדק בבניית המעבדה, ומה לא\n\n" + md(gd.untested));
    if ((gd.map || []).length) lab.push("#### מפת הקבצים\n\n" + gd.map.map((m) => `- ${m.path}: ${plain(m.role)}`).join("\n"));
    if ((B.setup || []).length) lab.push("#### הכנה, פעם אחת\n\n```bash\n" + B.setup.join("\n") + "\n```");
    const tools = G.toolsDetail || gd.toolsDetail;
    if ((tools || []).length) lab.push("#### הכלים\n\n" + tools.map((t) => `- **${t.name}** (${t.path}). מה זה: ${plain(t.what)} איך משתמשים: ${plain(t.how)} הקשר למעבדה: ${plain(t.why)}`).join("\n"));
    else if ((B.tools || []).length) lab.push("#### הכלים\n\n" + B.tools.map((t) => `- ${plain(t)}`).join("\n"));
    if ((B.exercises || []).length) {
      lab.push("#### התרגילים\n\n" + B.exercises.map((ex) => {
        let s = `##### ${ex.id.replace("ex", "תרגיל ")}: ${ex.title}\n\n${rich(ex.text)}`;
        if (ex.cmd) s += "\n\n```bash\n" + ex.cmd + "\n```";
        const code = (G.code || {})[ex.id];
        if (code) s += "\n\nמה קורה בקוד (מדריך המעבדה):\n\n" + md(code);
        return s;
      }).join("\n\n"));
    }
    sec("תחנה 5, מעבדה", lab.join("\n\n"));
    const live = (window.LIVE || {})[id] || [];
    if (live.length) sec("ממצאים חיים (מדידות אמיתיות שנעשו אחרי כתיבת השקופיות; כשהם סותרים שקופית, הם נכונים)", live.map((x) => `- ${x.date}: ${plain(x.text)}`).join("\n"));
    // the two files as they are in the repo; their own "##" headings sit between explicit markers
    const doc = (name, text) => `===== תחילת ${D.path}/${name} =====\n\n${String(text).replace(/^\s*<div dir="rtl">\s*|\s*<\/div>\s*$/g, "")}\n\n===== סוף ${D.path}/${name} =====`;
    if (D.readme) sec("README.md של המעבדה", doc("README.md", D.readme));
    if (D.hints) sec("HINTS.md של המעבדה: רמזים מדורגים. לחשוף רמה אחת בכל פעם, רק את הרמה הבאה שהלומד עוד לא קרא", doc("HINTS.md", D.hints));
    const Q = L.quiz || [];
    if (Q.length) {
      sec(`תחנה 6, מבחן (${Q.length} שאלות): למדריך בלבד`,
        "הלומד רואה את השאלות ואת האפשרויות בסדר אקראי. אל תחשוף תשובה נכונה לפני שהלומד ענה על השאלה או ביקש במפורש.\n\n" +
        Q.map((q, i) => `### שאלה ${i + 1}\n\n${rich(q.q)}\n\nהאפשרויות:\n${q.options.map((o) => `- ${rich(o)}`).join("\n")}\n\n${QUIZ_MARK}: ${rich(q.options[q.correct])}\n\nההסבר שהלומד רואה אחרי שענה: ${md(q.explain)}`).join("\n\n"));
    }
    const S = L.summary || {};
    const sum = [];
    if ((S.points || []).length) sum.push("#### מה חשוב לזכור\n\n" + S.points.map((p) => `- **${plain(p.t)}**: ${md(p.b)}`).join("\n"));
    if ((S.glossary || []).length) sum.push("#### מילון מושגים\n\n" + S.glossary.map(([t, d]) => `- **${t}**: ${d}`).join("\n"));
    if ((S.reading || []).length) sum.push("#### לקריאה נוספת\n\n" + S.reading.map((r) => `- ${r.title}: ${r.url}. ${r.note || r.why || ""}`).join("\n"));
    sec("תחנה 7, מסכם", sum.join("\n\n"));
    return out.join("\n\n");
  }
  function homeText() {
    const C = window.COURSE || { topics: [] };
    const goals = window.TUTOR_GOALS || {};
    const out = ["# הלומד בדף הבית", "", "לא נטענה יחידה מסוימת. הנה כל היחידות עם המטרות שלהן, כדי לעזור לבחור מה ללמוד, לתכנן, או לענות בקצרה ולהפנות ליחידה הנכונה.", ""];
    for (const t of C.topics) {
      const id = pad(t.n); const L = (window.LESSONS || {})[id] || {};
      const g = (L.goals || goals[id] || []).map((x) => `  - ${plain(x)}`).join("\n");
      out.push(`## ${t.label || id} · ${t.title}`, `${t.he}${L.hours ? ` (${plain(L.hours)})` : ""}`, g, "");
    }
    return out.join("\n");
  }
  const ctxCache = {};
  async function ensureData(id) {
    const T = window.TUTOR_FILES || [];
    for (const f of T) await loadOnce(f);                          // web build: brief and goals load only with the chat
    if (id) {
      if (window.LESSONS[id] && window.LESSONS[id].stub && window.ensureLesson) await window.ensureLesson(id);
      const f = (window.LABDOC_FILES || {})[id];                    // web build: this unit's README and HINTS
      if (f) await loadOnce(f);
    }
  }
  async function buildContext() {
    const id = unitId();
    await ensureData(id);
    const k = id || "home";
    if (!ctxCache[k]) ctxCache[k] = { id, b1: block1(), b2: id ? unitText(id) : homeText() };
    return ctxCache[k];
  }

  /* ---------------- the API: one request shape per provider, one usage shape for the UI ---------------- */
  function apiError(p, status, body) {
    const err = body && (body.error || (Array.isArray(body) && body[0] && body[0].error));
    const e = new Error((err && err.message) || (status ? "HTTP " + status : "error"));
    e.status = status || (err && typeof err.code === "number" ? err.code : 0);
    e.type = err && (err.type || err.status || (typeof err.code === "string" ? err.code : ""));
    e.provider = p; return e;
  }
  function errorText(p, e) {
    if (e && e.name === "AbortError") return "נעצר.";
    const P = PROVIDERS[p] || PROVIDERS.anthropic, host = P.host, where = P.keyWhere;
    const t = String((e && e.type) || ""), s = e && e.status;
    if (!s && !t) {
      return `לא הצלחתי להגיע ל-${host}. בדוק את החיבור לאינטרנט. אם ה-hub פתוח כקובץ מהדיסק (file://) והבעיה חוזרת, ייתכן שהדפדפן חוסם את הבקשה: פתח את אתר הקורס, או הרץ את גרסת האתר מקומית (python hub/build_hub.py --target web ואז python -m http.server -d hub/dist 8000) ופתח את http://localhost:8000.`;
    }
    if (s === 401 || /authentication|unauthenticated|invalid_api_key/i.test(t)) return `המפתח של ${P.name} לא התקבל (401). בדוק בהגדרות שהעתקת אותו במלואו, ושהוא לא בוטל ב-${where}.`;
    if (s === 403 || /permission/i.test(t)) return `למפתח אין הרשאה לבקשה הזו (403). בדוק את ההרשאות של המפתח ב-${where}.`;
    if (s === 404 || /not_found/i.test(t)) return "המודל לא נמצא (404). ייתכן שהשם שלו השתנה: בחר מודל אחר בהגדרות, או הקלד את המזהה העדכני בשדה \"מזהה מודל אחר\".";
    if (s === 413 || /too_large/i.test(t)) return "הבקשה גדולה מדי (413). נסה לנקות את השיחה.";
    if (s === 429 || /rate_limit|resource_exhausted|insufficient_quota/i.test(t)) return `יותר מדי בקשות, או שנגמרו המכסה או הקרדיט בחשבון (429). חכה רגע ונסה שוב, ובדוק את המגבלות והיתרה ב-${where}.`;
    if (s === 529 || /overloaded|unavailable/i.test(t)) return `השרתים של ${P.name} עמוסים כרגע (${s || t}). נסה שוב בעוד דקה.`;
    if (s >= 500) return `תקלה בצד של ${P.name} (${s}). נסה שוב בעוד רגע.`;
    if (s === 400 || /invalid/i.test(t)) return `הבקשה נדחתה (400). אם ההודעה למטה מדברת על יתרה או על חיוב (credit, billing), צריך להוסיף קרדיט בחשבון ב-${where}.`;
    return `שגיאה (${s || t}).`;
  }
  function endpoint(p, model, stream) {
    if (p === "openai") return "https://api.openai.com/v1/responses";
    if (p === "gemini") return `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}`;
    return "https://api.anthropic.com/v1/messages";
  }
  function headers(p, key) {
    if (p === "openai") return { authorization: "Bearer " + key, "content-type": "application/json" };
    if (p === "gemini") return { "x-goog-api-key": key, "content-type": "application/json" };
    return { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json", "anthropic-dangerous-direct-browser-access": "true" };
  }
  // the request body: same content, three shapes. msgs = [{ role: "user" | "assistant", text }]
  function requestBody(p, model, ctx, msgs, stream, maxTokens) {
    if (p === "openai") {
      return { model, instructions: ctx ? ctx.b1 + "\n\n" + ctx.b2 : undefined, input: msgs.map((m) => ({ role: m.role, content: m.text })),
        max_output_tokens: maxTokens, stream, store: false };
    }
    if (p === "gemini") {
      const b = { contents: msgs.map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.text }] })), generationConfig: { maxOutputTokens: maxTokens } };
      if (ctx) b.systemInstruction = { parts: [{ text: ctx.b1 + "\n\n" + ctx.b2 }] };
      return b;
    }
    const b = { model, max_tokens: maxTokens, messages: msgs.map((m) => ({ role: m.role, content: m.text })), stream };
    if (ctx) b.system = [{ type: "text", text: ctx.b1 }, { type: "text", text: ctx.b2, cache_control: { type: "ephemeral" } }];
    return b;
  }
  async function post(p, key, url, body, signal) {
    let res;
    try { res = await fetch(url, { method: "POST", headers: headers(p, key), body: JSON.stringify(body), signal }); }
    catch (e) { if (e && e.name === "AbortError") throw e; throw apiError(p, 0, null); }
    if (!res.ok) { let j = null; try { j = await res.json(); } catch (e) {} throw apiError(p, res.status, j); }
    return res;
  }
  // usage, normalized: { inp (uncached input), write (written to the cache), read (read from the cache), out (incl. thinking) }
  function normUsage(p, u) {
    if (!u) return null;
    if (p === "openai") {
      const d = u.input_tokens_details || {}, read = d.cached_tokens || 0, write = d.cache_write_tokens || 0;
      return { inp: Math.max(0, (u.input_tokens || 0) - read - write), read, write, out: u.output_tokens || 0 };
    }
    if (p === "gemini") {
      const read = u.cachedContentTokenCount || 0;
      return { inp: Math.max(0, (u.promptTokenCount || 0) - read), read, write: 0, out: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0) };
    }
    return { inp: u.input_tokens || 0, read: u.cache_read_input_tokens || 0, write: u.cache_creation_input_tokens || 0, out: u.output_tokens || 0 };
  }
  // stream one answer; onText gets text deltas, onUsage the provider's raw usage objects (merged by the caller)
  async function streamAnswer(p, key, model, ctx, msgs, signal, onText, onUsage) {
    const res = await post(p, key, endpoint(p, model, true), requestBody(p, model, ctx, msgs, true, MAX_TOKENS), signal);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    const handle = (raw) => {
      const data = raw.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
      if (!data || data === "[DONE]") return;
      let ev; try { ev = JSON.parse(data); } catch (e) { return; }
      if (p === "openai") {
        if (ev.type === "response.output_text.delta") onText(ev.delta || "");
        else if ((ev.type === "response.completed" || ev.type === "response.incomplete") && ev.response && ev.response.usage) onUsage(ev.response.usage);
        else if (ev.type === "response.failed" || ev.type === "error") throw apiError(p, 0, { error: (ev.response && ev.response.error) || ev.error || { type: "api_error", message: ev.message || "stream error" } });
      } else if (p === "gemini") {
        if (ev.error) throw apiError(p, ev.error.code, ev);
        for (const c of ev.candidates || []) for (const part of (c.content && c.content.parts) || []) if (part.text && !part.thought) onText(part.text);
        if (ev.usageMetadata) onUsage(ev.usageMetadata);
      } else {
        if (ev.type === "message_start" && ev.message && ev.message.usage) onUsage(ev.message.usage);
        else if (ev.type === "content_block_delta" && ev.delta && ev.delta.type === "text_delta") onText(ev.delta.text || "");
        else if (ev.type === "message_delta" && ev.usage) onUsage(ev.usage);
        else if (ev.type === "error") throw apiError(p, 0, ev.error ? ev : { error: { type: "api_error", message: "stream error" } });
      }
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let m;
      while ((m = buf.match(/\r?\n\r?\n/))) { const raw = buf.slice(0, m.index); buf = buf.slice(m.index + m[0].length); handle(raw); }
    }
    if (buf.trim()) handle(buf);
  }
  // a tiny request without streaming, to check that a key works
  async function testKey(p, key) {
    const model = PROVIDERS[p].test;
    const r = await post(p, key, endpoint(p, model, false), requestBody(p, model, null, [{ role: "user", text: "ping" }], false, 16));
    await r.json();
    return modelInfo(p, model).name;
  }
  function costOf(p, model, u) {
    const m = modelInfo(p, model);
    if (m.custom || !u) return null;
    return (u.inp * m.inp + u.write * m.write + u.read * m.read + u.out * m.out) / 1e6;
  }
  function usageLine(p, model, u) {   // HTML: numbers and English in LTR isolates, so they stay in place inside Hebrew
    if (!u) return "";
    const b = (x) => `<bdi dir="ltr">${esc(x)}</bdi>`;
    const parts = [b(modelInfo(p, model).name), `קלט ${b(num(u.inp + u.write + u.read))} טוקנים`];
    if (u.read) parts.push(`${b(num(u.read))} מתוכם מה-${b("cache")}`);
    if (u.write) parts.push(`${b(num(u.write))} נכתבו ל-${b("cache")}`);
    parts.push(`פלט ${b(num(u.out))}`);
    const c = costOf(p, model, u);
    parts.push(c === null ? "עלות: לא ידועה (מודל שהוקלד ידנית)" : `עלות כ-${b("$" + (c < 0.01 ? c.toFixed(4) : c.toFixed(3)))} (הערכה)`);
    return parts.join(" · ");
  }

  /* ---------------- Markdown from the model -> safe HTML (everything escaped first) ---------------- */
  function inline(s) {
    const codes = [], links = [];
    s = s.replace(/[\u0000\u0001]/g, "");
    s = s.replace(/`([^`\n]+)`/g, (_, c) => { codes.push(c); return `\u0000${codes.length - 1}\u0000`; });
    s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, t, u) => { links.push([t, u]); return `\u0001${links.length - 1}\u0001`; });
    const fmt = (x) => esc(x)
      .replace(/\*\*(?=\S)([^*\n]+?)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^*\w])\*(?=\S)([^*\n]+?)\*(?![*\w])/g, "$1<em>$2</em>");
    s = fmt(s);
    s = s.replace(/\u0001(\d+)\u0001/g, (_, k) => { const [t, u] = links[+k]; return `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer">${fmt(t)}</a>`; });
    s = s.replace(/\u0000(\d+)\u0000/g, (_, k) => `<code dir="ltr">${esc(codes[+k])}</code>`);
    return s;
  }
  function renderMd(src) {
    const lines = String(src || "").replace(/\r\n?/g, "\n").split("\n");
    let html = "", para = [];
    const stack = [];   // open lists: { type, indent, li }
    const flush = () => { if (para.length) { html += `<p dir="auto">${inline(para.join(" "))}</p>`; para = []; } };
    const closeTop = () => { const t = stack.pop(); if (t.li) html += "</li>"; html += `</${t.type}>`; };
    const closeLists = () => { while (stack.length) closeTop(); };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const fence = line.match(/^\s*(```|~~~)\s*([\w+#.-]*)\s*$/);
      if (fence) {
        flush(); closeLists();
        const body = [];
        let j = i + 1;
        while (j < lines.length && !new RegExp("^\\s*" + fence[1] + "\\s*$").test(lines[j])) body.push(lines[j++]);
        i = j;
        html += `<div class="ai-code"><div class="ai-code-bar"><span>${esc(fence[2] || "code")}</span><button type="button" class="ai-copy">העתקה</button></div><pre dir="ltr"><code>${esc(body.join("\n"))}</code></pre></div>`;
        continue;
      }
      if (!line.trim()) { flush(); continue; }
      const hd = line.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/);
      if (hd) { flush(); closeLists(); const lv = Math.min(5, hd[1].length + 2); html += `<h${lv} dir="auto">${inline(hd[2])}</h${lv}>`; continue; }
      if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) { flush(); closeLists(); html += "<hr>"; continue; }
      const li = line.match(/^(\s*)([-*+•]|(\d{1,3})[.)])\s+(.*)$/);
      if (li) {
        flush();
        const indent = li[1].replace(/\t/g, "    ").length, type = li[3] ? "ol" : "ul";
        while (stack.length && indent < stack[stack.length - 1].indent - 1) closeTop();
        let top = stack[stack.length - 1];
        if (top && indent >= top.indent + 2) top = null;              // a nested list inside the open item
        else if (top && top.type !== type) { closeTop(); top = null; }
        if (top) { if (top.li) html += "</li>"; }
        else { html += type === "ol" ? `<ol dir="auto"${li[3] && li[3] !== "1" ? ` start="${+li[3]}"` : ""}>` : `<ul dir="auto">`; stack.push({ type, indent, li: false }); top = stack[stack.length - 1]; }
        html += `<li>${inline(li[4])}`; top.li = true;
        continue;
      }
      const bq = line.match(/^\s*>\s?(.*)$/);
      if (bq) {
        flush(); closeLists();
        const body = [bq[1]];
        while (i + 1 < lines.length && /^\s*>/.test(lines[i + 1])) body.push(lines[++i].replace(/^\s*>\s?/, ""));
        html += `<blockquote dir="auto">${renderMd(body.join("\n"))}</blockquote>`;
        continue;
      }
      if (stack.length && /^\s+\S/.test(line) && !para.length) { html += "<br>" + inline(line.trim()); continue; }   // continuation of a list item
      closeLists();
      para.push(line.trim());
    }
    flush(); closeLists();
    return html;
  }
  // Isolate Latin runs inside Hebrew text (as the engine does for #app), so neutral characters stay in place.
  const RUN = /["']?[A-Za-z][A-Za-z0-9_.\-/:=@*+#'"()[\]&%]*(?: +["']?[A-Za-z0-9/][A-Za-z0-9_.\-/:=@*+#'"()[\]&%]*)*/g;
  function bidi(root) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (n.parentElement && !n.parentElement.closest("code,pre,bdi,a") && HEB.test(n.nodeValue) && /[A-Za-z]/.test(n.nodeValue)) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT,
    });
    const nodes = []; let n; while ((n = walker.nextNode())) nodes.push(n);
    for (const tn of nodes) {
      const text = tn.nodeValue, frag = document.createDocumentFragment();
      let last = 0, m; RUN.lastIndex = 0;
      while ((m = RUN.exec(text))) {
        let run = m[0];
        while (/[.,;:!?]$/.test(run) || (/[)\]"']$/.test(run) && !balanced(run))) run = run.slice(0, -1);
        if (!run) continue;
        frag.append(text.slice(last, m.index));
        const b = document.createElement("bdi"); b.dir = "ltr"; b.textContent = run; frag.append(b);
        last = m.index + run.length; RUN.lastIndex = last;
      }
      if (!last) continue;
      frag.append(text.slice(last)); tn.replaceWith(frag);
    }
  }
  function balanced(t) {
    const c = (re) => (t.match(re) || []).length;
    return c(/"/g) % 2 === 0 && c(/\(/g) === c(/\)/g) && c(/\[/g) === c(/\]/g);
  }

  /* ---------------- history, per unit ---------------- */
  function chatKey(id) { return K.chat + (id || "home"); }
  function loadHistory(id) { try { const v = JSON.parse(store.get(chatKey(id), false) || "[]"); return Array.isArray(v) ? v : []; } catch (e) { return []; } }
  function saveHistory(id, hist) {
    while (hist.length > MAX_HISTORY) { hist.shift(); while (hist.length && hist[0].role !== "user") hist.shift(); }
    store.set(chatKey(id), JSON.stringify(hist), false);
  }
  function apiMessages(hist, upto) {
    const msgs = [];
    for (let k = 0; k < upto; k++) {
      const m = hist[k], nx = hist[k + 1];
      if (m.role === "user" && nx && nx.role === "assistant" && nx.text && nx.text.trim()) {
        msgs.push(userContent(m), { role: "assistant", text: nx.text });
        k++;
      }
    }
    return msgs;
  }
  function userContent(m) { return { role: "user", text: (m.where ? `[מיקום הלומד ב-hub: ${m.where}]\n\n` : "") + m.text }; }

  /* ---------------- UI ---------------- */
  const CSS = `
.ai-hdr-btn { border: 1px solid var(--line); background: var(--surface); color: var(--ink); border-radius: 999px; padding: 4px 10px; font-size: .8rem; display: inline-flex; gap: 5px; align-items: center; white-space: nowrap; flex: 0 0 auto; }
.topbar .sync { min-width: 0; }
#ai-fab { position: fixed; left: max(16px, env(safe-area-inset-left, 0px)); bottom: calc(16px + env(safe-area-inset-bottom, 0px)); z-index: 15; display: inline-flex; align-items: center; gap: 8px; border: 0; border-radius: 999px; padding: 12px 18px; background: var(--accent); color: var(--surface); font-weight: 500; font-size: .95rem; box-shadow: 0 6px 18px rgba(0,0,0,.22); }
#ai-fab svg { width: 20px; height: 20px; flex: 0 0 auto; }
@media (max-width: 600px) { #ai-fab { padding: 12px; } #ai-fab .ai-fab-t { display: none; } }
@media (min-width: 1280px) { #ai-fab { left: 274px; } }
#ai-panel { position: fixed; top: 0; bottom: 0; left: 0; width: min(460px, 100vw); z-index: 30; background: var(--bg); color: var(--ink); border-right: 1px solid var(--line); box-shadow: 4px 0 24px rgba(0,0,0,.18); display: flex; flex-direction: column; transform: translateX(-104%); visibility: hidden; transition: transform .22s ease, visibility 0s linear .22s; padding-top: env(safe-area-inset-top, 0px); padding-bottom: env(safe-area-inset-bottom, 0px); padding-left: env(safe-area-inset-left, 0px); text-align: right; }
#ai-panel.open { transform: none; visibility: visible; transition: transform .22s ease; }
@media (max-width: 600px) { #ai-panel { width: 100vw; border-right: 0; } html.ai-lock, html.ai-lock body { overflow: hidden; } }
@media (prefers-reduced-motion: reduce) { #ai-panel, #ai-panel.open { transition: none; } }
.ai-head { display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-bottom: 1px solid var(--line); background: var(--surface); }
.ai-head h2 { font-size: 1rem; margin: 0; }
.ai-head .ai-unit { font-size: .78rem; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; direction: ltr; text-align: right; unicode-bidi: plaintext; }
.ai-head .ai-ttl { flex: 1; min-width: 0; display: grid; }
.ai-ib { border: 1px solid var(--line); background: var(--surface); color: var(--ink); border-radius: 8px; padding: 4px 9px; font-size: .8rem; white-space: nowrap; }
.ai-ib.warn { border-color: var(--bad); color: var(--bad); }
.ai-sees { margin: 8px 12px 0; border: 1px solid var(--line); border-radius: 10px; background: var(--surface); padding: 6px 10px; font-size: .82rem; }
.ai-sees summary { cursor: pointer; font-weight: 600; }
.ai-sees p { margin: 6px 0 0; color: var(--muted); line-height: 1.6; }
.ai-sees p b { color: var(--ink); }
.ai-msgs { flex: 1; overflow-y: auto; padding: 12px; display: flex; flex-direction: column; gap: 12px; overscroll-behavior: contain; }
.ai-empty { color: var(--muted); font-size: .9rem; line-height: 1.7; display: grid; gap: 8px; }
.ai-empty .card { background: var(--surface); }
.ai-m { max-width: 100%; overflow-wrap: anywhere; line-height: 1.7; font-size: .94rem; }
.ai-m.user { align-self: flex-start; background: var(--accent-soft); border-radius: 14px 14px 4px 14px; padding: 8px 12px; white-space: pre-wrap; max-width: 92%; }
.ai-m.asst { background: var(--surface); border: 1px solid var(--line); border-radius: 12px; padding: 10px 12px; }
.ai-m.asst > :first-child { margin-top: 0; } .ai-m.asst > :last-child { margin-bottom: 0; }
.ai-m p { margin: 0 0 8px; }
.ai-m h3, .ai-m h4, .ai-m h5 { margin: 10px 0 6px; font-size: 1rem; }
.ai-m h3 { font-size: 1.06rem; }
.ai-m ul, .ai-m ol { margin: 0 0 8px; padding-inline-start: 1.3em; display: grid; gap: 4px; }
.ai-m blockquote { margin: 0 0 8px; border-inline-start: 3px solid var(--line); padding-inline-start: 10px; color: var(--muted); }
.ai-m hr { border: 0; border-top: 1px solid var(--line); margin: 10px 0; }
.ai-m code { font-size: .84em; }
.ai-code { margin: 4px 0 10px; border: 1px solid var(--line); border-radius: 8px; overflow: hidden; background: var(--code-bg); }
.ai-code-bar { display: flex; justify-content: space-between; align-items: center; padding: 3px 8px; font-family: var(--mono); font-size: .72rem; color: var(--muted); border-bottom: 1px solid var(--line); direction: ltr; }
.ai-code pre { margin: 0; border-radius: 0; font-size: .78rem; white-space: pre; overflow-x: auto; }
.ai-code pre code { background: none; padding: 0; font-size: inherit; }
.ai-copy { border: 1px solid var(--line); background: var(--surface); color: var(--ink); border-radius: 6px; padding: 1px 8px; font-size: .72rem; }
.ai-meta, .ai-wait { font-size: .72rem; color: var(--muted); margin-top: 6px; direction: rtl; }
.ai-m.err { background: var(--bad-soft); border: 1px solid var(--bad); border-radius: 12px; padding: 8px 12px; font-size: .9rem; }
.ai-m.err small { display: block; color: var(--muted); direction: ltr; text-align: left; margin-top: 4px; overflow-wrap: anywhere; }
.ai-status { font-size: .78rem; color: var(--muted); padding: 0 12px; min-height: 1.2em; }
.ai-form { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px; padding: 8px 12px 12px; border-top: 1px solid var(--line); background: var(--surface); align-items: end; }
.ai-form textarea { font: inherit; font-size: .95rem; color: var(--ink); background: var(--bg); border: 1px solid var(--line); border-radius: 10px; padding: 8px 10px; resize: none; min-height: 44px; max-height: 40vh; width: 100%; line-height: 1.5; }
.ai-form .btn { padding: 10px 16px; }
.ai-form .hint { grid-column: 1 / -1; font-size: .72rem; color: var(--muted); }
dialog.ai-dlg { border: 1px solid var(--line); border-radius: 14px; background: var(--surface); color: var(--ink); padding: 0; width: min(560px, calc(100vw - 24px)); max-height: calc(100vh - 24px); text-align: right; }
dialog.ai-dlg::backdrop { background: rgba(10, 14, 30, .5); }
.ai-dlg-in { padding: 16px; display: grid; gap: 12px; }
.ai-dlg-in h2 { font-size: 1.15rem; margin: 0; }
.ai-dlg-in p { margin: 0; line-height: 1.7; font-size: .9rem; }
.ai-dlg-in label.f { display: grid; gap: 4px; font-size: .88rem; font-weight: 500; }
.ai-dlg-in input[type=password], .ai-dlg-in input[type=text], .ai-dlg-in select { font: inherit; font-size: .9rem; color: var(--ink); background: var(--bg); border: 1px solid var(--line); border-radius: 8px; padding: 7px 9px; width: 100%; }
.ai-keyrow { display: grid; grid-template-columns: minmax(0, 1fr) auto auto auto; gap: 6px; }
.ai-prov { border: 1px solid var(--line); border-radius: 10px; padding: 8px 10px 6px; margin: 0; display: grid; gap: 6px; }
.ai-prov legend { font-weight: 600; font-size: .9rem; padding: 0 4px; }
@media (max-width: 480px) { .ai-keyrow { grid-template-columns: minmax(0, 1fr) auto; } .ai-keyrow .ai-key-in { grid-column: 1 / -1; } }
.ai-dlg-in .chk { display: flex; gap: 8px; align-items: flex-start; font-size: .88rem; line-height: 1.5; }
.ai-dlg-in .chk input { margin-top: 4px; }
.ai-note { color: var(--muted); font-size: .82rem !important; }
.ai-res { font-size: .88rem; min-height: 1.3em; }
.ai-res.ok { color: var(--good); } .ai-res.bad { color: var(--bad); }
.ai-ctx-text { width: 100%; height: min(60vh, 560px); font-family: var(--mono); font-size: .74rem; line-height: 1.5; color: var(--ink); background: var(--bg); border: 1px solid var(--line); border-radius: 8px; padding: 8px; white-space: pre-wrap; unicode-bidi: plaintext; text-align: start; }
`;
  const ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20.5l1.4-5A8 8 0 1 1 21 12z"/><path d="M8.5 10.5h7M8.5 13.8h4.5"/></svg>`;

  let panel, msgsEl, input, sendBtn, statusEl, seesEl, settingsDlg, ctxDlg;
  const state = { open: false, busy: null, lastUsage: {} };

  function mountUI() {
    const st = document.createElement("style"); st.textContent = CSS; document.head.append(st);
    const bar = document.querySelector(".topbar .wrap");
    if (bar) {
      const b = el(`<button type="button" class="ai-hdr-btn" id="ai-settings-btn" aria-label="הגדרות AI: מפתחות API ומודל">⚙ הגדרות AI</button>`);
      b.addEventListener("click", () => openSettings());
      bar.append(b);
    }
    const fab = el(`<button type="button" id="ai-fab" dir="rtl" aria-controls="ai-panel" aria-expanded="false" aria-label="שיחה עם AI על היחידה">${ICON}<span class="ai-fab-t">שאל את ה-AI</span></button>`);
    fab.addEventListener("click", () => (state.open ? closePanel() : openPanel()));
    document.body.append(fab);
    panel = el(`<aside id="ai-panel" role="dialog" aria-modal="false" aria-labelledby="ai-title" dir="rtl">
      <div class="ai-head"><div class="ai-ttl"><h2 id="ai-title">שיחה עם AI</h2><span class="ai-unit" id="ai-unit"></span></div>
        <button type="button" class="ai-ib" id="ai-clear">ניקוי השיחה</button>
        <button type="button" class="ai-ib" id="ai-gear" aria-label="הגדרות AI">⚙</button>
        <button type="button" class="ai-ib" id="ai-close" aria-label="סגירת השיחה">✕</button></div>
      <details class="ai-sees" id="ai-sees"><summary>מה ה-AI רואה</summary><div id="ai-sees-body"><p>…</p></div></details>
      <div class="ai-msgs" id="ai-msgs" aria-live="polite"></div>
      <div class="ai-status" id="ai-status" role="status"></div>
      <form class="ai-form" id="ai-form"><textarea id="ai-input" rows="2" dir="auto" placeholder="שאלה על היחידה, על השקופית הזו או על תרגיל…" aria-label="השאלה שלך"></textarea>
        <button type="submit" class="btn primary" id="ai-send">שליחה</button>
        <span class="hint">Enter שולח, Shift+Enter שורה חדשה. התשובות של מודל יכולות לטעות: בדוק מול השקופיות.</span></form>
    </aside>`);
    document.body.append(panel);
    msgsEl = panel.querySelector("#ai-msgs"); input = panel.querySelector("#ai-input"); sendBtn = panel.querySelector("#ai-send");
    statusEl = panel.querySelector("#ai-status"); seesEl = panel.querySelector("#ai-sees");
    panel.querySelector("#ai-close").addEventListener("click", closePanel);
    panel.querySelector("#ai-gear").addEventListener("click", () => openSettings());
    const clr = panel.querySelector("#ai-clear");
    let armed = null;
    clr.addEventListener("click", () => {
      if (!armed) { clr.textContent = "למחוק? לחיצה נוספת"; clr.classList.add("warn"); armed = setTimeout(() => { armed = null; clr.textContent = "ניקוי השיחה"; clr.classList.remove("warn"); }, 3000); return; }
      clearTimeout(armed); armed = null; clr.textContent = "ניקוי השיחה"; clr.classList.remove("warn");
      if (state.busy && state.busy.unit === (unitId() || "home")) { state.busy.cleared = true; state.busy.ctrl.abort(); }
      store.del(chatKey(unitId())); renderMessages(); input.focus();
    });
    panel.querySelector("#ai-form").addEventListener("submit", (e) => { e.preventDefault(); if (state.busy) state.busy.ctrl.abort(); else send(); });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (!state.busy) send(); }
    });
    input.addEventListener("input", grow);
    panel.addEventListener("keydown", (e) => { if (e.key === "Escape" && !document.querySelector("dialog[open]")) closePanel(); });
    seesEl.addEventListener("toggle", () => { if (seesEl.open) renderSees(); });
    msgsEl.addEventListener("click", (e) => {
      const b = e.target.closest(".ai-copy"); if (b) copyCode(b);
      const o = e.target.closest("[data-open-settings]"); if (o) openSettings();
    });
    window.addEventListener("hashchange", onRoute);
  }
  function grow() { input.style.height = "auto"; input.style.height = Math.min(input.scrollHeight + 2, window.innerHeight * 0.4) + "px"; }
  async function copyCode(b) {
    const pre = b.closest(".ai-code").querySelector("pre");
    try { await navigator.clipboard.writeText(pre.textContent); b.textContent = "הועתק"; }
    catch (e) { const r = document.createRange(); r.selectNodeContents(pre); const s = getSelection(); s.removeAllRanges(); s.addRange(r); b.textContent = "סומן"; }
    setTimeout(() => (b.textContent = "העתקה"), 1500);
  }
  function openPanel() {
    state.open = true; panel.classList.add("open"); document.documentElement.classList.add("ai-lock");
    document.getElementById("ai-fab").setAttribute("aria-expanded", "true");
    onRoute();
    if (getKey(getChoice().p)) setTimeout(() => input.focus(), 50);
  }
  function closePanel() {
    state.open = false; panel.classList.remove("open"); document.documentElement.classList.remove("ai-lock");
    const fab = document.getElementById("ai-fab"); fab.setAttribute("aria-expanded", "false"); fab.focus();
  }
  function onRoute() {
    if (!panel || !state.open) return;
    const id = unitId();
    const L = id ? window.LESSONS[id] : null;
    panel.querySelector("#ai-unit").textContent = L ? `${unitLabel(id)} · ${L.title}` : "דף הבית: כל הקורס";
    renderMessages();
    if (seesEl.open) renderSees();
  }
  async function renderSees() {
    const body = seesEl.querySelector("#ai-sees-body");
    body.innerHTML = "<p>מחשב…</p>";
    let c;
    try { c = await buildContext(); } catch (e) { body.innerHTML = "<p>לא הצלחתי לטעון את תוכן היחידה. בדוק את החיבור ורענן.</p>"; return; }
    const chars = c.b1.length + c.b2.length;
    const L = c.id ? window.LESSONS[c.id] : null;
    const last = state.lastUsage[c.id || "home"];
    const D = c.id ? (window.LABDOCS || {})[c.id] : null;
    body.innerHTML = `<p><b>מה נשלח:</b> ${L ? `כל היחידה <bdi>${esc(unitLabel(c.id))} · ${esc(L.title)}</bdi>: כל שבע התחנות, כולל בלוקי ההרחבה, מדריך המעבדה${D ? ", ה-README וה-HINTS של המעבדה" : ""}, והבוחן עם התשובות (המודל מתבקש לא לחשוף אותן לפני שענית)` : "תיאור הקורס ורשימת כל היחידות עם המטרות שלהן"}. לפני כן תיאור של הקורס וכללי ההדרכה, ובכל שאלה גם הערה קצרה על המקום שלך ב-hub (יחידה, תחנה, שקופית). המפתח והשיחה נשלחים רק ל-<bdi>${esc(PROVIDERS[getChoice().p].host)}</bdi>, לפי המודל שנבחר בהגדרות.</p>
      <p><b>גודל:</b> <bdi>${num(chars)}</bdi> תווים, כ-<bdi>${num(Math.round(chars / CHARS_PER_TOKEN))}</bdi> טוקנים (הערכה גסה: תווים חלקי <bdi>${CHARS_PER_TOKEN}</bdi>; בעברית המספר האמיתי בדרך כלל גבוה יותר).${last ? ` בבקשה האחרונה, לפי הספק: <bdi>${num(last)}</bdi> טוקני קלט.` : ""}</p>
      <p><button type="button" class="ai-ib" id="ai-view-ctx">הצגת הטקסט המלא</button></p>`;
    body.querySelector("#ai-view-ctx").addEventListener("click", () => viewContext(c));
  }
  function viewContext(c) {
    if (!ctxDlg) {
      ctxDlg = el(`<dialog class="ai-dlg" dir="rtl" aria-labelledby="ai-ctx-h"><div class="ai-dlg-in"><h2 id="ai-ctx-h">הטקסט שנשלח כ-system prompt</h2>
        <p class="ai-note">שני בלוקים: תיאור הקורס וכללי ההדרכה, ואחריו תוכן היחידה. לקריאה בלבד.</p>
        <textarea class="ai-ctx-text" readonly dir="auto"></textarea>
        <div class="row"><button type="button" class="btn" value="close">סגירה</button></div></div></dialog>`);
      ctxDlg.querySelector("button").addEventListener("click", () => ctxDlg.close());
      document.body.append(ctxDlg);
    }
    ctxDlg.querySelector("textarea").value = `===== בלוק 1: הקורס =====\n\n${c.b1}\n\n===== בלוק 2: ${c.id ? "היחידה" : "דף הבית"} (נשמר ב-prompt cache) =====\n\n${c.b2}`;
    ctxDlg.showModal();
  }

  function renderMessages() {
    const id = unitId();
    msgsEl.innerHTML = "";
    const ch = getChoice(), P = PROVIDERS[ch.p];
    if (!getKey(ch.p)) {
      msgsEl.append(el(`<div class="ai-empty"><div class="card"><b>${anyKey() ? `המודל שנבחר הוא של ${esc(P.name)}, ואין מפתח של ${esc(P.name)}.` : "כדי לשוחח צריך מפתח API משלך."}</b><p style="margin:0">אפשר להשתמש במפתח של Anthropic, של OpenAI או של Google Gemini. המפתח נשמר רק בדפדפן הזה ונשלח רק לספק שלו. בהגדרות מוסיפים מפתח ובוחרים מודל, ושם גם ההסבר איך משיגים מפתח.</p><div><button type="button" class="btn primary" data-open-settings>פתיחת ההגדרות</button></div></div></div>`));
      input.disabled = true; sendBtn.disabled = true;
      return;
    }
    input.disabled = false; sendBtn.disabled = false;
    const hist = loadHistory(id);
    if (!hist.length && !(state.busy && state.busy.unit === (id || "home"))) {
      msgsEl.append(el(`<div class="ai-empty"><p style="margin:0">${id ? `המודל מקבל את <b>כל היחידה</b> הזו: השקופיות, המעבדה, הרמזים והבוחן. אפשר לשאול על השקופית שפתוחה עכשיו ("מה הכוונה בשקופית הזו?"), לבקש הסבר מזווית אחרת, או להתייעץ על תרגיל. בתרגילים הוא יפנה לרמז הבא ולא ייתן פתרון, אלא אם תבקש במפורש.` : "בדף הבית המודל מכיר את מבנה הקורס ואת המטרות של כל היחידות. אפשר לשאול מאיפה להתחיל או איפה נלמד נושא מסוים."}</p></div>`));
    }
    for (const m of hist) msgsEl.append(messageEl(m));
    if (state.busy && state.busy.unit === (id || "home")) msgsEl.append(state.busy.node);   // the answer being streamed
    msgsEl.scrollTop = msgsEl.scrollHeight;
    setBusyUI();
  }
  function messageEl(m) {
    if (m.role === "user") { const d = el(`<div class="ai-m user" dir="auto"></div>`); d.textContent = m.text; bidi(d); return d; }
    if (m.role === "error") { const d = el(`<div class="ai-m err" dir="rtl" role="alert"></div>`); d.textContent = m.text; if (m.detail) { const s = document.createElement("small"); s.textContent = m.detail; d.append(s); } return d; }
    const d = el(`<div class="ai-m asst"></div>`);
    fillAssistant(d, m);
    return d;
  }
  function fillAssistant(d, m) {
    d.innerHTML = renderMd(m.text) + (m.stopped ? `<p class="ai-wait">(נעצר לפני הסוף)</p>` : "");
    bidi(d);
    if (m.usage && m.done) { const u = el(`<div class="ai-meta"></div>`); u.innerHTML = usageLine(m.provider || "anthropic", m.model, m.provider ? m.usage : normUsage("anthropic", m.usage)); d.append(u); }
  }
  function setBusyUI() {
    const busyHere = state.busy && state.busy.unit === (unitId() || "home");
    sendBtn.textContent = state.busy ? "עצירה" : "שליחה";
    sendBtn.classList.toggle("primary", !state.busy);
    statusEl.textContent = busyHere ? "כותב…" : state.busy ? "תשובה ביחידה אחרת עוד נכתבת…" : "";
  }

  async function send() {
    const text = input.value.trim();
    if (!text || state.busy) return;
    const ch = getChoice(), provider = ch.p, model = ch.id;
    const key = getKey(provider);
    if (!key) { openSettings(); return; }
    const id = unitId(), unit = id || "home";
    const hist = loadHistory(id);
    const user = { role: "user", text, where: whereNote(), t: Date.now() };
    hist.push(user);
    saveHistory(id, hist);
    input.value = ""; grow();
    const msg = { role: "assistant", text: "", provider, model, t: Date.now() };
    const ctrl = new AbortController();
    const node = el(`<div class="ai-m asst"><p class="ai-wait">חושב…</p></div>`);
    const job = state.busy = { unit, ctrl, msg, node };
    renderMessages();
    let raf = 0;
    const paint = () => {
      raf = 0;
      if (!node.isConnected) return;
      const near = msgsEl.scrollHeight - msgsEl.scrollTop - msgsEl.clientHeight < 80;
      fillAssistant(node, msg);
      if (near) msgsEl.scrollTop = msgsEl.scrollHeight;
    };
    const schedule = () => { if (!raf) raf = (window.requestAnimationFrame || setTimeout)(paint); };
    let ctx;
    try {
      ctx = await buildContext();
      const raw = {};
      const msgs = [...apiMessages(hist, hist.length - 1), userContent(user)];
      await streamAnswer(provider, key, model, ctx, msgs, ctrl.signal, (t) => { msg.text += t; schedule(); }, (u) => {
        for (const [k, v] of Object.entries(u)) if (v !== null && v !== undefined) raw[k] = v;
      });
      const usage = normUsage(provider, raw);
      msg.usage = usage; msg.done = true;
      state.lastUsage[unit] = usage ? usage.inp + usage.write + usage.read : 0;
      const h2 = loadHistory(id); h2.push(msg); saveHistory(id, h2);
    } catch (e) {
      const h2 = job.cleared ? [] : loadHistory(id);
      if (job.cleared) { /* the learner cleared the conversation while it streamed: keep nothing */ }
      else if (e && e.name === "AbortError") {
        if (msg.text.trim()) { msg.stopped = true; msg.done = true; h2.push(msg); }
        else h2.push({ role: "error", text: "נעצר לפני שהתקבלה תשובה.", t: Date.now() });
      } else {
        if (msg.text.trim()) { msg.stopped = true; msg.done = true; h2.push(msg); }
        h2.push({ role: "error", text: errorText(provider, e), detail: e && e.message && e.status !== undefined ? `${e.status ? "HTTP " + e.status + " · " : ""}${e.type || ""}${e.type ? ": " : ""}${e.message}` : "", t: Date.now() });
      }
      if (!job.cleared) saveHistory(id, h2);
    } finally {
      state.busy = null;
      if (raf && window.cancelAnimationFrame) window.cancelAnimationFrame(raf);
      if (state.open && (unitId() || "home") === unit) { renderMessages(); if (seesEl.open) renderSees(); }
      else setBusyUI();
    }
  }

  /* ---------------- settings ---------------- */
  function openSettings() {
    if (!settingsDlg) {
      const keyRows = PROVIDER_IDS.map((p) => { const P = PROVIDERS[p]; return `
        <fieldset class="ai-prov" data-p="${p}"><legend dir="ltr">${P.name}</legend>
          <p class="ai-note">משיגים מפתח ב-<a href="${P.keyUrl}" target="_blank" rel="noopener" dir="ltr">${P.keyWhere}</a>. הוא נשלח רק אל <bdi dir="ltr">${P.host}</bdi>.</p>
          <div class="ai-keyrow"><input type="password" class="ai-key-in" id="ai-key-${p}" dir="ltr" autocomplete="off" spellcheck="false" placeholder="${P.keyHint}" aria-label="מפתח API של ${P.name}">
            <button type="button" class="ai-ib ai-key-show" aria-pressed="false">הצגה</button><button type="button" class="ai-ib ai-key-test">בדיקה</button><button type="button" class="ai-ib ai-key-del">מחיקה</button></div>
          <div class="ai-res" role="status"></div></fieldset>`; }).join("");
      const options = PROVIDER_IDS.map((p) => { const P = PROVIDERS[p]; return `<optgroup label="${P.name}">${P.models.map((m) => `<option value="${p}:${m.id}">${m.name} ($${m.inp} / $${m.out})</option>`).join("")}<option value="${p}:*">${P.name}: מזהה מודל אחר…</option></optgroup>`; }).join("");
      const notes = PROVIDER_IDS.map((p) => PROVIDERS[p].models.map((m) => `<bdi dir="ltr">${m.name}</bdi>: ${m.note}.`).join(" ")).join(" ");
      settingsDlg = el(`<dialog class="ai-dlg" id="ai-settings" dir="rtl" aria-labelledby="ai-set-h"><form method="dialog" class="ai-dlg-in" id="ai-set-form">
        <h2 id="ai-set-h">הגדרות AI</h2>
        <p>בכל עמוד של ה-hub אפשר לשוחח עם מודל שפה על היחידה הפתוחה. השיחה עובדת עם <b>מפתח API משלך</b>, של Anthropic, של OpenAI או של Google Gemini, והעלות נגבית מהחשבון שלך אצל הספק. אפשר לשמור מפתח של ספק אחד או של כמה, והמודל שבוחרים למטה קובע איזה מפתח משמש.</p>
        <p class="ai-note"><b>פרטיות:</b> המפתחות נשמרים רק בדפדפן הזה, וכל מפתח נשלח רק לספק שלו, יחד עם השאלות ותוכן היחידה. כל מי שיש לו גישה לדפדפן הזה או לפרופיל שלו יכול לקרוא אותם, לכן כדאי ליצור מפתח נפרד לקורס, עם מגבלת הוצאה (spend limit) נמוכה אצל הספק. ב-OpenAI הבקשות נשלחות עם <bdi dir="ltr">store: false</bdi>, כך שהתשובות לא נשמרות אצלם לשימוש חוזר.</p>
        ${keyRows}
        <label class="chk"><input type="checkbox" id="ai-remember"><span><b>לזכור במכשיר הזה.</b> מסומן: המפתחות נשארים גם אחרי סגירת הדפדפן. לא מסומן: הם נשמרים רק עד שסוגרים את הלשונית.</span></label>
        <label class="f" for="ai-model">מודל</label>
        <select id="ai-model" dir="ltr">${options}</select>
        <div id="ai-custom-row" hidden><label class="f" for="ai-custom">מזהה מודל אחר</label><input type="text" id="ai-custom" dir="ltr" autocomplete="off" spellcheck="false" placeholder="model id">
          <p class="ai-note">לשימוש כשהספק מוציא מודל חדש או משנה שם: מקלידים את המזהה בדיוק כפי שהוא מופיע בתיעוד של הספק. למודל כזה לא מוצגת הערכת עלות.</p></div>
        <p class="ai-note">${notes} המחירים בסוגריים הם בדולרים למיליון טוקנים, קלט / פלט, כפי שנבדקו בדצמבר 2026. מחירים ושמות של מודלים משתנים: החשבון אצל הספק הוא המספר הנכון.</p>
        <p class="ai-note">כל שאלה ראשונה ביחידה שולחת את כל היחידה (עשרות אלפי טוקנים), ולכן היא היקרה. שאלות נוספות באותה יחידה, תוך כמה דקות, נקראות בדרך כלל מה-prompt cache של הספק במחיר נמוך בהרבה. מתחת לכל תשובה מופיעה הערכת העלות שלה, ובה רואים כמה טוקנים הגיעו מה-cache.</p>
        <div class="ai-res" id="ai-res" role="status"></div>
        <div class="row"><button type="button" class="btn primary" id="ai-save">שמירה</button><span class="spacer"></span><button type="button" class="btn" id="ai-set-close">סגירה</button></div>
      </form></dialog>`);
      document.body.append(settingsDlg);
      const $s = (q) => settingsDlg.querySelector(q);
      const sayIn = (res, t, ok) => { res.textContent = t; res.className = "ai-res" + (ok === true ? " ok" : ok === false ? " bad" : ""); };
      const say = (t, ok) => sayIn($s("#ai-res"), t, ok);
      const customRow = () => { const v = $s("#ai-model").value; $s("#ai-custom-row").hidden = !v.endsWith(":*"); if (v.endsWith(":*")) $s("#ai-custom").value = store.get(K.custom + v.split(":")[0], false) || ""; };
      $s("#ai-model").addEventListener("change", customRow);
      for (const fs of settingsDlg.querySelectorAll(".ai-prov")) {
        const p = fs.dataset.p, inp = fs.querySelector(".ai-key-in"), res = fs.querySelector(".ai-res");
        fs.querySelector(".ai-key-show").addEventListener("click", (e) => {
          const show = inp.type === "password";
          inp.type = show ? "text" : "password"; e.currentTarget.textContent = show ? "הסתרה" : "הצגה"; e.currentTarget.setAttribute("aria-pressed", String(show));
        });
        fs.querySelector(".ai-key-test").addEventListener("click", async () => {
          const k = inp.value.trim();
          if (!k) { sayIn(res, "הדבק מפתח קודם.", false); return; }
          sayIn(res, "בודק…");
          try { const name = await testKey(p, k); sayIn(res, `המפתח עובד: ${name} ענה. אל תשכח ללחוץ על שמירה.`, true); }
          catch (e) { sayIn(res, errorText(p, e) + (e && e.message && e.status ? ` (${e.message})` : ""), false); }
        });
        fs.querySelector(".ai-key-del").addEventListener("click", () => {
          store.del(K.key + p); inp.value = ""; sayIn(res, "המפתח נמחק מהדפדפן הזה.", true);
          if (state.open) renderMessages();
        });
      }
      $s("#ai-save").addEventListener("click", () => {
        const remember = $s("#ai-remember").checked;
        store.set(K.remember, remember ? "1" : "0", false);
        const saved = [];
        for (const p of PROVIDER_IDS) { const k = $s("#ai-key-" + p).value.trim(); saveKey(p, k, remember); if (k) saved.push(PROVIDERS[p].name); }
        const v = $s("#ai-model").value, p = v.split(":")[0];
        if (v.endsWith(":*")) {
          const c = $s("#ai-custom").value.trim();
          if (!c) { say("הקלד מזהה מודל, או בחר מודל מהרשימה.", false); return; }
          store.set(K.custom + p, c, false);
        }
        store.set(K.model, v, false);
        const warn = getKey(p) ? "" : ` שים לב: המודל שבחרת הוא של ${PROVIDERS[p].name}, ואין לו מפתח.`;
        say((saved.length ? `נשמר (${saved.join(", ")}), ${remember ? "בדפדפן הזה" : "עד סגירת הלשונית"}.` : "אין מפתחות שמורים.") + warn, saved.length && !warn ? true : warn ? false : null);
        if (state.open) renderMessages();
      });
      $s("#ai-set-close").addEventListener("click", () => settingsDlg.close());
      settingsDlg.addEventListener("close", () => { if (state.open) { renderMessages(); if (getKey(getChoice().p)) input.focus(); } });
    }
    const $s = (q) => settingsDlg.querySelector(q);
    for (const p of PROVIDER_IDS) {
      const i = $s("#ai-key-" + p); i.value = getKey(p); i.type = "password";
      const fs = i.closest(".ai-prov"); fs.querySelector(".ai-key-show").textContent = "הצגה"; fs.querySelector(".ai-res").textContent = "";
    }
    $s("#ai-remember").checked = getRemember();
    const ch = getChoice();
    $s("#ai-model").value = ch.custom ? ch.p + ":*" : ch.p + ":" + ch.id;
    $s("#ai-custom-row").hidden = !ch.custom; if (ch.custom) $s("#ai-custom").value = ch.id;
    $s("#ai-res").textContent = "";
    settingsDlg.showModal();
    $s("#ai-key-" + ch.p).focus();
  }

  // for tests and debugging: the exact text that would be sent, and the Markdown renderer
  window.HUB_TUTOR = { buildContext, renderMd, whereNote, requestBody, normUsage, costOf, PROVIDERS, open: () => openPanel(), settings: () => openSettings() };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mountUI); else mountUI();
})();
