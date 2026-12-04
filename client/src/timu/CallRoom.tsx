import {
  LiveKitRoom,
  RoomAudioRenderer,
  StartAudio,
  TrackToggle,
  useConnectionState,
  useParticipants,
  useTracks,
  VideoTrack,
} from '@livekit/components-react';
import { ConnectionState, DisconnectReason, Track } from 'livekit-client';
import { useCallback, useState } from 'react';
import { useI18n } from '../i18n';
import type { Admission } from './api';

interface Props {
  session: Admission & { title: string };
  name: (identity: string) => string;
  leave: () => void;
}

export default function CallRoom({ session, name, leave }: Props) {
  const { t } = useI18n();
  const [error, setError] = useState<'device' | 'connection' | null>(null);
  const handleError = useCallback((err: Error) => {
    setError(err instanceof DOMException ? 'device' : 'connection');
  }, []);
  const deviceFailed = useCallback(() => setError('device'), []);
  const deviceChanged = useCallback((_enabled: boolean, userInitiated: boolean) => {
    if (userInitiated) setError(null);
  }, []);
  return (
    <section className="timu-call" aria-label={session.title}>
      <strong>{session.title}</strong>
      <LiveKitRoom
        serverUrl={session.url}
        token={session.token}
        audio
        video={false}
        onConnected={() => setError((current) => (current === 'connection' ? null : current))}
        onDisconnected={(reason) => {
          if (reason === DisconnectReason.ROOM_DELETED || reason === DisconnectReason.DUPLICATE_IDENTITY) leave();
          else setError('connection');
        }}
        onMediaDeviceFailure={deviceFailed}
        onError={handleError}
      >
        {error !== 'connection' && <Controls name={name} deviceFailed={deviceFailed} deviceChanged={deviceChanged} />}
        <RoomAudioRenderer />
        <StartAudio label={t.timuStartAudio} />
      </LiveKitRoom>
      {error && <p role="alert">{error === 'device' ? t.timuDeviceFailed : t.timuCallFailed}</p>}
      <button type="button" onClick={leave}>
        {t.timuHangUp}
      </button>
    </section>
  );
}

interface ControlsProps extends Pick<Props, 'name'> {
  deviceFailed: () => void;
  deviceChanged: (enabled: boolean, userInitiated: boolean) => void;
}

function Controls({ name, deviceFailed, deviceChanged }: ControlsProps) {
  const { t } = useI18n();
  const participants = useParticipants();
  const videos = useTracks([Track.Source.Camera]);
  const connected = useConnectionState() === ConnectionState.Connected;
  return (
    <>
      {connected ? (
        <ul className="timu-call-people">
          {participants.map((p) => (
            <li key={p.identity}>{name(p.identity)}</li>
          ))}
        </ul>
      ) : (
        <p role="status">{t.timuConnecting}</p>
      )}
      <div className="timu-call-video">
        {videos.map((track) => (
          <VideoTrack key={track.publication.trackSid} trackRef={track} aria-label={name(track.participant.identity)} />
        ))}
      </div>
      {connected &&
        (
          [
            [Track.Source.Microphone, t.timuMic],
            [Track.Source.Camera, t.timuCamera],
          ] as const
        ).map(([source, label]) => (
          <TrackToggle key={source} source={source} onChange={deviceChanged} onDeviceError={deviceFailed}>
            {label}
          </TrackToggle>
        ))}
    </>
  );
}
