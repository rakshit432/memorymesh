const $ = (id) => document.getElementById(id);
const day = (t) => new Date(Number(t)).toISOString().slice(0, 10);
const pct = (n) => `${Math.round(n * 100)}%`;

/** Build elements with text nodes only, so stored messages can never run as HTML. */
function el(tag, attrs = {}, ...kids) {
  const svg = ["svg", "g", "rect", "text", "path", "line", "title", "defs", "marker"].includes(tag);
  const n = svg ? document.createElementNS("http://www.w3.org/2000/svg", tag) : document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) k.startsWith("on") ? n.addEventListener(k.slice(2), v) : n.setAttribute(k, v);
  n.append(...kids.filter((k) => k !== null));
  return n;
}

let state = { memories: [], edges: [], decisions: [], observations: [], demo: [] };
let selected = null;
let used = new Set();
let demoAt = 0;

async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = res.status === 204 ? null : await res.json();
  if (!res.ok) throw new Error(data?.error ?? "Request failed");
  return data;
}
function notice(text, bad = false) { $("notice").textContent = text; $("notice").className = bad ? "bad" : ""; }

async function refresh() {
  state = await api("/api/state");
  $("extractor").textContent = `Reading messages with: ${state.extractor}`;
  // Resume the demo where the stored messages left off.
  const seen = new Set(state.observations.map((o) => `${day(o.observedAt)}|${o.source}|${o.text}`));
  demoAt = state.demo.findIndex((d) => !seen.has(`${d.date}|${d.source}|${d.text}`));
  if (demoAt < 0) demoAt = state.demo.length;
  const next = state.demo[demoAt];
  $("next").textContent = next ? `Next demo message (${demoAt + 1} of ${state.demo.length}): ${next.shows}` : "Demo finished. Try the questions, or add your own message.";
  $("step").disabled = $("play").disabled = !next;
  drawGraph(); drawLog(); drawDetail();
}

const kind = (m) => {
  if (["rejected", "retracted", "refined"].includes(m.status)) return m.status === "refined" ? "past" : "rejected";
  if (m.status === "disputed") return "disputed";
  return m.validTo !== null && m.validTo <= Date.now() ? "past" : "accepted";
};

// Time runs left to right. Each lane is one subject + attribute, and each bar
// covers the period its fact was true.
function drawGraph() {
  const box = $("graph");
  if (!state.memories.length) return box.replaceChildren(el("p", { class: "empty" }, "No memories yet. Play the demo or tell it something."));
  const W = Math.max(760, box.clientWidth), LEFT = 160, RIGHT = 16, ROW = 34, H = 24;
  const now = Date.now();
  const starts = state.memories.map((m) => m.validFrom);
  const ends = state.memories.map((m) => m.validTo ?? now);
  const min = Math.min(...starts), max = Math.max(now, ...starts.map((s) => s + 86400000), ...ends);
  const x = (t) => LEFT + ((t - min) / (max - min)) * (W - LEFT - RIGHT);

  const lanes = new Map();
  for (const m of state.memories) {
    const key = `${m.subject.toLowerCase()}|${m.attribute}`;
    lanes.set(key, [...(lanes.get(key) ?? []), m]);
  }
  const pos = new Map(), back = el("g"), bars = el("g");
  let y = 30;
  for (const ms of lanes.values()) {
    back.append(el("line", { class: "grid", x1: 0, x2: W, y1: y - 6, y2: y - 6 }),
      el("text", { class: "lane", x: 0, y: y + 12 }, ms[0].subject), el("text", { class: "attr", x: 0, y: y + 29 }, ms[0].attribute));
    const rows = []; // right edge of the last bar in each row
    for (const m of [...ms].sort((a, b) => a.validFrom - b.validFrom || a.id - b.id)) {
      const label = m.context ? `${m.value} (${m.context})` : m.value;
      const x0 = Math.min(x(m.validFrom), W - RIGHT - label.length * 8 - 16);
      const w = Math.max(x(m.validTo ?? max) - x0, label.length * 8 + 16);
      let r = rows.findIndex((end) => end <= x0 + 1);
      if (r < 0) r = rows.length;
      rows[r] = x0 + w;
      const top = y + r * ROW;
      pos.set(m.id, { x: x0, y: top, w });
      const k = kind(m);
      const pick = () => { selected = selected === m.id ? null : m.id; drawGraph(); drawDetail(); };
      bars.append(el("g", {
        class: `node ${k}${m.needsReview ? " review" : ""}${selected === m.id ? " on" : ""}${used.has(m.id) ? " used" : ""}`,
        tabindex: 0, role: "button", "data-id": m.id, "aria-label": `${m.subject} ${m.attribute} ${label}, ${m.status}`,
        onclick: pick, onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(); $("graph").querySelector(`[data-id="${m.id}"]`)?.focus(); } },
      }, el("rect", { x: x0, y: top, width: w, height: H, rx: 4 }), el("text", { x: x0 + 8, y: top + 17 }, label)));
    }
    y += Math.max(rows.length * ROW, 40) + 10;
  }

  const ticks = el("g");
  const d = new Date(min); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + 1);
  const months = (max - min) / 2.63e9, every = Math.max(1, Math.ceil(months / 10));
  for (let i = 0; d.getTime() < max && i < 400; d.setUTCMonth(d.getUTCMonth() + 1), i++) {
    if (i % every || x(d.getTime()) > W - 50) continue;
    ticks.append(el("line", { class: "grid", x1: x(d.getTime()), x2: x(d.getTime()), y1: 18, y2: y }),
      el("text", { class: "tick", x: x(d.getTime()) + 3, y: 14 }, d.toLocaleDateString("en", { month: "short", year: "2-digit", timeZone: "UTC" })));
  }

  const lines = el("g");
  for (const e of state.edges) {
    const a = pos.get(e.from), b = pos.get(e.to);
    if (!a || !b) continue;
    const up = a.y > b.y, x1 = a.x + 5, y1 = a.y + (up ? 0 : H), x2 = Math.min(b.x + b.w - 5, Math.max(b.x + 5, x1 - 14)), y2 = b.y + (up ? H : 0);
    if (a.y === b.y) continue; // neighbours in one row already read as "then"
    lines.append(el("path", { class: `edge ${e.type}`, "marker-end": "url(#tip)", d: `M${x1},${y1} C${x1},${(y1 + y2) / 2} ${x2},${(y1 + y2) / 2} ${x2},${y2}` }, el("title", {}, e.type.replace("_", " "))));
  }
  const tip = el("defs", {}, el("marker", { id: "tip", viewBox: "0 0 8 8", refX: 7, refY: 4, markerWidth: 6, markerHeight: 6, orient: "auto" }, el("path", { d: "M0,0 L8,4 L0,8 z", fill: "#66717f" })));
  box.replaceChildren(el("svg", { viewBox: `0 0 ${W} ${y}`, role: "group", "aria-label": "Facts over time" }, tip, ticks, back, lines, bars));
}

function drawDetail() {
  const m = state.memories.find((m) => m.id === selected);
  if (!m) return $("detail").replaceChildren();
  const obs = new Map(state.observations.map((o) => [o.id, o]));
  const name = (id) => { const o = state.memories.find((x) => x.id === id); return `${o.subject} ${o.attribute}: ${o.value}`; };
  const links = state.edges.filter((e) => e.from === m.id || e.to === m.id).map((e) => {
    const verb = e.type.replace("_", " ");
    return e.from === m.id ? `This ${verb === "coexists" ? "coexists with" : verb} ${name(e.to)}` : `${name(e.from)} ${verb === "coexists" ? "coexists with" : verb} this`;
  });
  $("detail").replaceChildren(
    el("h3", {}, `${m.subject} ${m.attribute}: ${m.value}`),
    el("p", {}, `${m.status[0].toUpperCase()}${m.status.slice(1)}. Valid from ${day(m.validFrom)} ${m.validTo === null ? "onwards" : `until ${day(m.validTo)}`}${m.context ? ` in ${m.context}` : ""}. Evidence confidence ${pct(m.confidence)}.`),
    ...(m.needsReview ? [el("p", { class: "warn" }, "Needs review: a fact it depends on has changed.")] : []),
    el("ul", {}, ...m.evidence.map((e) => el("li", {}, `${e.source} (${day(e.observedAt)}): “${obs.get(e.observationId)?.text}”`)), ...links.map((l) => el("li", {}, l))),
  );
}

function drawLog() {
  const obs = new Map(state.observations.map((o) => [o.id, o]));
  $("log").replaceChildren(...(state.decisions.length ? state.decisions.map((d) => {
    const o = obs.get(d.observationId);
    return el("li", {}, el("span", { class: `act ${d.action}` }, d.action), el("span", { class: "who" }, `${o.source}, ${day(o.observedAt)}, trust ${pct(o.trust)}`),
      el("p", { class: "msg" }, o.text), el("p", { class: "who" }, d.reason));
  }) : [el("li", { class: "empty" }, "Each decision and its reason will appear here.")]));
}

async function tell(msg) {
  const { outcomes, extractor } = await api("/api/messages", msg);
  used = new Set();
  $("answer").replaceChildren();
  selected = outcomes[0]?.memoryId ?? null;
  await refresh();
  if (!outcomes.length) return notice('No fact found in that message. Try a form like "Server A uses Python 3.12" or "The owner of Atlas is Sara".', true);
  notice(`${outcomes.map((o) => `${o.action}: ${o.claim.subject} ${o.claim.attribute} = ${o.claim.value}`).join("; ")}${extractor.includes("failed") ? " (Gemini failed, used built-in rules)" : ""}`);
}

/** Run one task at a time and show any failure. */
let busy = false;
const guard = (fn) => async (e) => {
  e?.preventDefault?.();
  if (busy) return;
  busy = true;
  try { await fn(e); } catch (err) { notice(err.message, true); } finally { busy = false; }
};
const playNext = () => { const { date, source, trust, text } = state.demo[demoAt]; return tell({ date, source, trust, text }); };

$("tell-form").addEventListener("submit", guard(async () => {
  await tell({ text: $("text").value, source: $("source").value, date: $("date").value, trust: Number($("trust").value) / 100 });
  $("text").value = "";
}));
$("step").addEventListener("click", guard(playNext));
$("play").addEventListener("click", guard(async () => {
  while (demoAt < state.demo.length) { await playNext(); await new Promise((r) => setTimeout(r, 350)); }
}));
$("reset").addEventListener("click", guard(async () => {
  await api("/api/reset", {});
  selected = null; used = new Set(); $("answer").replaceChildren(); notice("Memory cleared.");
  await refresh();
}));
$("trust").addEventListener("input", () => { $("trust-out").textContent = `${$("trust").value}%`; });

async function ask(question) {
  const a = await api("/api/ask", { question });
  used = new Set(a.memories.map((m) => m.id));
  $("answer").replaceChildren(
    el("p", { class: "said" }, a.text), ...a.warnings.map((w) => el("p", { class: "warn" }, w)),
    ...a.memories.map((m) => el("p", { class: "cite" }, `${m.value}: ${pct(m.belief)} belief on that date, from ${[...new Set(m.evidence.map((e) => e.source))].join(", ")}`)));
  drawGraph();
}
$("ask-form").addEventListener("submit", guard(() => ask($("question").value)));
for (const q of ["What Python version does Server A use?", "What Python version did Server A use in March 2026?", "Python version of Server A in staging?", "Where was Priya on 2026-08-05?", "What base image does Billing API use?"])
  $("samples").append(el("button", { type: "button", onclick: guard(() => { $("question").value = q; return ask(q); }) }, q));

$("date").value = day(Date.now());
let timer; addEventListener("resize", () => { clearTimeout(timer); timer = setTimeout(drawGraph, 120); });
refresh().catch((e) => notice(e.message, true));
