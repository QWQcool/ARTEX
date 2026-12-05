// Both the node task DTO and the persisted session index use this clock.
interface TaskClock {
  status?: unknown;
  task_status?: unknown;
  created_at?: unknown;
  created_unix?: unknown;
  task_created_at?: unknown;
  started_at?: unknown;
  first_run_at?: unknown;
  task_started_at?: unknown;
  finished_at?: unknown;
  completed_at?: unknown;
  completed_unix?: unknown;
  task_finished_at?: unknown;
  updated_at?: unknown;
  last_activity_unix?: unknown;
  runtime_seconds?: unknown;
}

function timestamp(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value !== 'string' && typeof value !== 'number') continue;
    const numeric = Number(value);
    const ms = Number.isFinite(numeric)
      ? numeric < 1e12 ? numeric * 1000 : numeric
      : Date.parse(String(value));
    if (ms > 0 && Number.isFinite(new Date(ms).getTime())) return ms;
  }
}

export function taskTiming(task: TaskClock, nowMs = Date.now()) {
  const status = String(task.task_status || task.status || '').toLowerCase();
  const created = timestamp(task.created_at, task.task_created_at, task.created_unix);
  const started = timestamp(task.started_at, task.task_started_at, task.first_run_at);
  const start = started ?? created;
  const frozen = ['paused', 'done', 'completed', 'failed', 'stopped', 'cancelled', 'canceled'].includes(status);
  // Older nodes only expose last_activity_unix while paused.
  const finished = frozen ? timestamp(
    task.finished_at, task.completed_at, task.completed_unix, task.updated_at,
    task.task_finished_at, task.last_activity_unix,
  ) : undefined;
  const end = status === 'running' ? nowMs : finished;
  const stored = Number(task.runtime_seconds);
  const seconds = start !== undefined && end !== undefined
    ? (end - start) / 1000
    : Number.isFinite(stored) ? stored : 0;
  return {
    task_created_at: created ? new Date(created).toISOString() : '',
    task_started_at: started ? new Date(started).toISOString() : '',
    task_finished_at: finished ? new Date(finished).toISOString() : '',
    runtime_seconds: Math.max(0, Math.floor(seconds)),
  };
}

export function taskRuntimeSeconds(task: TaskClock, nowMs = Date.now()): number {
  return taskTiming(task, nowMs).runtime_seconds;
}
