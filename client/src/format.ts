import type { Contact } from './types';

export function excerpt(body: string, length = 140): string {
  return body.replace(/\s+/g, ' ').trim().slice(0, length);
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/);
  const letters = parts.length > 1 ? parts[0][0] + parts[parts.length - 1][0] : name.slice(0, 2);
  return letters.toUpperCase();
}

export function hueOf(value: string): number {
  let hash = 0;
  for (const char of value) hash = (hash * 31 + char.charCodeAt(0)) % 360;
  return hash;
}

export function stripAccents(value: string): string {
  return value.normalize('NFD').replace(/[̀-ͯ]/g, '');
}

export function sameAddress(a: Contact, b: Contact): boolean {
  return a.email.toLowerCase() === b.email.toLowerCase();
}
