import { createElement, useEffect, useRef, useState } from 'react';

/**
 * A prepared message document in a sandboxed iframe: no scripts (no allow-scripts). allow-same-origin
 * only lets the app measure the content and take its links; nothing inside can run to use it.
 */
export function HtmlFrame({
  document,
  title,
  onLink,
}: {
  document: string;
  title: string;
  onLink: (href: string, text: string) => void;
}) {
  const [height, setHeight] = useState(80);
  const observer = useRef<ResizeObserver | null>(null);
  const link = useRef(onLink);
  link.current = onLink;
  useEffect(() => () => observer.current?.disconnect(), []);

  return createElement('iframe', {
    title,
    sandbox: 'allow-same-origin',
    referrerPolicy: 'no-referrer',
    srcDoc: document,
    style: { display: 'block', width: '100%', height, border: 0, background: '#fff' },
    onLoad: (e: { currentTarget: HTMLIFrameElement }) => {
      const frame = e.currentTarget;
      const doc = frame.contentDocument;
      if (!doc?.body) {
        return;
      }
      doc.addEventListener('click', (event) => {
        const target = event.target as Element | null;
        const anchor = target?.closest?.('a, area');
        const href = anchor?.getAttribute('href');
        if (!href || href.startsWith('#')) {
          return;
        }
        event.preventDefault();
        link.current(href, anchor?.textContent ?? '');
      });
      // A message wider than the screen (a 600px newsletter table) is zoomed out to fit.
      const wide = doc.documentElement.scrollWidth;
      if (wide > frame.clientWidth + 1) {
        doc.body.style.setProperty('zoom', String(frame.clientWidth / wide));
      }
      const fit = () => setHeight(Math.min(doc.documentElement.scrollHeight, 50_000));
      observer.current?.disconnect();
      observer.current = new ResizeObserver(() => requestAnimationFrame(fit));
      observer.current.observe(doc.documentElement);
      fit();
    },
  });
}
