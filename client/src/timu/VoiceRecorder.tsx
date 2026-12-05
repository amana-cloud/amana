import { Mic, Square, X } from 'lucide-react';
import { type Ref, useEffect, useEffectEvent, useImperativeHandle, useRef, useState } from 'react';
import { useI18n } from '../i18n';

export function VoiceRecorder({
  active,
  setActive,
  disabled,
  attach,
  send,
  sendRef,
  onRecording,
}: {
  active: boolean;
  setActive: (value: boolean) => void;
  disabled: boolean;
  attach: (files: File[]) => void;
  send: (voice: File) => void;
  sendRef: Ref<() => void>;
  onRecording: (recording: boolean) => void;
}) {
  const { t } = useI18n();
  const recorder = useRef<MediaRecorder | null>(null);
  const sendOnStop = useRef(false);
  useImperativeHandle(
    sendRef,
    () => () => {
      if (recorder.current?.state !== 'recording') {
        return;
      }
      sendOnStop.current = true;
      recorder.current.stop();
    },
    [],
  );
  const [recording, setRecording] = useState(false);
  const [error, setError] = useState(false);
  const finish = useEffectEvent((file?: File) => {
    if (file && sendOnStop.current) {
      send(file);
    } else if (file) {
      attach([file]);
    } else {
      setError(true);
    }
    setActive(false);
  });

  useEffect(() => {
    if (!active) {
      return;
    }
    sendOnStop.current = false;
    let cancelled = false;
    let stream: MediaStream | undefined;
    const start = async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        if (cancelled) {
          for (const track of stream.getTracks()) {
            track.stop();
          }
          return;
        }
        const mimeType = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4'].find((type) =>
          MediaRecorder.isTypeSupported(type),
        );
        if (!mimeType) {
          throw new Error('Unsupported audio format');
        }
        const media = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 24_000 });
        recorder.current = media;
        const chunks: Blob[] = [];
        media.ondataavailable = (event) => {
          if (event.data.size) {
            chunks.push(event.data);
          }
        };
        media.onerror = () => {
          if (!cancelled) {
            media.onstop = null;
            finish();
          }
        };
        media.onstop = () => {
          if (cancelled) {
            return;
          }
          const type = mimeType.split(';')[0];
          const extension = type === 'audio/mp4' ? 'm4a' : type.split('/')[1];
          finish(chunks.length ? new File(chunks, `${t.timuVoiceName}.${extension}`, { type }) : undefined);
        };
        media.start();
        setRecording(true);
        onRecording(true);
      } catch {
        if (!cancelled) {
          finish();
        }
      }
    };
    void start();
    return () => {
      cancelled = true;
      const media = recorder.current;
      if (media?.state === 'recording') {
        media.stop();
      }
      recorder.current = null;
      for (const track of stream?.getTracks() ?? []) {
        track.stop();
      }
      setRecording(false);
      onRecording(false);
    };
  }, [active, t.timuVoiceName, onRecording]);

  return (
    <>
      {active ? (
        <>
          <button
            type="button"
            className="timu-emoji-trigger"
            disabled={!recording}
            aria-label={t.timuVoiceStop}
            title={t.timuVoiceStop}
            onClick={() => {
              if (recorder.current?.state === 'recording') {
                recorder.current.stop();
              }
            }}
          >
            <Square size={18} />
          </button>
          <button
            type="button"
            className="timu-emoji-trigger"
            aria-label={t.cancel}
            title={t.cancel}
            onClick={() => setActive(false)}
          >
            <X size={18} />
          </button>
          <small role="status">{recording ? t.timuVoiceRecording : t.timuVoiceWaiting}</small>
        </>
      ) : (
        <button
          type="button"
          className="timu-emoji-trigger"
          disabled={disabled}
          aria-label={t.timuVoiceStart}
          title={t.timuVoiceStart}
          onClick={() => {
            setError(false);
            if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
              setError(true);
            } else {
              setActive(true);
            }
          }}
        >
          <Mic size={18} />
        </button>
      )}
      {error && <small role="alert">{t.timuVoiceError}</small>}
    </>
  );
}
