import { ref } from "vue";

export function usePlayback(element) {
  const blocked = ref(false), alternate = ref(false);
  let history = {}, stream, context, source, timer, attempt = 0;
  let lastPause = -Infinity, lastTime, stalled = 0, retryingNative = false;

  function cancelAttempt() {
    ++attempt;
    clearTimeout(timer);
    timer = null;
    stalled = 0;
    lastTime = undefined;
  }

  function playing() {
    cancelAttempt();
    retryingNative = false;
    if (context) history.usedAlternate = true;
    blocked.value = false;
  }

  function closeContext() {
    if (!context) return;
    context.onstatechange = null;
    source?.disconnect();
    if (context.state !== "closed") context.close().catch(() => {});
    source = context = null;
    alternate.value = false;
  }

  function recover(reason) {
    cancelAttempt();
    if (!stream || document.hidden) return;
    if (retryingNative) return prompt();
    history.failures = (history.failures || 0) + 1;
    history.lastFailure = reason;
    if (context) {
      closeContext();
      return play(false);
    }
    const Audio = window.AudioContext || window.webkitAudioContext;
    if (Audio) {
      try {
        context = new Audio();
        source = context.createMediaStreamSource(stream);
        element.value.muted = true;
        source.connect(context.destination);
        alternate.value = true;
        history.alternateHz = context.sampleRate;
        context.onstatechange = event => {
          if (context !== event.target) return;
          if (context.state === "running") playing();
          else if (context.state === "closed") recover("closed");
          else resume();
        };
        return play(false);
      } catch { closeContext(); }
    }
    prompt();
  }

  function prompt() {
    cancelAttempt();
    if (!stream) return;
    closeContext();
    element.value.muted = true;
    history.wasBlocked = true;
    blocked.value = true;
  }

  function play(allowSwitch = true) {
    if (!stream || document.hidden) return;
    cancelAttempt();
    const current = attempt, audio = element.value;
    retryingNative = !context && !allowSwitch;
    const failed = error => {
      if (current !== attempt) return;
      const reason = ["NotAllowedError", "NotSupportedError", "AbortError", "InvalidStateError", "TimeoutError"].includes(error?.name) ? error.name : "other";
      if (allowSwitch || context) recover(reason);
      else prompt();
    };
    timer = setTimeout(() => failed({ name: "TimeoutError" }), 2200);
    try {
      if (audio.srcObject !== stream) audio.srcObject = stream;
      audio.muted = !!context;
      if (context) {
        if (audio.paused) audio.play()?.catch(() => {});
        if (context.state === "running") return playing();
        context.resume().then(() => {
          if (current === attempt && context?.state === "running") playing();
        }, failed);
      } else {
        audio.play()?.then(() => {
          if (current === attempt && !audio.paused && audio.readyState >= 2) playing();
        }, failed);
      }
    } catch (error) { failed(error); }
  }

  function resume() {
    if (!stream) return;
    if (document.hidden) return cancelAttempt();
    const audio = element.value;
    const active = context ? context.state === "running" : !audio.muted && !audio.error && audio.readyState >= 2;
    if (timer || (!blocked.value && !audio.paused && active)) return;
    play();
  }

  function checkProgress(receiving) {
    const audio = element.value;
    if (!stream || document.hidden || timer || blocked.value || !receiving || stream.getAudioTracks()[0]?.muted) {
      lastTime = undefined;
      stalled = 0;
      return;
    }
    const time = context ? context.currentTime : audio.currentTime;
    stalled = time === lastTime ? stalled + 1 : 0;
    lastTime = time;
    if (stalled >= 2) recover("stalled");
  }

  function start(remote) {
    if (stream === remote) return resume();
    stream = remote;
    const audio = element.value;
    audio.onplaying = () => {
      history.plays = (history.plays || 0) + 1;
      if (!context && !audio.muted && !audio.paused && audio.srcObject === stream) playing();
    };
    audio.onpause = () => {
      history.pauses = (history.pauses || 0) + 1;
      if (!audio.paused || blocked.value || timer || document.hidden) return;
      if (performance.now() - lastPause < 1500) return recover("pause");
      lastPause = performance.now();
      resume();
    };
    audio.onwaiting = audio.onstalled = () => { history.waits = (history.waits || 0) + 1; };
    audio.onerror = () => { if (!context && !blocked.value) recover("error"); };
    play();
  }

  function stop() {
    stream = null;
    playing();
    closeContext();
    history = {};
    lastPause = -Infinity;
    const audio = element.value;
    if (!audio) return;
    audio.onplaying = audio.onpause = audio.onwaiting = audio.onstalled = audio.onerror = null;
    audio.pause();
    audio.srcObject = null;
    audio.muted = true;
  }

  return { blocked, alternate, history: () => history, start, play, resume, checkProgress, stop };
}
