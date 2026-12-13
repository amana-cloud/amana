/** Runs `task` holding the lock `name` among the app's tabs, or alone where the browser has no locks. */
export function alone<T>(name: string, task: () => T | Promise<T>): Promise<T> {
  return typeof navigator !== 'undefined' && navigator.locks
    ? navigator.locks.request(name, task)
    : Promise.resolve().then(task);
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
