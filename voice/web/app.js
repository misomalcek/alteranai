/* Alteran Voice — browser client. Mic -> /api/turn -> audio out. No frameworks. */
const $ = (id) => document.getElementById(id);
const log = $("log"), mic = $("mic"), viz = $("viz");
let sessionId = null, recorder = null, chunks = [], stream = null;
let state = "idle"; // idle | rec | busy | speaking
let currentAudio = null, analyser = null, vizTimer = null, audioCtx = null;

/* ---------- ambient mycelial field ---------- */
(() => {
  const cv = $("field"), ctx = cv.getContext("2d");
  let nodes = [], W, H;
  const resize = () => {
    W = cv.width = innerWidth; H = cv.height = innerHeight;
    const n = Math.min(70, Math.floor(W * H / 26000));
    nodes = Array.from({ length: n }, () => ({
      x: Math.random() * W, y: Math.random() * H,
      vx: (Math.random() - .5) * .22, vy: (Math.random() - .5) * .22,
    }));
  };
  resize(); addEventListener("resize", resize);
  (function draw() {
    ctx.clearRect(0, 0, W, H);
    for (const p of nodes) {
      p.x += p.vx; p.y += p.vy;
      if (p.x < 0 || p.x > W) p.vx *= -1;
      if (p.y < 0 || p.y > H) p.vy *= -1;
    }
    for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) {
      const a = nodes[i], b = nodes[j], d = Math.hypot(a.x - b.x, a.y - b.y);
      if (d < 150) {
        ctx.strokeStyle = `rgba(0,239,252,${(1 - d / 150) * .07})`;
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
      }
    }
    for (const p of nodes) {
      ctx.fillStyle = "rgba(0,255,157,.25)";
      ctx.fillRect(p.x, p.y, 1.6, 1.6);
    }
    requestAnimationFrame(draw);
  })();
})();

/* ---------- health + voices ---------- */
async function health() {
  try {
    const r = await fetch("/api/health"); const d = await r.json();
    $("dot").className = "dot on";
    $("status").textContent = `${d.corpus.articles} articles · ${d.corpus.chunks} chunks indexed`;
    const sel = $("voice");
    for (const v of d.models.tts_voices) {
      const o = document.createElement("option");
      o.value = v; o.textContent = `voice: ${v}`;
      if (v === d.models.tts_default_voice) o.selected = true;
      sel.appendChild(o);
    }
  } catch {
    $("dot").className = "dot err"; $("status").textContent = "server unreachable";
  }
}
health();

/* ---------- UI helpers ---------- */
function setState(s) {
  state = s;
  mic.className = "mic" + (s === "rec" ? " rec" : s === "busy" ? " busy" : s === "speaking" ? " speaking" : "");
  mic.disabled = s === "busy";
}
function addMsg(who, text, extra) {
  const div = document.createElement("div");
  div.className = `msg ${who}` + (extra?.pending ? " pending" : "");
  div.innerHTML = `<div class="who">${who === "user" ? "YOU" : "ALTERAN"}</div><div class="bubble"></div>`;
  div.querySelector(".bubble").textContent = text;
  log.appendChild(div); log.scrollTop = log.scrollHeight;
  return div;
}
function decorate(div, d) {
  if (d.sources?.length) {
    const s = document.createElement("div"); s.className = "sources";
    for (const src of d.sources.slice(0, 4)) {
      const a = document.createElement("a");
      a.href = src.url; a.target = "_blank"; a.rel = "noopener";
      a.textContent = src.title; s.appendChild(a);
    }
    div.appendChild(s);
  }
  const t = d.timings_ms || {};
  const meta = document.createElement("div");
  meta.className = "turnmeta mono";
  meta.textContent = [
    t.stt != null ? `stt ${t.stt}ms` : null,
    `retrieve ${t.retrieval}ms`, `think ${t.llm}ms`, `speak ${t.tts}ms`,
    d.tts_provider, d.llm_provider?.split("/")[0],
  ].filter(Boolean).join(" · ");
  div.appendChild(meta);
  $("timings").textContent = `last turn: ${t.total}ms`;
}

/* ---------- playback ---------- */
function stopSpeech() {
  if (currentAudio) { currentAudio.pause(); currentAudio = null; }
  speechSynthesis?.cancel();
}
function playReply(d) {
  return new Promise((resolve) => {
    if (d.audio) {
      const a = new Audio(`data:${d.audio_mime};base64,${d.audio}`);
      currentAudio = a;
      a.onended = () => { currentAudio = null; resolve(); };
      a.onerror = () => { currentAudio = null; resolve(); };
      a.play().catch(resolve);
    } else if (window.speechSynthesis) {
      const u = new SpeechSynthesisUtterance(d.reply);
      u.lang = /[ľščťžýáíéúäňô]/.test(d.reply.toLowerCase()) ? "sk-SK" : "en-US";
      u.onend = resolve; u.onerror = resolve;
      speechSynthesis.speak(u);
    } else resolve();
  });
}

/* ---------- recording ---------- */
function buildViz() {
  viz.innerHTML = ""; viz.hidden = false;
  const bars = Array.from({ length: 32 }, () => { const i = document.createElement("i"); viz.appendChild(i); return i; });
  const data = new Uint8Array(analyser.frequencyBinCount);
  vizTimer = setInterval(() => {
    analyser.getByteFrequencyData(data);
    bars.forEach((b, i) => {
      const v = data[Math.floor(i * data.length / bars.length / 2)] || 0;
      b.style.height = `${Math.max(3, v / 7)}px`;
    });
  }, 60);
}
function teardownViz() { clearInterval(vizTimer); viz.hidden = true; }

async function startRec() {
  stopSpeech();
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  } catch {
    addMsg("alteran", "I cannot reach your microphone. Check permissions — or type below.");
    return;
  }
  audioCtx = audioCtx || new AudioContext();
  const src = audioCtx.createMediaStreamSource(stream);
  analyser = audioCtx.createAnalyser(); analyser.fftSize = 256;
  src.connect(analyser);
  const mime = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].find((m) => MediaRecorder.isTypeSupported(m)) || "";
  recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
  chunks = [];
  recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  recorder.onstop = sendRecording;
  recorder.start(250);
  setState("rec"); buildViz();
  $("hint").textContent = "listening… click again (or Space) to send";
}
function stopRec() {
  if (recorder?.state === "recording") recorder.stop();
  stream?.getTracks().forEach((t) => t.stop());
  teardownViz();
}
async function sendRecording() {
  const blob = new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
  if (blob.size < 4000) { setState("idle"); $("hint").textContent = "too short — try again"; return; }
  const ext = (recorder.mimeType || "").includes("mp4") ? "m4a" : "webm";
  const fd = new FormData();
  fd.append("audio", blob, `turn.${ext}`);
  if (sessionId) fd.append("session_id", sessionId);
  fd.append("voice", $("voice").value || "tara");
  await runTurn(fd, null);
}

/* ---------- turn ---------- */
async function runTurn(body, typedText) {
  setState("busy");
  const pending = addMsg("alteran", "…", { pending: true });
  $("hint").textContent = "thinking…";
  try {
    const r = await fetch("/api/turn", { method: "POST", body });
    const d = await r.json();
    pending.remove();
    if (!r.ok || d.error) {
      addMsg("alteran", `Something broke in the pipeline: ${d.error || r.statusText}`);
      setState("idle"); $("hint").textContent = "free tier · groq whisper + gpt-oss + orpheus · local bm25";
      return;
    }
    sessionId = d.session_id;
    addMsg("user", d.transcript);
    const div = addMsg("alteran", d.reply);
    decorate(div, d);
    setState("speaking");
    $("hint").textContent = "speaking… (click mic to interrupt)";
    await playReply(d);
    setState("idle");
    $("hint").textContent = "free tier · groq whisper + gpt-oss + orpheus · local bm25";
  } catch (e) {
    pending.remove();
    addMsg("alteran", `Network error: ${e.message}`);
    setState("idle");
  }
}

/* ---------- events ---------- */
mic.addEventListener("click", () => {
  if (state === "rec") { stopRec(); }
  else if (state === "speaking") { stopSpeech(); setState("idle"); }
  else if (state === "idle") startRec();
});
document.addEventListener("keydown", (e) => {
  if (e.code === "Space" && document.activeElement !== $("text") && !e.repeat) {
    e.preventDefault(); mic.click();
  }
});
$("textform").addEventListener("submit", (e) => {
  e.preventDefault();
  const text = $("text").value.trim();
  if (!text || state === "busy") return;
  stopSpeech(); $("text").value = "";
  const fd = new FormData();
  fd.append("text", text);
  if (sessionId) fd.append("session_id", sessionId);
  fd.append("voice", $("voice").value || "tara");
  runTurn(fd, text);
});
$("reset").addEventListener("click", async () => {
  stopSpeech();
  if (sessionId) await fetch("/api/reset", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ session_id: sessionId }) });
  sessionId = null;
  log.innerHTML = "";
  addMsg("alteran", "Fresh session. The corpus remembers everything; I remember nothing. Ask.");
});