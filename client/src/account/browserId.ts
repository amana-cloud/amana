export async function browserId(subject: string) {
  const key = `amana.device.${subject}`;
  // Two tabs enrolling at the same time must use the same identifier.
  return navigator.locks.request(key, () => {
    const saved = localStorage.getItem(key);
    if (saved) {
      return saved;
    }
    const id = localStorage.getItem(`amana.timu.device.${subject}`) ?? crypto.randomUUID();
    localStorage.setItem(key, id);
    return id;
  });
}
