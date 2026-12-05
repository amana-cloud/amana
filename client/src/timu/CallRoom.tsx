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
import { PhoneOff, UserRound } from 'lucide-react';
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
    if (userInitiated) {
      setError(null);
    }
  }, []);
  return (
    <section className="timu-call" aria-label={session.title}>
      <LiveKitRoom
        serverUrl={session.url}
        token={session.token}
        audio
        video={false}
        onConnected={() => setError((current) => (current === 'connection' ? null : current))}
        onDisconnected={(reason) => {
          if (reason === DisconnectReason.ROOM_DELETED || reason === DisconnectReason.DUPLICATE_IDENTITY) {
            leave();
          } else {
            setError('connection');
          }
        }}
        onMediaDeviceFailure={deviceFailed}
        onError={handleError}
      >
        <Controls name={name} deviceFailed={deviceFailed} deviceChanged={deviceChanged} leave={leave} error={error} />
        <RoomAudioRenderer />
        <StartAudio label={t.timuStartAudio} />
      </LiveKitRoom>
    </section>
  );
}

interface ControlsProps extends Pick<Props, 'name' | 'leave'> {
  error: 'device' | 'connection' | null;
  deviceFailed: () => void;
  deviceChanged: (enabled: boolean, userInitiated: boolean) => void;
}

function Controls({ name, deviceFailed, deviceChanged, leave, error }: ControlsProps) {
  const { t } = useI18n();
  const participants = useParticipants();
  const videos = useTracks([Track.Source.Camera]);
  const connected = useConnectionState() === ConnectionState.Connected;
  return (
    <>
      <div className="timu-call-bar">
        {error === 'connection' ? (
          <p role="alert">{t.timuMediaFailed}</p>
        ) : (
          <strong role="status">
            {connected
              ? participants.length === 1
                ? t.timuWaiting
                : t.timuInCall(participants.length)
              : t.timuConnecting}
          </strong>
        )}
        <div className="timu-call-actions">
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
          <button type="button" className="timu-hangup" onClick={leave}>
            <PhoneOff size={16} aria-hidden="true" />
            {t.timuHangUp}
          </button>
        </div>
      </div>
      {error === 'device' && <p role="alert">{t.timuDeviceFailed}</p>}
      {connected && (
        <ul className={participants.length === 1 ? 'sr-only' : 'timu-call-people'}>
          {participants.map((p) => (
            <li key={p.identity} className={p.isSpeaking ? 'timu-speaking' : undefined}>
              <UserRound size={16} aria-hidden="true" />
              {name(p.identity)}
            </li>
          ))}
        </ul>
      )}
      <div className="timu-call-video">
        {videos.map((track) => (
          <VideoTrack key={track.publication.trackSid} trackRef={track} aria-label={name(track.participant.identity)} />
        ))}
      </div>
    </>
  );
}
