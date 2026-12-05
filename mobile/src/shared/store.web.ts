/**
 * Small secrets kept between visits, in the browser's storage for this origin, as the web app keeps
 * its own. Storage unavailable (private mode): the person signs in again next time.
 */
export const store = {
  async get(key: string) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  async set(key: string, value: string) {
    try {
      localStorage.setItem(key, value);
    } catch {
      // Kept for this visit only.
    }
  },
  async remove(key: string) {
    try {
      localStorage.removeItem(key);
    } catch {
      // Nothing was kept.
    }
  },
};
