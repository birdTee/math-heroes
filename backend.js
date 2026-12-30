// Math Heroes – replaces claude.ai's db + room capabilities with Supabase
// (Postgres table for accounts, Realtime broadcast + presence for live rooms).
(function () {
  if (window.claude && window.claude.use) return; // running inside claude.ai
  var CFG = window.MH_CFG || {};
  if (!CFG.supabaseUrl || !CFG.supabaseAnonKey) { window.claude = { use: async function () { return null; } }; return; }

  var onHide = null; window.addEventListener("pagehide", function (e) { if (onHide) onHide(e); }, true); // before the library closes the line
  var LIB = "supabase.js"; // @supabase/supabase-js 2.118.0 UMD, bundled locally
  var sbP = null;
  function client() {
    if (sbP) return sbP;
    sbP = new Promise(function (res, rej) {
      var s = document.createElement("script"); s.src = LIB; s.async = true;
      s.onload = function () {
        try { res(window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseAnonKey, { auth: { persistSession: false }, realtime: { params: { eventsPerSecond: 40 } } })); }
        catch (e) { rej(e); }
      };
      s.onerror = function () { rej(new Error("supabase load failed")); };
      document.head.appendChild(s);
    });
    return sbP;
  }

  // ---- db: doc(path).get() / .set(data)
  var TABLE = "mh_docs";
  async function makeDb() {
    var sb = await client();
    return {
      doc: function (path) {
        return {
          get: async function () {
            var r = await sb.from(TABLE).select("data").eq("path", path).maybeSingle();
            if (r.error) throw r.error;
            var d = r.data ? r.data.data : undefined;
            return { exists: !!r.data, data: function () { return d; } };
          },
          set: async function (data) {
            var r = await sb.from(TABLE).upsert({ path: path, data: data, updated_at: new Date().toISOString() });
            if (r.error) throw r.error;
          }
        };
      },
      // atomic single-grant claim (server enforces once-per-marker; ignores client tampering)
      claim: async function (path, marker, amount) {
        var r = await sb.rpc("mh_claim", { p_path: path, p_marker: marker, p_amount: amount | 0 });
        if (r.error) throw r.error;
        return r.data || 0;
      }
    };
  }

  // ---- room: emit/on/presence/peers/onPeers/onConnection
  var me = (function () {
    try { var v = sessionStorage.getItem("mh_peer"); if (v) return v; v = "p_" + Math.random().toString(36).slice(2, 10); sessionStorage.setItem("mh_peer", v); return v; }
    catch (e) { return "p_" + Math.random().toString(36).slice(2, 10); }
  })();
  // The service allows only 5 status (presence) updates per device in 30 seconds and closes the
  // connection for good above that. So: the full status goes out as a normal message right away,
  // the presence list is updated at most 4 times per 32 s, and a closed connection is opened again.
  async function makeRoom() {
    var sb = await client(), TOPIC = "mh-lobby", KEEP = 10000, WIN = 32000, MAX = 4;
    var L = {}, peerCbs = [], connCbs = [], lastPres = null, lastSig = "", live = false;
    var ch = null, gen = 0, tries = 0, openT = null, downAt = Date.now(), opening = 0;
    var ver = Date.now(), tracked = 0, sent = [], trackT = null, sayT = null;
    var heard = {}; // peer -> { v: version, p: status, t: last heard, gone: when it left the list }
    var held = [];  // messages written while the line was down

    // ---- who is here
    function rawPeers() {
      var st = (ch && ch.presenceState()) || {}, out = {}, now = Date.now(), k;
      for (k in st) { var best = null; (st[k] || []).forEach(function (m) { if (!best || (m.v || 0) > (best.v || 0)) best = m; }); if (best) out[k] = { v: best.v || 0, p: best.presence || {} }; }
      for (k in heard) { var h = heard[k]; if (h.bye) { if (!out[k] || out[k].v <= h.v) { delete out[k]; } continue; }
        if (out[k]) { if (h.v > out[k].v) out[k] = { v: h.v, p: h.p }; }
        else if (h.p && now - Math.max(h.t, h.gone || 0) < KEEP) out[k] = { v: h.v, p: h.p }; }
      return out;
    }
    function peers() {
      var st = rawPeers(), out = [];
      for (var k in st) if (k !== me) out.push({ peer: k, kind: "viewer", sameTab: false, presence: st[k].p });
      out.push({ peer: me, kind: "viewer", sameTab: true, presence: lastPres || {} });
      return out.sort(function (a, b) { return a.peer < b.peer ? -1 : 1; });
    }
    function firePeers() { var ps = peers(); peerCbs.forEach(function (f) { try { f({ peers: ps }); } catch (e) { console.error(e); } }); }
    function fireConn(c) { connCbs.forEach(function (f) { try { f(c); } catch (e) { console.error(e); } }); }

    // ---- my status
    function cast(ev, payload) { try { return Promise.resolve(ch.send({ type: "broadcast", event: ev, payload: payload })).catch(function () {}); } catch (e) { return Promise.resolve(); } }
    function say() { clearTimeout(sayT); sayT = null; if (live && lastPres) cast("s", { peer: me, v: ver, p: lastPres }); }
    function track() {
      clearTimeout(trackT); trackT = null;
      if (!live || !lastPres || tracked === ver) return;
      var now = Date.now(); sent = sent.filter(function (t) { return now - t < WIN; });
      if (sent.length >= MAX) { trackT = setTimeout(track, WIN - (now - sent[0]) + 50); return; }
      sent.push(now); tracked = ver;
      try { Promise.resolve(ch.track({ presence: lastPres, v: ver })).catch(function () {}); } catch (e) {}
    }
    // a run of quick changes (picking heroes) is one update in the list; everyone still sees each change at once
    function trackSoon() { if (!sent.length || Date.now() - sent[sent.length - 1] > 6000) { track(); return; } if (!trackT) trackT = setTimeout(track, 3000); }

    // ---- the line itself
    function down() { if (live) downAt = Date.now(); live = false; fireConn(false); }
    function reopen(ms) { if (openT) return; openT = setTimeout(function () { openT = null; open(); }, ms); }
    async function open() {
      var my = ++gen, old = ch; opening = Date.now(); live = false;
      // the library hands back the old channel for as long as it is on its list, so take it off first
      if (old && sb.getChannels().indexOf(old) >= 0) {
        try { await Promise.race([sb.removeChannel(old), new Promise(function (r) { setTimeout(r, 1200); })]); } catch (e) {}
        try { if (sb.realtime.channels.indexOf(old) >= 0) { old.teardown(); sb.realtime.channels = sb.realtime.channels.filter(function (c) { return c !== old; }); } } catch (e) {}
      }
      if (my !== gen) return;
      var c = ch = sb.channel(TOPIC, { config: { broadcast: { self: false, ack: false }, presence: { key: me } } });
      c.on("broadcast", { event: "m" }, function (msg) {
        if (my !== gen) return; var p = msg.payload || {}; if (heard[p.peer]) { heard[p.peer].t = Date.now(); }
        (L[p.t] || []).forEach(function (f) { try { f({ data: p.d, peer: p.peer, isMe: false, sameTab: false }); } catch (e) { console.error(e); } });
      });
      c.on("broadcast", { event: "s" }, function (msg) {
        if (my !== gen) return; var p = msg.payload || {}; if (!p.peer || p.peer === me) return; var h = heard[p.peer], isNew = !h || h.bye;
        if (h && h.v > p.v) return; heard[p.peer] = { v: p.v, p: p.p || (h && h.p), t: Date.now(), bye: !!p.bye };
        if (isNew && !p.bye && tracked !== ver && !sayT) sayT = setTimeout(say, 100 + Math.random() * 500);
        firePeers();
      });
      c.on("presence", { event: "sync" }, function () { if (my === gen) firePeers(); });
      c.on("presence", { event: "join" }, function (e) { if (my !== gen) return; if (e.key !== me && tracked !== ver && !sayT) sayT = setTimeout(say, 100 + Math.random() * 500); });
      c.on("presence", { event: "leave" }, function (e) {
        if (my !== gen || e.key === me) return; var m = (e.leftPresences || [])[0] || {}, h = heard[e.key];
        if (!h) h = heard[e.key] = { v: m.v || 0, p: m.presence || {}, t: 0 }; else if ((m.v || 0) > h.v) { h.v = m.v; h.p = m.presence || {}; }
        h.gone = Date.now(); setTimeout(firePeers, KEEP + 100); // a short dropout is not a goodbye
      });
      c.subscribe(function (status) {
        if (my !== gen) return;
        if (status === "SUBSCRIBED") {
          opening = 0; tries = 0; live = true; tracked = 0;
          // the presence list needs my name again after every new connection
          track(); say();
          var now = Date.now(), q = held; held = []; q.forEach(function (x) { if (now - x.at < 20000) cast("m", { t: x.t, d: x.d, peer: me }); });
          fireConn(true); if (readyRes) { readyRes(); readyRes = null; }
        } else if (status === "CLOSED" || status === "TIMED_OUT") { opening = 0; down(); reopen(Math.min(8000, 300 * Math.pow(2, tries++))); }
        else if (status === "CHANNEL_ERROR") { opening = 0; down(); } // the library tries again by itself; the check below steps in if it does not
      });
    }
    setInterval(function () { if (!live && !openT && Date.now() - Math.max(downAt, opening) > 12000) { downAt = Date.now(); reopen(0); } }, 2000);
    function wake() { if (document.hidden) return; if (!live) { if (Date.now() - opening > 4000) reopen(300); return; } beat(); }
    // is the line really alive? (a tablet that was asleep can hold a dead one)
    function beat() { try { sb.realtime.sendHeartbeat(); setTimeout(function () { try { if (sb.realtime.pendingHeartbeatRef) sb.realtime.sendHeartbeat(); } catch (e) {} }, 5000); } catch (e) {} }
    document.addEventListener("visibilitychange", wake); window.addEventListener("online", wake); window.addEventListener("pageshow", wake);
    onHide = function (e) { if (!e.persisted && live) cast("s", { peer: me, v: Date.now(), bye: 1 }); };
    // while the list does not have my latest status yet, keep telling the others
    setInterval(function () { if (live && lastPres && tracked !== ver) say(); }, 5000);

    var readyRes = null, ready = new Promise(function (res) { readyRes = res; setTimeout(res, 8000); });
    open(); await ready;
    return {
      on: function (t, f) { (L[t] = L[t] || []).push(f); },
      emit: async function (t, d) {
        (L[t] || []).forEach(function (f) { setTimeout(function () { try { f({ data: d, peer: me, isMe: true, sameTab: true }); } catch (e) { console.error(e); } }, 0); });
        if (live) await cast("m", { t: t, d: d, peer: me });
        // battle events are not kept: after a dropout the host sends the current state of the battle instead
        else if (t === "start" || t === "act") { if (t === "act") held = held.filter(function (x) { return x.t !== "act"; }); held.push({ t: t, d: d, at: Date.now() }); }
      },
      presence: async function (p) { var sig = JSON.stringify(p); if (sig !== lastSig) { lastSig = sig; lastPres = JSON.parse(sig); ver = Math.max(ver + 1, Date.now()); say(); trackSoon(); } firePeers(); },
      peers: peers,
      isLive: function () { return live; },
      check: function () { if (live) beat(); else wake(); },
      onPeers: function (f) { peerCbs.push(f); setTimeout(function () { f({ peers: peers() }); }, 0); },
      onConnection: function (f) { connCbs.push(f); f(live); }
    };
  }

  var cache = {};
  window.claude = {
    use: function (name) {
      if (cache[name]) return cache[name];
      var p = name === "db" ? makeDb() : name === "room" ? makeRoom() : Promise.resolve(null);
      cache[name] = p.catch(function (e) { console.warn("Math Heroes backend:", name, e); return null; });
      return cache[name];
    }
  };
})();
