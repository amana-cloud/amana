import { ImageOff, MoreHorizontal, ShieldAlert } from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { cx } from '../cx';
import { prepareHtml } from '../html';
import { useI18n } from '../i18n';
import { rasterImage } from '../images';
import type { MessageHtml } from '../mail/source';
import type { Email } from '../types';
import { type OpenLink, useOpenLink } from './LinkGuard';

interface Props {
  email: Email;
  load: (email: Email) => Promise<MessageHtml>;
  /** A remote image of the message, fetched for the reader by Amana's server. */
  loadImage: (url: string) => Promise<Blob>;
  /** The plain text version, laid out on its own, shown if the HTML can't be loaded. */
  fallback: ReactNode;
  /** Spacing around the HTML content (the fallback has its own). */
  className?: string;
  /** A message not to trust (spam): its links are disabled, its images stay hidden. */
  untrusted?: boolean;
}

const revoke = (content: MessageHtml) => {
  for (const url of Object.values(content.inline)) {
    URL.revokeObjectURL(url);
  }
};

/** Remote images fetched at once: enough to be quick, few enough to spare the server. */
const PARALLEL = 6;

/** The raster images among these URLs, as object URLs by URL; the others are left out. */
async function fetchImages(urls: string[], load: (url: string) => Promise<Blob>): Promise<Record<string, string>> {
  const loaded: Record<string, string> = {};
  const queue = [...urls];
  const worker = async () => {
    for (let url = queue.shift(); url !== undefined; url = queue.shift()) {
      try {
        const blob = await load(url);
        const image = rasterImage(blob, blob.type);
        if (image) {
          loaded[url] = URL.createObjectURL(image);
        }
      } catch (error) {
        console.warn(`Image ${url} unavailable`, error);
      }
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  return loaded;
}

/** The tallest a message's frame gets: past it, the message scrolls inside its frame. */
const MAX_HEIGHT = 50_000;

/** Growth this soon after the frame's own resize may be caused by it. */
const ECHO_MS = 300;

/**
 * Sizes the frame to its content. Content sized on the frame (height: 100% plus a margin) grows
 * each time the frame does, by the same amount, right away: a growth that repeats the one before
 * that quickly is the frame's own doing, and the frame stops there. An image loading grows it once.
 */
function follow(root: HTMLElement, setHeight: (height: number) => void): () => void {
  let height = 0;
  let growth = 0;
  let resizedAt = 0;
  return () => {
    const next = Math.min(root.scrollHeight, MAX_HEIGHT);
    if (next === height) {
      return;
    }
    const grown = next - height;
    const now = performance.now();
    if (grown > 0 && grown === growth && now - resizedAt < ECHO_MS) {
      return;
    }
    growth = height > 0 ? grown : 0;
    height = next;
    resizedAt = now;
    setHeight(next);
  };
}

/**
 * Hands the links of the message's document to `open` (a confirmation, or the editor for mailto:)
 * instead of letting the browser follow them. In-message anchors still scroll.
 */
function guardLinks(doc: Document, open: { current: OpenLink | null }, blocked: boolean) {
  const follow = (event: MouseEvent) => {
    const target = event.target as Element | null;
    const link = target && 'closest' in target ? target.closest('a, area') : null;
    const href = link?.getAttribute('href') ?? link?.getAttribute('xlink:href');
    if (!link || !href || href.startsWith('#') || !open.current) {
      return;
    }
    // A middle click opens a tab without a click event: handled the same way.
    if (event.type === 'auxclick' && event.button !== 1) {
      return;
    }
    event.preventDefault();
    open.current(href, link.textContent ?? '', blocked);
  };
  doc.addEventListener('click', follow);
  doc.addEventListener('auxclick', follow);
}

/**
 * An HTML message, sanitized (see html.ts) and shown in a sandboxed iframe:
 * no scripts (no allow-scripts). Links go through the LinkGuard around it when
 * there is one, and otherwise open in a new tab outside the sandbox.
 * allow-same-origin only lets the app measure the content to size the frame;
 * without scripts inside, nothing in the message can use it.
 */
export function MessageHtmlView({ email, load, loadImage, fallback, className, untrusted = false }: Props) {
  const { t } = useI18n();
  const [content, setContent] = useState<MessageHtml | null>(null);
  const [failed, setFailed] = useState(false);
  // Remote images, once the reader asked: fetched by Amana's server, as object URLs by URL.
  const [images, setImages] = useState<Record<string, string> | null>(null);
  const [fetching, setFetching] = useState(false);
  const remoteImages = images !== null;
  const mounted = useRef(true);
  const [showQuote, setShowQuote] = useState(false);
  const [height, setHeight] = useState(0);
  const observer = useRef<ResizeObserver | null>(null);
  const openLink = useRef<OpenLink | null>(null);
  openLink.current = useOpenLink();

  // Loaded once per message: reloads of the list replace the email object, not its content.
  const request = useRef({ email, load });
  request.current = { email, load };
  const { id } = email;
  useEffect(() => {
    let current = true;
    let loaded: MessageHtml | null = null;
    request.current
      .load(request.current.email)
      .then((result) => {
        loaded = result;
        if (current) {
          setContent(result);
        } else {
          revoke(result);
        }
      })
      .catch((error) => {
        console.warn(`HTML of message ${id} unavailable`, error);
        if (current) {
          setFailed(true);
        }
      });
    return () => {
      current = false;
      if (loaded) {
        revoke(loaded);
      }
    };
  }, [id]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      observer.current?.disconnect();
    };
  }, []);
  useEffect(
    () => () => {
      for (const url of Object.values(images ?? {})) {
        URL.revokeObjectURL(url);
      }
    },
    [images],
  );

  const prepared = useMemo(
    () =>
      content &&
      prepareHtml(content.html, { remoteImages, images: images ?? undefined, inline: content.inline, showQuote }),
    [content, remoteImages, images, showQuote],
  );

  const showImages = async () => {
    if (!prepared) {
      return;
    }
    setFetching(true);
    const loaded = await fetchImages(prepared.remoteImages, loadImage);
    if (mounted.current) {
      setImages(loaded);
    } else {
      for (const url of Object.values(loaded)) {
        URL.revokeObjectURL(url);
      }
    }
  };

  // A sender that failed authentication is as untrustworthy as spam.
  const distrusted = untrusted || !!content?.unverified;

  if (failed) {
    return (
      <>
        <p className={cx('text-fg-muted text-sm', className)}>{t.htmlUnavailable}</p>
        {fallback}
      </>
    );
  }

  return (
    <div className={cx('min-h-24', className)} aria-busy={!prepared}>
      {content?.unverified && !untrusted && <Distrust>{t.unverifiedWarning}</Distrust>}
      {prepared && prepared.blockedImages > 0 && !remoteImages && !distrusted && (
        <div className="border-line bg-canvas-muted text-fg-muted mb-4 flex items-center gap-3 rounded-md border py-2 pr-2 pl-3 text-sm max-sm:flex-wrap">
          <ImageOff size={16} className="flex-none" />
          <span className="min-w-0 flex-1">{t.imagesBlocked}</span>
          <button type="button" className="btn btn-secondary btn-sm" disabled={fetching} onClick={showImages}>
            {t.showImages}
          </button>
        </div>
      )}
      {prepared && (
        <iframe
          title={t.messageContent(email.subject)}
          sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
          referrerPolicy="no-referrer"
          srcDoc={prepared.document}
          className="block w-full overflow-hidden rounded-lg border-0"
          style={{ height }}
          onLoad={(e) => {
            // The frame takes its content's height, and follows it as images load.
            const doc = e.currentTarget.contentDocument;
            const root = doc?.documentElement;
            if (!doc || !root) {
              return;
            }
            guardLinks(doc, openLink, distrusted);
            observer.current?.disconnect();
            const fit = follow(root, setHeight);
            observer.current = new ResizeObserver(() => requestAnimationFrame(fit));
            observer.current.observe(root);
            fit();
          }}
        />
      )}
      {prepared?.hasQuote && (
        // As for a plain text message (ThreadView): the quoted message hides behind "…".
        <button
          type="button"
          className="border-line bg-canvas-muted text-fg-muted hover:bg-hover hover:text-fg mt-3 grid h-[18px] w-8 place-items-center rounded-sm border"
          aria-expanded={showQuote}
          aria-label={showQuote ? t.hideQuote : t.showQuote}
          title={showQuote ? t.hideQuote : t.showQuote}
          onClick={() => setShowQuote((v) => !v)}
        >
          <MoreHorizontal size={16} />
        </button>
      )}
    </div>
  );
}

/** Why a message is not to be trusted, above its content. */
export function Distrust({ children }: { children: ReactNode }) {
  return (
    <div
      role="note"
      className="bg-danger-muted text-fg-danger mb-4 flex items-start gap-3 rounded-md py-2 pr-2 pl-3 text-sm"
    >
      <ShieldAlert size={16} className="mt-0.5 flex-none" />
      <span className="min-w-0 flex-1">{children}</span>
    </div>
  );
}
