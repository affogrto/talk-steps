(() => {
  "use strict";

  const $app = document.getElementById("app");
  const $back = document.getElementById("back");
  const LEVELS = window.LEVELS;
  const STORE = "talksteps.v1";

  // ---------- 保存 ----------
  const store = load();
  function load() {
    try { return JSON.parse(localStorage.getItem(STORE)) || { stars: {}, settings: {} }; }
    catch { return { stars: {}, settings: {} }; }
  }
  function save() { localStorage.setItem(STORE, JSON.stringify(store)); }
  const settings = Object.assign({ rate: "auto", voice: "", autoplay: true }, store.settings);

  // ---------- 読み上げ ----------
  const synth = window.speechSynthesis;
  let voices = [];
  function loadVoices() {
    if (!synth) return;
    voices = synth.getVoices().filter((v) => v.lang && v.lang.toLowerCase().startsWith("en"));
    const sel = document.getElementById("voiceSel");
    sel.innerHTML = '<option value="">おまかせ</option>' +
      voices.map((v) => `<option value="${esc(v.name)}">${esc(v.name)} (${v.lang})</option>`).join("");
    sel.value = settings.voice;
  }
  if (synth) { loadVoices(); synth.onvoiceschanged = loadVoices; }

  function pickVoice() {
    if (settings.voice) {
      const v = voices.find((x) => x.name === settings.voice);
      if (v) return v;
    }
    const prefs = ["Samantha", "Google US English", "Microsoft Aria", "Microsoft Jenny", "Karen", "Daniel"];
    for (const p of prefs) {
      const v = voices.find((x) => x.name.includes(p));
      if (v) return v;
    }
    return voices.find((v) => v.lang === "en-US") || voices[0];
  }

  // iOS は「ボタンを押した瞬間」に一度読み上げないと音が出ないため、最初のタップで無音の読み上げをしておく
  let unlocked = false;
  function unlockSpeech() {
    if (unlocked || !synth) return;
    unlocked = true;
    const u = new SpeechSynthesisUtterance(" ");
    u.volume = 0;
    synth.speak(u);
  }
  document.addEventListener("touchend", unlockSpeech, { once: true, capture: true });
  document.addEventListener("click", unlockSpeech, { once: true, capture: true });

  function speak(text, opts = {}) {
    if (!synth) return Promise.resolve();
    unlocked = true;
    const busy = synth.speaking || synth.pending;
    if (busy) synth.cancel();
    if (synth.paused) synth.resume(); // iOS で一時停止状態のまま固まることがあるため
    return new Promise((resolve) => {
      const u = new SpeechSynthesisUtterance(text.replace(/\.\.\./g, ","));
      u.lang = "en-US";
      const v = pickVoice();
      if (v) u.voice = v;
      const base = settings.rate === "auto" ? (cur.level ? cur.level.rate : 0.85) : Number(settings.rate);
      u.rate = opts.slow ? Math.min(base, 0.6) : base;
      u.volume = 1;
      u.onend = u.onerror = () => resolve();
      // 何も再生していない時はタップと同じタイミングで即再生（iOS で音が出る条件）。
      // 再生中に止めた直後だけ、iOS が新しい読み上げを無視しないよう少し待つ。
      if (busy) setTimeout(() => synth.speak(u), 120);
      else synth.speak(u);
    });
  }

  // ---------- 音声認識 ----------
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  let rec = null;          // 聞き取り中のインスタンス（聞き取り中でなければ null）
  let shared = null;       // 前回うまく終わったインスタンス。iOS では使い回した方が安定することがある
  let userStopped = false;
  let preferFresh = false; // 使い回しで固まり、新しいインスタンスで成功したら次から最初に新しいものを使う

  // 1回分の聞き取り。onStatus(段階, テキスト) で進み具合を画面に出す。
  // trace に起きたイベントを記録し、うまくいかなかった時の原因調べに使う。
  // iOS Safari は 2回目以降の start で何のイベントも返さず固まることがあるため、
  // 一定時間 start しなければ「stuck」として打ち切り、新しいインスタンスでやり直す。
  function listenOnce(onStatus, simple, trace, fresh) {
    return new Promise((resolve, reject) => {
      if (fresh || !shared) {
        if (shared) { try { shared.abort(); } catch {} }
        shared = new SR();
      }
      const r = shared;
      rec = r;
      r.lang = "en-US";
      r.continuous = false;
      r.interimResults = !simple;
      r.maxAlternatives = simple || IOS ? 1 : 3;
      let finals = [];
      let interim = "";
      let failed = null;
      let started = false;
      let done = false;
      const mark = (name) => trace.push(name);
      const finish = (fn) => {
        if (done) return;
        done = true;
        clearTimeout(watchdog);
        clearTimeout(maxTime);
        if (rec === r) rec = null;
        fn();
      };
      r.onstart = () => { started = true; mark("start"); onStatus("start"); };
      r.onaudiostart = () => { started = true; mark("audio"); onStatus("audio"); };
      r.onsoundstart = () => { mark("sound"); };
      r.onspeechstart = () => { mark("speech"); onStatus("speech"); };
      r.onresult = (e) => {
        started = true;
        mark("result");
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const res = e.results[i];
          if (res.isFinal) finals = Array.from(res).map((a) => a.transcript).filter(Boolean);
          else interim = res[0].transcript;
        }
        onStatus("text", finals[0] || interim);
      };
      r.onerror = (e) => { failed = e.error || "error"; mark("error:" + failed); };
      r.onend = () => finish(() => {
        mark("end");
        // 途中でタップして止めた時など、確定結果がなければ途中経過を使う
        if (!finals.length && interim) finals = [interim];
        if (failed && !(failed === "aborted" && finals.length)) {
          shared = null; // 失敗したインスタンスは使い回さない
          reject(new Error(failed));
        } else resolve(finals);
      });
      // 固まり対策：3秒たっても始まらなければ打ち切る
      const watchdog = setTimeout(() => {
        if (started) return;
        finish(() => {
          mark("stuck");
          try { r.abort(); } catch {}
          shared = null;
          reject(new Error("stuck"));
        });
      }, 3000);
      // 終わらないまま聞き続けるのを防ぐ（20秒で区切る）
      const maxTime = setTimeout(() => { try { r.stop(); } catch {} }, 20000);
      r._forceEnd = () => r.onend && r.onend();
      try { r.start(); }
      catch (err) {
        finish(() => { mark("throw:" + err.name); shared = null; reject(new Error(err.name === "InvalidStateError" ? "stuck" : err.name || "start-failed")); });
      }
    });
  }

  async function listen(onStatus, trace) {
    if (!SR) throw new Error("unsupported");
    userStopped = false;
    // 読み上げ中なら止める。iOS はタップと同じタイミングで start しないと失敗しやすいので待たずに開始する。
    if (synth && (synth.speaking || synth.pending)) synth.cancel();
    for (let attempt = 0; ; attempt++) {
      try {
        const fresh = attempt > 0 || preferFresh;
        const result = await listenOnce(onStatus, attempt > 0, trace, fresh);
        if (attempt > 0 && trace.includes("stuck")) preferFresh = true;
        return result;
      } catch (e) {
        const retryable = e.message === "aborted" || e.message === "stuck";
        if (!retryable || userStopped || attempt >= 2) throw e;
        trace.push("retry");
        onStatus("retry");
        await new Promise((r) => setTimeout(r, 400));
      }
    }
  }
  // 止める。iOS で stop しても終了の合図が来ない時は 1.5 秒後に強制的に終わらせる
  function stopListening() {
    if (!rec) return;
    userStopped = true;
    const r = rec;
    try { r.stop(); } catch {}
    setTimeout(() => {
      if (rec === r) { try { r.abort(); } catch {} r._forceEnd && r._forceEnd(); }
    }, 1500);
  }

  // ---------- 判定 ----------
  const CONTRACTIONS = [
    [/\bi'm\b/g, "i am"], [/\b(it|that|what|he|she|there|here|where|who|how|let)'s\b/g, (m, a) => a === "let" ? "let us" : a + " is"],
    [/\b(\w+)n't\b/g, (m, a) => (a === "can" ? "can not" : a === "won" ? "will not" : a + " not")],
    [/\b(\w+)'re\b/g, "$1 are"], [/\b(\w+)'ll\b/g, "$1 will"], [/\b(\w+)'d\b/g, "$1 would"],
    [/\b(\w+)'ve\b/g, "$1 have"],
  ];
  function normalize(s) {
    let t = s.toLowerCase().replace(/[’‘`]/g, "'");
    for (const [re, rep] of CONTRACTIONS) t = t.replace(re, rep);
    t = t.replace(/cannot/g, "can not").replace(/\bwell-done\b/g, "well done").replace(/\bp\.m\./g, "pm").replace(/\ba\.m\./g, "am");
    return t.replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
  }
  function words(s) { return normalize(s).split(" ").filter(Boolean); }
  function similarity(a, b) {
    const A = words(a), B = new Set(words(b));
    if (!B.size) return 0;
    let hit = 0;
    for (const w of new Set(A)) if (B.has(w)) hit++;
    return hit / B.size;
  }
  function isAcceptable(turn, text) {
    const n = normalize(text);
    if (!n) return false;
    if (turn.ok.some((re) => re.test(n))) return true;
    return [turn.u.en, ...(turn.alt || [])].some((m) => similarity(text, m) >= 0.6);
  }

  // ---------- 状態 ----------
  const cur = { level: null, scenario: null, i: 0, tries: 0, help: false, points: 0, log: [] };

  function go(view, ...args) {
    stopListening();
    if (synth) synth.cancel();
    window.scrollTo(0, 0);
    view(...args);
  }

  // ---------- 画面: ホーム ----------
  function home() {
    cur.level = null;
    $back.hidden = true;
    $back.onclick = null;
    const total = LEVELS.reduce((n, l) => n + l.scenarios.length, 0);
    const done = Object.keys(store.stars).length;
    $app.innerHTML = `
      <section class="hero">
        <h1>話して覚える、<br>やさしい英会話。</h1>
        <p>相手のセリフを聞いて、声に出して答える練習です。うまく言えなくても大丈夫。ヒントや選択肢を使いながら少しずつ慣れていきましょう。</p>
        <div class="progress"><div style="width:${(done / total) * 100}%"></div></div>
        <p class="muted small">${done} / ${total} 場面 クリア</p>
      </section>
      <h2 class="section-title">レベルを選ぶ</h2>
      <div class="levels">
        ${LEVELS.map((l) => {
          const cleared = l.scenarios.filter((s) => store.stars[s.id]).length;
          return `<button class="level-card" data-level="${l.id}" style="--c:${l.color}">
            <span class="lv">${l.name}</span>
            <strong>${l.title}</strong>
            <span class="desc">${l.desc}</span>
            <span class="meta">${cleared} / ${l.scenarios.length} クリア</span>
          </button>`;
        }).join("")}
      </div>
      ${micNotice()}
      <section class="how">
        <h2 class="section-title">使い方</h2>
        <ol>
          <li><b>レベル</b>と<b>場面</b>を選ぶ</li>
          <li>まず<b>キーフレーズ</b>を聞いてまねする</li>
          <li>会話スタート。相手のセリフを聞いて <b>🎤 話して答える</b></li>
          <li>わからない時は <b>💡ヒント</b>・<b>選択肢</b>・<b>お手本</b> を使ってOK</li>
        </ol>
      </section>`;
    $app.querySelectorAll(".level-card").forEach((b) =>
      b.addEventListener("click", () => go(levelView, LEVELS.find((l) => l.id == b.dataset.level))));
  }

  function micNotice() {
    const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
    if (!window.isSecureContext && location.protocol !== "file:")
      return `<p class="notice">この接続（http）ではマイクが使えません。https のアドレスで開くと声で練習できます。今は「書いて答える」「選択肢」で練習できます。</p>`;
    if (!SR)
      return `<p class="notice">このブラウザは音声認識に対応していないため、答えは「書いて答える」「選択肢」で入力します。声で練習するには、${ios ? "iPhone では <b>Safari</b>" : "<b>Chrome</b>（Android・PC）または <b>Safari</b>"} で開いてください。</p>`;
    if (IOS) return `<p class="notice small-notice">🔈 読み上げの音が出ない時は、iPhone の<b>消音モード（マナーモード）をオフ</b>にして、音量を上げてください。右上の ⚙︎ から音声テストができます。</p>`;
    return "";
  }

  // ---------- 画面: レベル ----------
  function levelView(level) {
    cur.level = level;
    $back.hidden = false;
    $back.onclick = () => go(home);
    $app.innerHTML = `
      <div class="level-head" style="--c:${level.color}">
        <span class="lv">${level.name}</span>
        <h1>${level.title}</h1>
        <p>${level.desc}</p>
      </div>
      <div class="scenes">
        ${level.scenarios.map((s, idx) => `
          <button class="scene" data-id="${s.id}">
            <span class="emoji">${s.emoji}</span>
            <span class="txt"><strong>${idx + 1}. ${s.title}</strong><span>${s.situation}</span></span>
            <span class="stars">${starStr(store.stars[s.id] || 0)}</span>
          </button>`).join("")}
      </div>`;
    $app.querySelectorAll(".scene").forEach((b) =>
      b.addEventListener("click", () => go(introView, level.scenarios.find((s) => s.id === b.dataset.id))));
  }
  function starStr(n) { return "★".repeat(n) + "☆".repeat(3 - n); }

  // ---------- 画面: 場面の導入 ----------
  function introView(sc) {
    cur.scenario = sc;
    $back.onclick = () => go(levelView, cur.level);
    $app.innerHTML = `
      <div class="intro">
        <div class="big-emoji">${sc.emoji}</div>
        <h1>${sc.title}</h1>
        <p class="situation">${sc.situation}</p>
        <h2 class="section-title">キーフレーズ <span class="muted small">タップで発音を聞いて、声に出してまねしましょう</span></h2>
        <ul class="phrases">
          ${sc.phrases.map((p, i) => `<li><button class="play" data-i="${i}" aria-label="再生">▶</button><div><div class="en">${esc(p.en)}</div><div class="ja">${esc(p.ja)}</div></div></li>`).join("")}
        </ul>
        <button class="primary wide" id="start">会話をはじめる</button>
      </div>`;
    $app.querySelectorAll(".play").forEach((b) => b.addEventListener("click", () => speak(sc.phrases[b.dataset.i].en.replace(/_+/g, "something"))));
    document.getElementById("start").onclick = () => go(chatView);
  }

  // ---------- 画面: 会話 ----------
  function chatView() {
    const sc = cur.scenario;
    Object.assign(cur, { i: 0, points: 0, log: [] });
    $back.onclick = () => { if (confirm("会話を途中でやめますか？")) go(levelView, cur.level); };
    $app.innerHTML = `
      <div class="chat-head">
        <span>${sc.emoji} ${sc.title}</span>
        <span class="step" id="step"></span>
      </div>
      <div class="chat" id="chat"></div>
      <div class="dock" id="dock"></div>`;
    nextTurn();
  }

  function addBubble(who, en, ja, extra = "") {
    const chat = document.getElementById("chat");
    const el = document.createElement("div");
    el.className = `bubble ${who} ${extra}`;
    const showJa = who === "partner" && cur.level.showJa;
    el.innerHTML = `
      <div class="en">${esc(en)}</div>
      ${ja ? `<div class="ja ${showJa || who !== "partner" ? "" : "hidden"}">${esc(ja)}</div>` : ""}
      ${who === "partner" ? `<div class="tools"><button data-a="play">🔊 もう一度</button><button data-a="slow">🐢 ゆっくり</button>${ja ? `<button data-a="ja">${showJa ? "訳をかくす" : "日本語訳"}</button>` : ""}</div>` : ""}`;
    if (who === "partner") {
      el.querySelector('[data-a="play"]').onclick = () => speak(en);
      el.querySelector('[data-a="slow"]').onclick = () => speak(en, { slow: true });
      const jb = el.querySelector('[data-a="ja"]');
      if (jb) jb.onclick = () => {
        const j = el.querySelector(".ja");
        j.classList.toggle("hidden");
        jb.textContent = j.classList.contains("hidden") ? "日本語訳" : "訳をかくす";
      };
    }
    chat.appendChild(el);
    el.scrollIntoView({ behavior: "smooth", block: "end" });
    return el;
  }

  function nextTurn() {
    const sc = cur.scenario;
    const turn = sc.turns[cur.i];
    cur.tries = 0;
    cur.help = false;
    document.getElementById("step").textContent = `${cur.i + 1} / ${sc.turns.length}`;
    addBubble("partner", turn.p.en, turn.p.ja);
    if (settings.autoplay) speak(turn.p.en);
    renderDock(turn);
  }

  function renderDock(turn, state = {}) {
    const dock = document.getElementById("dock");
    dock.innerHTML = `
      <div class="tip"><b>💡 ヒント</b> ${esc(turn.tip)}</div>
      ${state.msg ? `<div class="msg ${state.kind || ""}">${state.msg}${state.dictation ? `<button class="ghost dict" id="dictBtn">⌨️🎤 キーボードの音声入力で答える</button>` : ""}</div>` : ""}
      <div id="model" class="model ${cur.help ? "" : "hidden"}">
        <div class="label">お手本 <button class="mini" id="playModel">▶ 聞く</button></div>
        <div class="en">${esc(turn.u.en)}</div><div class="ja">${esc(turn.u.ja)}</div>
      </div>
      <div id="choices" class="choices hidden"></div>
      <div id="typebox" class="typebox-wrap hidden">
        <div class="typebox">
          <input id="typed" type="text" lang="en" placeholder="英語で入力…" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" enterkeyhint="send">
          <button class="primary" id="send">送信</button>
        </div>
        ${IOS ? `<div class="dict-hint">声で入力するには：キーボードを <b>English</b> に切り替えて、右下の <b>🎤</b> をタップして話し、終わったら「送信」。</div>` : ""}
      </div>
      <div class="live" id="live"></div>
      <div class="actions">
        <button class="mic" id="mic" ${SR ? "" : "disabled"}>🎤 話して答える</button>
        <div class="sub">
          <button class="ghost" id="choiceBtn">🔢 選択肢</button>
          <button class="ghost" id="typeBtn">${IOS ? "⌨️ 書く／キーボードの🎤" : "⌨️ 書いて答える"}</button>
          <button class="ghost" id="helpBtn">📖 お手本</button>
          <button class="ghost" id="skipBtn">スキップ</button>
        </div>
      </div>`;
    document.getElementById("playModel").onclick = () => speak(turn.u.en);
    document.getElementById("mic").onclick = () => doListen(turn);
    document.getElementById("typeBtn").onclick = () => {
      document.getElementById("typebox").classList.toggle("hidden");
      document.getElementById("typed").focus();
    };
    const send = () => {
      const v = document.getElementById("typed").value.trim();
      if (v) judge(turn, [v], "type");
    };
    document.getElementById("send").onclick = send;
    const dictBtn = document.getElementById("dictBtn");
    if (dictBtn) dictBtn.onclick = () => {
      document.getElementById("typebox").classList.remove("hidden");
      document.getElementById("typed").focus();
    };
    document.getElementById("typed").onkeydown = (e) => { if (e.key === "Enter" && !e.isComposing) send(); };
    document.getElementById("choiceBtn").onclick = () => showChoices(turn);
    document.getElementById("helpBtn").onclick = () => {
      cur.help = true;
      document.getElementById("model").classList.remove("hidden");
      speak(turn.u.en);
    };
    document.getElementById("skipBtn").onclick = () => finishTurn(turn, null, 0);
    if (state.choices) showChoices(turn);
    if (!SR) document.getElementById("typebox").classList.remove("hidden");
  }

  async function doListen(turn) {
    const mic = document.getElementById("mic");
    const live = document.getElementById("live");
    if (rec) { stopListening(); return; }
    mic.classList.add("on");
    mic.textContent = "● 準備中…";
    live.textContent = "マイクを起動しています…";
    const trace = [];
    const onStatus = (stage, text) => {
      if (stage === "start" || stage === "audio") { mic.textContent = "● 話してください（終わったらタップ）"; live.textContent = "🎙 マイクON — 英語で話してください"; }
      if (stage === "speech") live.textContent = "👂 声を聞き取っています…";
      if (stage === "retry") { mic.textContent = "● 準備中…"; live.textContent = "マイクをもう一度起動しています…"; }
      if (stage === "text" && text) live.textContent = "「" + text + "」";
    };
    const diag = () => `<div class="diag">確認用: ${esc(trace.join(" → ") || "反応なし")}</div>`;
    try {
      const alts = await listen(onStatus, trace);
      if (!alts.length) {
        const heard = trace.includes("speech") || trace.includes("sound");
        renderDock(turn, {
          kind: "warn", dictation: IOS,
          msg: (heard ? "声は届いていますが、英語として聞き取れませんでした。少しはっきり、ゆっくり話してみましょう。"
                      : "マイクに声が届いていないようです。もう一度🎤を押して、すぐに話し始めてみましょう。") + diag(),
        });
        return;
      }
      judge(turn, alts, "voice");
    } catch (e) {
      const err = e.message;
      if (err === "aborted" && userStopped) { renderDock(turn); return; }
      const m = err === "not-allowed" || err === "service-not-allowed"
        ? (IOS ? "マイクか音声入力が許可されていません。iPhone の「設定 → アプリ → Safari → マイク」を許可し、「設定 → 一般 → キーボード → 音声入力」をオンにしてください。"
               : "マイクの使用が許可されていません。ブラウザの設定でマイクを許可してください。")
        : err === "no-speech" ? "声が聞き取れませんでした。もう一度どうぞ。"
        : err === "network" ? "音声認識にはインターネット接続が必要です。オフラインの時は「書いて答える」「選択肢」を使ってください。"
        : err === "stuck" ? "マイクが反応しませんでした。もう一度🎤を押してください。続く場合はページを再読み込みするか、「⌨️ 書く／キーボードの🎤」を使ってください。"
        : `マイクがうまく動きませんでした（${esc(err)}）。`;
      renderDock(turn, { msg: m + diag(), kind: "warn", dictation: err !== "no-speech" || IOS });
    }
  }

  function judge(turn, alts, via) {
    const hit = alts.find((a) => isAcceptable(turn, a));
    if (hit) {
      const pts = cur.help || cur.tries > 0 ? 1 : 2;
      finishTurn(turn, hit, pts, via);
    } else {
      cur.tries++;
      if (cur.tries >= 2) cur.help = true;
      const said = alts[0];
      renderDock(turn, {
        kind: "ng",
        msg: `<b>おしい！</b>「${esc(said)}」と聞こえました。${cur.tries >= 2 ? "お手本をまねして言ってみましょう。" : "ヒントを見て、もう一度言ってみましょう。"}`,
      });
      if (cur.tries >= 2) speak(turn.u.en);
    }
  }

  function showChoices(turn) {
    const box = document.getElementById("choices");
    box.classList.remove("hidden");
    const opts = shuffle([turn.u.en, ...distractors(turn)]);
    box.innerHTML = `<div class="label">正しい答えを選ぼう</div>` + opts.map((o) =>
      `<button class="choice" data-v="${esc(o)}">${esc(o)}</button>`).join("");
    box.querySelectorAll(".choice").forEach((b) => b.onclick = () => {
      if (b.dataset.v === turn.u.en) {
        finishTurn(turn, turn.u.en, 1, "choice");
      } else {
        b.classList.add("wrong");
        b.disabled = true;
        cur.tries++;
      }
    });
  }

  function distractors(turn) {
    const pool = [];
    const add = (lv) => lv.scenarios.forEach((s) => s.turns.forEach((t) => { if (t !== turn) pool.push(t.u.en); }));
    add(cur.level);
    let cand = shuffle([...new Set(pool)]).filter((c) => !turn.ok.some((re) => re.test(normalize(c))) && c !== turn.u.en);
    if (cand.length < 2) {
      LEVELS.forEach((l) => l !== cur.level && add(l));
      cand = shuffle([...new Set(pool)]).filter((c) => !turn.ok.some((re) => re.test(normalize(c))));
    }
    return cand.slice(0, 2);
  }

  function finishTurn(turn, said, pts, via) {
    cur.points += pts;
    cur.log.push({ turn, said, pts });
    if (said) {
      addBubble("me", said, via === "choice" ? "" : "");
      const praise = pts === 2 ? ["Perfect! 🎉", "Great job! 👏", "Excellent! ✨"][Math.floor(Math.random() * 3)] : "Good! 👍";
      const same = normalize(said) === normalize(turn.u.en);
      const fb = addBubble("feedback", "", "");
      fb.innerHTML = `<div class="praise">${praise}</div>
        ${same ? "" : `<div class="row-model"><span class="k">お手本</span> ${esc(turn.u.en)} <button class="mini" data-p="${esc(turn.u.en)}">▶</button></div>`}
        ${turn.alt && turn.alt.length ? `<div class="row-model"><span class="k">ほかの言い方</span> ${turn.alt.map((a) => `${esc(a)} <button class="mini" data-p="${esc(a)}">▶</button>`).join("　")}</div>` : ""}
        ${via === "choice" ? `<div class="nudge">🎤 選んだ文を声に出して言ってみましょう</div>` : ""}`;
      fb.querySelectorAll("[data-p]").forEach((b) => b.onclick = () => speak(b.dataset.p));
    } else {
      const fb = addBubble("feedback", "", "");
      fb.innerHTML = `<div class="row-model"><span class="k">お手本</span> ${esc(turn.u.en)} <button class="mini" data-p="${esc(turn.u.en)}">▶</button></div><div class="ja">${esc(turn.u.ja)}</div>`;
      fb.querySelector("[data-p]").onclick = () => speak(turn.u.en);
    }
    const dock = document.getElementById("dock");
    const last = cur.i === cur.scenario.turns.length - 1;
    dock.innerHTML = `<div class="actions"><button class="primary wide" id="next">${last ? "結果を見る" : "次へ ▶"}</button>
      ${via === "choice" ? `<div class="sub"><button class="ghost" id="repeat">🔊 お手本を聞く</button></div>` : ""}</div>`;
    const rp = document.getElementById("repeat");
    if (rp) rp.onclick = () => speak(turn.u.en);
    if (said && via !== "choice") speak(turn.u.en);
    document.getElementById("next").onclick = () => {
      if (last) go(resultView);
      else { cur.i++; nextTurn(); }
    };
  }

  // ---------- 画面: 結果 ----------
  function resultView() {
    const sc = cur.scenario;
    const max = sc.turns.length * 2;
    const r = cur.points / max;
    const stars = r >= 0.9 ? 3 : r >= 0.6 ? 2 : cur.points > 0 ? 1 : 0;
    if (stars > (store.stars[sc.id] || 0)) { store.stars[sc.id] = stars; save(); }
    $back.onclick = () => go(levelView, cur.level);
    const idx = cur.level.scenarios.indexOf(sc);
    const nextSc = cur.level.scenarios[idx + 1];
    const msg = stars === 3 ? "すばらしい！自分の力で話せました。" : stars === 2 ? "いい調子！お手本をもう一度声に出して復習しましょう。" : "おつかれさまでした！くり返すほど口が慣れてきます。";
    $app.innerHTML = `
      <div class="result">
        <div class="big-stars">${starStr(stars)}</div>
        <h1>${sc.title} 完了</h1>
        <p>${msg}</p>
        <h2 class="section-title">復習 <span class="muted small">▶ で聞いて、もう一度まねしてみましょう</span></h2>
        <ul class="review">
          ${cur.log.map((l, i) => `<li class="${l.pts === 2 ? "good" : l.pts === 1 ? "ok" : "miss"}">
            <div class="q"><button class="mini" data-p="${esc(l.turn.p.en)}">▶</button> ${esc(l.turn.p.en)}<div class="ja">${esc(l.turn.p.ja)}</div></div>
            <div class="a"><button class="mini" data-p="${esc(l.turn.u.en)}">▶</button> <b>${esc(l.turn.u.en)}</b><div class="ja">${esc(l.turn.u.ja)}</div>
            ${l.said && normalize(l.said) !== normalize(l.turn.u.en) ? `<div class="said">あなた: ${esc(l.said)}</div>` : ""}</div>
          </li>`).join("")}
        </ul>
        <div class="result-actions">
          <button class="ghost" id="again">もう一度</button>
          ${nextSc ? `<button class="primary" id="next">次の場面へ：${nextSc.title}</button>` : `<button class="primary" id="toLevel">場面の一覧へ</button>`}
        </div>
      </div>`;
    $app.querySelectorAll("[data-p]").forEach((b) => b.onclick = () => speak(b.dataset.p));
    document.getElementById("again").onclick = () => go(chatView);
    const n = document.getElementById("next");
    if (n) n.onclick = () => go(introView, nextSc);
    const t = document.getElementById("toLevel");
    if (t) t.onclick = () => go(levelView, cur.level);
  }

  // ---------- 設定 ----------
  const dlg = document.getElementById("settings");
  document.getElementById("settingsBtn").onclick = () => {
    document.getElementById("rateSel").value = settings.rate;
    document.getElementById("autoplay").checked = settings.autoplay;
    loadVoices();
    dlg.showModal();
  };
  dlg.addEventListener("close", () => {
    settings.rate = document.getElementById("rateSel").value;
    settings.voice = document.getElementById("voiceSel").value;
    settings.autoplay = document.getElementById("autoplay").checked;
    store.settings = settings;
    save();
  });
  document.getElementById("testBtn").onclick = () => speak("Hello! Can you hear me?");
  document.getElementById("resetBtn").onclick = () => {
    if (confirm("クリア記録をすべて消しますか？")) {
      store.stars = {};
      save();
      dlg.close();
      go(home);
    }
  };

  // ---------- util ----------
  function esc(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  function shuffle(a) {
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
    return a;
  }

  // テスト用に公開
  window.__talk = { normalize, isAcceptable };

  home();
})();
