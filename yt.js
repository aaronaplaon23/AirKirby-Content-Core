/* YouTube's embedded player behind a small clock, shared by the phone app
   (app.js) and the editor's desk page (desk.js).

   A stream's YouTube upload (Clip Catcher, @AirKirbyVODs) is the recording
   itself, so a moment in the video is the same moment in the recording:
   measured 2026-12-14 on the 2026-12-14 00-22-12 stream, the audio matched to
   about 1 ms at 1, 50 and 98 minutes, with no drift. No line-up needed, unlike
   Twitch's VOD (which can start late and skip stream drops).

   YouTube only plays inside its own player (its video links expire and are
   tied to the computer that asked for them), so this is an iframe steered by
   YouTube's IFrame API, like the Twitch backup player. Its quirks, handled here:
   - seekTo() on a video that hasn't started PLAYS it (YouTube's docs say so),
     which an iPhone refuses without a tap. So until the first Play, a seek
     only moves the clock; the first Play seeks there and starts.
   - Its reported time can trail a little, so the app keeps its own clock (run
     by the wall clock and the speed while playing, held while it buffers) and
     only snaps to YouTube's time when they disagree by more than a blink.
   - Speeds go up to 2x.

   window.MSYT.create(host, videoId, at, hooks) -> player
     hooks: msg(text|null)  a line over the video, null hides it
            playing(bool)   for the Play/Pause button
            hint(bool)      "tap the video once" (an iPhone may need that)
            log(name)       for the page's player check
            changed()       something moved; redraw
     player: now(), active(), play(), pause(), seek(t), setRate(r), rate(),
             setVolume(gain 0..1, muted), destroy(), check() -> [lines]
*/
(function () {
  "use strict";

  const API_URL = "https://www.youtube.com/iframe_api";
  const MAX_RATE = 2;

  let apiWait = null;
  function api() {
    const ok = () => window.YT && window.YT.Player && window.YT.loaded;
    if (ok()) return Promise.resolve(window.YT);
    if (!apiWait) {
      apiWait = new Promise((resolve, reject) => {
        if (!document.querySelector(`script[src="${API_URL}"]`)) {
          const s = document.createElement("script");
          s.src = API_URL;
          s.async = true;
          s.onerror = () => { apiWait = null; reject(new Error("YouTube's player didn't load")); };
          document.head.append(s);
        }
        const t0 = performance.now();
        const poll = setInterval(() => {
          if (ok()) {
            clearInterval(poll);
            resolve(window.YT);
          } else if (performance.now() - t0 > 20000) {
            clearInterval(poll);
            apiWait = null;
            reject(new Error("YouTube's player didn't load"));
          }
        }, 100);
      });
    }
    return apiWait;
  }

  const ERRORS = {
    2: "YouTube says this video's id is wrong.",
    5: "YouTube's player hit an error playing this video. Reopen the stream to try again.",
    100: "YouTube can't find this video (deleted, or set to private).",
    101: "This video can't be played outside YouTube (embedding is turned off for it).",
    150: "This video can't be played outside YouTube (embedding is turned off for it).",
    153: "YouTube refused to load its player here.",
  };

  const STATE_NAMES = { "-1": "unstarted", 0: "ended", 1: "playing", 2: "paused", 3: "buffering", 5: "cued" };

  function create(host, videoId, at, hooks) {
    const H = Object.assign({ msg() {}, playing() {}, hint() {}, log() {}, changed() {} }, hooks || {});
    const P = {
      player: null, ready: false, gone: false, everPlayed: false,
      playing: false, starting: false, buffering: false,
      base: Math.max(0, Number(at) || 0), at: performance.now(), speed: 1,
      want: Math.max(0, Number(at) || 0),       // where to be once it can seek (see the top)
      firstAt: null,                            // the first Play's spot, checked when it starts
      seekAt: -1e9, playAsked: -1e9, pauseAsked: -1e9,
      gain: 1, muted: false, err: null, hintTimer: 0, poll: 0,
    };

    const running = () => P.playing && !P.buffering;
    const now = () => (running() ? P.base + ((performance.now() - P.at) / 1000) * P.speed : P.base);
    function setClock(v) {
      P.base = v;
      P.at = performance.now();
    }
    const call = (name, ...args) => {
      try {
        return P.player && P.player[name] ? P.player[name](...args) : undefined;
      } catch {
        return undefined;
      }
    };
    const ytTime = () => {
      const r = call("getCurrentTime");
      return typeof r === "number" && Number.isFinite(r) ? r : null;
    };

    H.msg("Loading the YouTube video");
    const box = document.createElement("div");
    host.replaceChildren(box);

    api().then((YT) => {
      if (P.gone) return;
      P.player = new YT.Player(box, {
        width: "100%",
        height: "100%",
        videoId,
        playerVars: {
          autoplay: 0, controls: 0, disablekb: 1, fs: 0, iv_load_policy: 3, playsinline: 1, rel: 0,
          start: Math.floor(P.want), origin: location.origin,
        },
        events: {
          onReady,
          onStateChange: (e) => onState(e.data),
          onPlaybackRateChange: (e) => {
            if (typeof e.data === "number" && e.data > 0) {
              setClock(now());
              P.speed = e.data;
            }
          },
          onError: (e) => {
            P.err = e.data;
            H.log(`error ${e.data}`);
            P.starting = false;
            H.playing(false);
            H.msg(ERRORS[e.data] || `YouTube's player hit an error (${e.data}).`);
          },
        },
      });
      P.poll = setInterval(reconcile, 200);
    }).catch((e) => {
      if (!P.gone) H.msg(`${e.message}. Check your connection, then reopen the stream.`);
    });

    function onReady() {
      if (P.gone) return;
      P.ready = true;
      H.log("ready");
      H.msg(null);
      call("setPlaybackRate", P.speed);
      applyVolume();
      if (P.starting) play();                  // Play was pressed while it loaded
    }

    function onState(s) {
      if (P.gone) return;
      H.log(STATE_NAMES[s] || String(s));
      const t = performance.now();
      if (s === 1) {
        if (!P.starting && !P.playing && t - P.pauseAsked < 1500) {
          call("pauseVideo");                  // a play from before the pause we asked for
          return;
        }
        const first = !P.everPlayed;
        P.everPlayed = true;
        clearTimeout(P.hintTimer);
        H.hint(false);
        // Started by a tap on the video (an iPhone can insist): the seek sent
        // with Play may not have been taken, and a seek made while it was
        // starting hasn't been sent at all.
        const goal = P.want != null ? P.want : first ? P.firstAt : null;
        P.want = null;
        P.firstAt = null;
        const r0 = ytTime();
        if (goal != null && (r0 == null || Math.abs(r0 - goal) > 0.5)) {
          P.seekAt = t;
          setClock(goal);
          call("seekTo", goal, true);
        }
        if (!P.playing) {
          P.playing = true;
          // The clock starts when the picture does, from where it was sent.
          const r = ytTime();
          setClock(t - P.seekAt < 1500 || r == null ? P.base : r);
        } else if (P.buffering) {
          setClock(P.base);
        }
        P.buffering = false;
        P.starting = false;
        H.playing(true);
      } else if (s === 3) {
        if (P.playing && !P.buffering) {
          setClock(now());                     // hold the playhead while it loads
          P.buffering = true;
        }
      } else if (s === 2 || s === 0) {
        if (P.starting && t - P.playAsked < 1500 && s === 2) return;
        if (P.playing) setClock(now());
        P.playing = false;
        P.starting = false;
        P.buffering = false;
        if (s === 0) P.everPlayed = false;     // seekTo after "ended" would start it again
        H.playing(false);
        // Paused: YouTube's own time is exact now, unless a seek is on its way.
        const r = ytTime();
        if (r != null && t - P.seekAt > 1500) setClock(r);
      }
      H.changed();
    }

    function reconcile() {
      if (P.gone || !P.ready) return;
      const t = performance.now();
      const s = call("getPlayerState");
      // Playing without telling us (it happens): believe the state.
      if (s === 1 && !P.playing && t - P.pauseAsked > 1500) onState(1);
      // Paused: settle on the frame YouTube actually stopped on (the time it
      // gave at the pause can be a report old), so a marker placed now lands
      // on the picture you see. Not right after a seek or a pause.
      if (!P.playing && !P.starting && s === 2 && t - P.seekAt > 1500 && t - P.pauseAsked > 600) {
        const r = ytTime();
        if (r != null && Math.abs(r - P.base) > 0.02 && Math.abs(r - P.base) < 3) {
          setClock(r);
          H.changed();
        }
        return;
      }
      if (!P.playing || P.buffering || t - P.seekAt < 1200) return;
      const r = ytTime();
      if (r == null) return;
      const d = r - now();
      if (Math.abs(d) > 0.3) setClock(r);
      else if (Math.abs(d) > 0.05) setClock(now() + d * 0.25);    // ease small drift, no jumps
    }

    function play() {
      if (P.gone) return;
      P.starting = true;
      P.playAsked = performance.now();
      H.playing(true);
      if (!P.ready) return;                    // onReady starts it
      if (P.want != null) {
        const w = P.want;
        P.want = null;
        P.firstAt = P.everPlayed ? null : w;
        P.seekAt = performance.now();
        setClock(w);
        call("seekTo", w, true);               // this starts it too
      }
      call("playVideo");
      clearTimeout(P.hintTimer);
      P.hintTimer = setTimeout(() => {
        if (!P.playing && P.starting && !P.err) H.hint(true);
      }, 2500);
      H.changed();
    }

    function pause() {
      if (P.gone) return;
      P.pauseAsked = performance.now();
      if (P.playing) setClock(now());          // freeze at the moment of the tap
      P.playing = false;
      P.starting = false;
      P.buffering = false;
      clearTimeout(P.hintTimer);
      call("pauseVideo");
      H.playing(false);
      H.changed();
    }

    function seek(v) {
      if (P.gone) return;
      v = Math.max(0, Number(v) || 0);
      setClock(v);
      P.seekAt = performance.now();
      if (!P.ready || !P.everPlayed) {
        P.want = v;                            // see the top: a seek now would start it
      } else {
        P.want = null;
        if (P.playing) P.buffering = true;     // held until it plays from there
        call("seekTo", v, true);
      }
      H.changed();
    }

    function setRate(r) {
      const want = Math.min(MAX_RATE, Math.max(0.25, Number(r) || 1));
      setClock(now());
      P.speed = want;
      call("setPlaybackRate", want);
    }

    function applyVolume() {
      call("setVolume", Math.round(P.gain * 100));
      call(P.muted ? "mute" : "unMute");
    }

    function setVolume(gain, muted) {
      P.gain = Math.min(1, Math.max(0, Number(gain)));
      if (!Number.isFinite(P.gain)) P.gain = 1;
      P.muted = !!muted;
      applyVolume();
    }

    function destroy() {
      P.gone = true;
      clearInterval(P.poll);
      clearTimeout(P.hintTimer);
      call("destroy");
      P.player = null;
    }

    function check() {
      const at = (x) => (typeof x === "number" && Number.isFinite(x) ? x.toFixed(2) : "?");
      const s = call("getPlayerState");
      const st = P.playing ? (P.buffering ? "buffering" : "playing") : P.starting ? "starting" : "paused";
      return [
        `YouTube ${videoId} · ${P.ready ? "ready" : "loading"} · says ${STATE_NAMES[s] || "nothing"} · ${st}${P.err ? ` · error ${P.err}` : ""}`,
        `youtube ${at(ytTime())} · app ${at(now())} · ${P.speed}x${P.want != null ? ` · starts at ${at(P.want)}` : ""}`,
      ];
    }

    return {
      now, play, pause, seek, setRate, setVolume, destroy, check,
      active: () => P.playing || P.starting,
      rate: () => P.speed,
      maxRate: MAX_RATE,
      _state: P,
    };
  }

  window.MSYT = { create, MAX_RATE };
})();
