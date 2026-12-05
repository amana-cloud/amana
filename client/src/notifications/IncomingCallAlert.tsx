import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import type { IncomingCall, TimuApi } from '../timu/api';

function useRingtone(call?: IncomingCall) {
  const audio = useRef<AudioContext | null>(null);
  useEffect(() => {
    if (!window.AudioContext) {
      return;
    }
    // Browsers allow a tab to play audio after a user gesture.
    const unlock = () => {
      audio.current ??= new AudioContext();
      const ctx = audio.current;
      if (ctx.state === 'suspended') {
        void ctx.resume().catch(() => {});
      }
    };
    window.addEventListener('pointerdown', unlock, true);
    window.addEventListener('keydown', unlock, true);
    return () => {
      window.removeEventListener('pointerdown', unlock, true);
      window.removeEventListener('keydown', unlock, true);
      void audio.current?.close();
      audio.current = null;
    };
  }, []);
  const id = call?.id;
  const expires = call?.expires_at_ms;
  useEffect(() => {
    if (!id || !expires || !window.AudioContext) {
      return;
    }
    audio.current ??= new AudioContext();
    const ctx = audio.current;
    const gain = ctx.createGain();
    gain.connect(ctx.destination);
    const ring = () => {
      if (ctx.state !== 'running' || Date.now() >= expires) {
        return;
      }
      const start = ctx.currentTime;
      gain.gain.setValueAtTime(0, start);
      for (const [offset, hz] of [
        [0, 440],
        [0.26, 550],
      ]) {
        const tone = ctx.createOscillator();
        tone.frequency.value = hz;
        tone.connect(gain);
        gain.gain.linearRampToValueAtTime(0.13, start + offset + 0.02);
        gain.gain.linearRampToValueAtTime(0, start + offset + 0.22);
        tone.start(start + offset);
        tone.stop(start + offset + 0.23);
      }
    };
    ring();
    const interval = window.setInterval(ring, 1800);
    return () => {
      clearInterval(interval);
      gain.disconnect();
    };
  }, [id, expires]);
}

export function IncomingCallAlert({
  calls,
  names,
  api,
  open,
  notify,
}: {
  calls: IncomingCall[];
  names: Map<string, string>;
  api: TimuApi;
  open: (id: string, thread: undefined, callId: string) => void;
  notify: boolean;
}) {
  const { t } = useI18n();
  const [hidden, setHidden] = useState<string[]>([]);
  const call = calls.find((c) => !hidden.includes(c.id) && c.expires_at_ms > Date.now());
  useRingtone(call);
  const id = call?.id;
  const expires = call?.expires_at_ms;
  useEffect(() => {
    setHidden((previous) => previous.filter((key) => calls.some((c) => c.id === key)));
  }, [calls]);
  useEffect(() => {
    if (!id || !expires) {
      return;
    }
    const timer = window.setTimeout(
      () => setHidden((previous) => [...previous, id]),
      Math.max(0, expires - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [id, expires]);
  const caller = call && names.get(call.caller);
  const title = caller ? `${t.timuCallFrom} ${caller}` : t.timuIncoming;
  const respond = (view: boolean) => {
    if (!call) {
      return;
    }
    setHidden((previous) => [...previous, call.id]);
    if (view) {
      open(call.conversation_id, undefined, call.id);
    } else {
      void api.dismissCall(call.id).catch(() => {});
    }
  };
  const latest = useRef(respond);
  latest.current = respond;
  useEffect(() => {
    if (!id || !notify || document.hasFocus() || !('Notification' in window) || Notification.permission !== 'granted') {
      return;
    }
    let notice: Notification;
    try {
      notice = new Notification(title, { tag: `amana:call:${id}` });
    } catch {
      return;
    }
    notice.onclick = () => {
      window.focus();
      latest.current(true);
    };
    return () => notice.close();
  }, [id, notify, title]);
  if (!call) {
    return null;
  }
  return (
    <aside
      aria-label={t.timuIncoming}
      className="border-line bg-canvas fixed top-4 right-4 z-50 rounded-lg border p-4 shadow-lg"
    >
      <strong role="status">{title}</strong>
      <div className="mt-2 flex gap-4">
        <button
          type="button"
          className="rounded-full bg-green-700 px-4 py-2 font-semibold text-white"
          onClick={() => respond(true)}
        >
          {t.timuViewCall}
        </button>
        <button type="button" onClick={() => respond(false)}>
          {t.timuDismissCall}
        </button>
      </div>
    </aside>
  );
}
