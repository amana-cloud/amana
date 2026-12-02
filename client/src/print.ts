import type { Contact } from './types';

/** What a printed message shows above its content. */
export interface PrintHeader {
  subject: string;
  /** Label and value, in order: sender, recipients, date. */
  fields: [label: string, value: string][];
}

export const contactLine = (contacts: Contact[]) =>
  contacts.map((c) => (c.name && c.name !== c.email ? `${c.name} <${c.email}>` : c.email)).join(', ');

const PRINT_STYLE = `
  .amana-print-header { font: 13px/1.5 system-ui, sans-serif; color: #23272c; border-bottom: 1px solid #ccc;
    padding-bottom: 12px; margin-bottom: 16px; }
  .amana-print-header h1 { font-size: 20px; margin: 0 0 8px; }
  .amana-print-header dl { display: grid; grid-template-columns: max-content 1fr; gap: 2px 12px; margin: 0; }
  .amana-print-header dt { font-weight: 600; }
  .amana-print-header dd { margin: 0; }
  @media print { body { overflow: visible !important; } }
`;

/**
 * A message's document (as html.ts prepares it, policy and sanitizing included) with its header
 * on top, for printing; with `text`, that plain text as its content. The header is built as
 * elements, its values as text: nothing in them is read as markup.
 */
export function printDocument(prepared: string, header: PrintHeader, text?: string): string {
  const doc = new DOMParser().parseFromString(prepared, 'text/html');
  const style = doc.createElement('style');
  style.textContent = PRINT_STYLE;
  doc.head.append(style);
  const top = doc.createElement('header');
  top.className = 'amana-print-header';
  const title = doc.createElement('h1');
  title.textContent = header.subject;
  const list = doc.createElement('dl');
  for (const [label, value] of header.fields) {
    const term = doc.createElement('dt');
    term.textContent = label;
    const description = doc.createElement('dd');
    description.textContent = value;
    list.append(term, description);
  }
  top.append(title, list);
  doc.body.prepend(top);
  // A plain text message: its text as it is, lines kept.
  if (text !== undefined) {
    const body = doc.createElement('div');
    body.style.whiteSpace = 'pre-wrap';
    body.textContent = text;
    doc.body.append(body);
  }
  return `<!doctype html>${doc.documentElement.outerHTML}`;
}

/**
 * Prints a document from a frame of its own, out of sight: the browser's print dialog shows the
 * message alone, not the app around it. The frame runs no script (the app calls print on it), and
 * stays until the next print, as the dialog may still be reading it.
 */
export function printFrame(document: string, title: string) {
  window.document.getElementById('amana-print')?.remove();
  const frame = window.document.createElement('iframe');
  frame.id = 'amana-print';
  frame.title = title;
  frame.setAttribute('sandbox', 'allow-same-origin allow-modals');
  frame.setAttribute('aria-hidden', 'true');
  frame.tabIndex = -1;
  frame.style.cssText = 'position:fixed;width:0;height:0;border:0;visibility:hidden;';
  frame.addEventListener('load', () => frame.contentWindow?.print(), { once: true });
  frame.srcdoc = document;
  window.document.body.append(frame);
}
