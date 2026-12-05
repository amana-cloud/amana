import { useQuery } from '@tanstack/react-query';
import { FileText, LoaderCircle, Play, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useI18n } from '../i18n';
import type { Attachment, TimuApi } from './api';

/** Image types shown in the message; other files are downloaded. */
const SHOWN = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

export function formatSize(bytes: number, lang: string) {
  const [value, unit] =
    bytes >= 1_000_000 ? [bytes / 1_000_000, 'megabyte'] : bytes >= 1000 ? [bytes / 1000, 'kilobyte'] : [bytes, 'byte'];
  return new Intl.NumberFormat(lang, { style: 'unit', unit, unitDisplay: 'short', maximumFractionDigits: 1 }).format(
    value,
  );
}

/** Saves a file the page holds under its own name. */
function save(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** The files a message carries: images shown, the others as cards to download. */
export function MessageFiles({ api, id, files }: { api: TimuApi; id: string; files: Attachment[] }) {
  const { t } = useI18n();
  return (
    <ul className="timu-message-files" aria-label={t.timuAttachments}>
      {files.map((file) => (
        <li key={file.id}>
          {SHOWN.includes(file.content_type) ? (
            <ImageFile api={api} id={id} file={file} />
          ) : file.content_type.startsWith('audio/') ? (
            <AudioFile api={api} id={id} file={file} />
          ) : (
            <FileCard api={api} id={id} file={file} />
          )}
        </li>
      ))}
    </ul>
  );
}

function useFile(api: TimuApi, id: string, file: Attachment, enabled = true) {
  return useQuery({
    queryKey: ['timu-file', id, file.id],
    queryFn: () => api.download(id, file.id),
    staleTime: Number.POSITIVE_INFINITY,
    enabled,
  });
}

function AudioFile({ api, id, file }: { api: TimuApi; id: string; file: Attachment }) {
  const { t } = useI18n();
  const [requested, setRequested] = useState(false);
  const blob = useFile(api, id, file, requested);
  const [url, setUrl] = useState<string>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!requested || !blob.data) {
      return;
    }
    const next = URL.createObjectURL(blob.data.slice(0, blob.data.size, file.content_type));
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [requested, blob.data, file.content_type]);
  if (failed || blob.isError) {
    return <FileCard api={api} id={id} file={file} />;
  }
  if (url) {
    // biome-ignore lint/a11y/useMediaCaption: user-recorded audio has no caption track.
    return <audio controls autoPlay src={url} aria-label={file.name} onError={() => setFailed(true)} />;
  }
  return (
    <button type="button" className="timu-file-card" disabled={requested} onClick={() => setRequested(true)}>
      {requested ? <LoaderCircle size={18} className="animate-spin" /> : <Play size={18} />}
      {t.timuVoicePlay}
    </button>
  );
}

function ImageFile({ api, id, file }: { api: TimuApi; id: string; file: Attachment }) {
  const { t } = useI18n();
  const blob = useFile(api, id, file);
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (!blob.data) {
      return;
    }
    const next = URL.createObjectURL(blob.data);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [blob.data]);
  if (blob.isError) {
    return <FileCard api={api} id={id} file={file} />;
  }
  return (
    <button
      type="button"
      className="timu-file-image"
      aria-label={t.timuDownload(file.name)}
      title={file.name}
      onClick={() => blob.data && save(blob.data, file.name)}
    >
      {url ? <img src={url} alt={file.name} /> : <span className="timu-file-placeholder" />}
    </button>
  );
}

function FileCard({ api, id, file }: { api: TimuApi; id: string; file: Attachment }) {
  const { t, lang } = useI18n();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <button
      type="button"
      className="timu-file-card"
      aria-label={t.timuDownload(file.name)}
      disabled={busy}
      onClick={() => {
        setBusy(true);
        setFailed(false);
        api
          .download(id, file.id)
          .then((blob) => save(blob, file.name))
          .catch(() => setFailed(true))
          .finally(() => setBusy(false));
      }}
    >
      {busy ? (
        <LoaderCircle size={20} className="animate-spin" aria-hidden="true" />
      ) : (
        <FileText size={20} aria-hidden="true" />
      )}
      <span className="min-w-0">
        <strong className="timu-file-name">{file.name}</strong>
        <small className="timu-file-detail">{failed ? t.timuFileFailed(file.name) : formatSize(file.size, lang)}</small>
      </span>
    </button>
  );
}

/** A file being attached to the message being written. */
export interface Pending {
  key: string;
  name: string;
  size: number;
  /** Once taken by Timu. */
  attachment?: Attachment;
  error?: string;
}

/** The files attached to the message being written, each removable. */
export function PendingFiles({ files, onRemove }: { files: Pending[]; onRemove: (key: string) => void }) {
  const { t, lang } = useI18n();
  if (!files.length) {
    return null;
  }
  return (
    <ul className="timu-pending-files" aria-label={t.timuAttachments}>
      {files.map((file) => (
        <li key={file.key} className={file.error ? 'timu-pending-error' : undefined}>
          {file.attachment || file.error ? (
            <FileText size={16} aria-hidden="true" />
          ) : (
            <LoaderCircle size={16} className="animate-spin" aria-label={t.timuUploading(file.name)} />
          )}
          <span className="min-w-0">
            <strong className="timu-file-name">{file.name}</strong>
            <small className="timu-file-detail" role={file.error ? 'alert' : undefined}>
              {file.error ?? formatSize(file.size, lang)}
            </small>
          </span>
          <button type="button" aria-label={t.timuRemoveFile(file.name)} onClick={() => onRemove(file.key)}>
            <X size={14} aria-hidden="true" />
          </button>
        </li>
      ))}
    </ul>
  );
}
