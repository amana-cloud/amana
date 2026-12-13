/** Whether the tabs of the app can take turns: without, each tab is alone in knowing its own. */
export const sharedLocks = () => typeof navigator !== 'undefined' && Boolean(navigator.locks);

const queues = new Map<string, Promise<unknown>>();

/**
 * Runs `task` holding the lock `name` among the app's tabs. Without Web Locks, only among the
 * tasks of this tab.
 */
export function alone<T>(name: string, task: () => T | Promise<T>): Promise<T> {
  if (sharedLocks()) {
    return navigator.locks.request(name, task);
  }
  const run = (queues.get(name) ?? Promise.resolve()).then(task, task);
  queues.set(
    name,
    run.catch(() => undefined),
  );
  return run;
}

export async function browserId(subject: string) {
  const key = `amana.device.${subject}`;
  // Two tabs enrolling at the same time must use the same identifier.
  return alone(key, () => {
    const saved = localStorage.getItem(key);
    if (saved) {
      return saved;
    }
    const id = localStorage.getItem(`amana.timu.device.${subject}`) ?? crypto.randomUUID();
    localStorage.setItem(key, id);
    return id;
  });
}
