// One bounded window per worker. Emit JSON to the operator's log collector.
export function workerMetrics({
  emit = console.log,
  now = Date.now,
  waitMs = 60000,
  runMs = 900000,
} = {}) {
  if (![waitMs, runMs].every((n) => Number.isSafeInteger(n) && n > 0))
    throw Error("Invalid worker alert limits");
  const wait = [],
    run = [];
  const p95 = (list) =>
    [...list].sort((a, b) => a - b)[Math.ceil(list.length * 0.95) - 1];
  return (event, job) => {
    const end = now();
    const start = job?.processedOn ?? end;
    const delay = Math.max(0, start - (job?.timestamp ?? start));
    const duration = Math.max(0, end - start);
    if (job) {
      wait.push(delay);
      run.push(duration);
      if (wait.length > 256) {
        wait.shift();
        run.shift();
      }
    }
    const reasons = [];
    if (event !== "completed") reasons.push(event);
    if (delay >= waitMs) reasons.push("queue_wait");
    if (duration >= runMs) reasons.push("processing_time");
    emit(
      JSON.stringify({
        event,
        time: end,
        attempts: job?.attemptsMade,
        queueMs: delay,
        processingMs: duration,
        p95QueueMs: p95(wait),
        p95ProcessingMs: p95(run),
        samples: wait.length,
        alert: reasons.length > 0,
        reasons,
      }),
    );
  };
}
