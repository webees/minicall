export function createCallSession() {
  const deadlines = new Set();
  let active = true;
  let queue = Promise.resolve();

  function enqueue(task, onError) {
    queue = queue.then(() => active && task()).catch(error => {
      if (active) onError(error);
    });
  }

  function after(ms, task) {
    if (!active) return () => {};
    const timer = setTimeout(() => {
      if (deadlines.delete(timer)) task();
    }, ms);
    deadlines.add(timer);
    return () => {
      if (deadlines.delete(timer)) clearTimeout(timer);
    };
  }

  function clearDeadlines() {
    for (const timer of deadlines) clearTimeout(timer);
    deadlines.clear();
  }

  function close() {
    active = false;
    clearDeadlines();
  }

  return { enqueue, after, clearDeadlines, close, pendingCall: null };
}
