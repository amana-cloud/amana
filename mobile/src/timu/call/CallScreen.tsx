import type { LocalVideoTrack, Participant, RemoteVideoTrack, Room, TrackPublication } from 'livekit-client';
import { useEffect, useRef, useState } from 'react';
import { BackHandler, Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { t } from '../../i18n';
import { Avatar, Icon, type IconName } from '../../shared/ui';
import type { Admission } from '../timu';
import {
  livekit,
  newRoom,
  playAudio,
  routeToSpeaker,
  speakerChoice,
  startAudio,
  stopAudio,
  VideoView,
} from './platform';

const DARK = '#101317';

type Camera = { track: LocalVideoTrack | RemoteVideoTrack; participant: Participant; publication: TrackPublication };

/** Minutes and seconds since the call started: "04:12". */
const elapsed = (ms: number) => {
  const s = Math.floor(ms / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};

/**
 * A call, on the whole screen: the other person's camera, or their face while they have none; one's
 * own camera in a corner; how long it lasts; and the speaker, camera, microphone and hang-up below.
 */
export function CallScreen({
  admission,
  title,
  peer,
  video,
  nameOf,
  leave,
}: {
  admission: Admission;
  /** Whom the call is with, as the conversation is named. */
  title: string;
  /** The other person, for their face while their camera is off. */
  peer: { name: string; email: string };
  /** Started with the camera on. */
  video: boolean;
  nameOf: (identity: string) => string;
  leave: () => void;
}) {
  const room = useRef<Room | null>(null);
  // Bumped on whatever happens in the room: what is shown is read from it again.
  const [, setVersion] = useState(0);
  const [state, setState] = useState<'connecting' | 'connected' | 'failed'>('connecting');
  const [error, setError] = useState<'devices' | null>(null);
  const [speaker, setSpeaker] = useState(video);
  const [since, setSince] = useState<number | null>(null);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const lk = livekit();
    const r = newRoom({ adaptiveStream: true, dynacast: true });
    room.current = r;
    const bump = () => setVersion((v) => v + 1);
    const players = new Map<string, () => void>();
    r.on(lk.RoomEvent.TrackSubscribed, (track) => {
      if (track.kind === lk.Track.Kind.Audio) {
        players.set(track.sid ?? String(players.size), playAudio(track));
      }
      bump();
    });
    r.on(lk.RoomEvent.TrackUnsubscribed, (track) => {
      players.get(track.sid ?? '')?.();
      players.delete(track.sid ?? '');
      bump();
    });
    for (const event of [
      lk.RoomEvent.ParticipantConnected,
      lk.RoomEvent.ParticipantDisconnected,
      lk.RoomEvent.LocalTrackPublished,
      lk.RoomEvent.LocalTrackUnpublished,
      lk.RoomEvent.TrackMuted,
      lk.RoomEvent.TrackUnmuted,
      lk.RoomEvent.ActiveSpeakersChanged,
    ]) {
      r.on(event, bump);
    }
    let joined = false;
    r.on(lk.RoomEvent.ParticipantConnected, () => {
      joined = true;
      setSince((s) => s ?? Date.now());
    });
    // The others gone, once someone had joined: the call is over, as when they hang up a phone.
    r.on(lk.RoomEvent.ParticipantDisconnected, () => {
      if (joined && r.remoteParticipants.size === 0) {
        leave();
      }
    });
    r.on(lk.RoomEvent.Disconnected, (reason) => {
      // Closed for everyone, or opened elsewhere: the call is over here. Else it was lost.
      if (
        reason === lk.DisconnectReason.ROOM_DELETED ||
        reason === lk.DisconnectReason.DUPLICATE_IDENTITY ||
        reason === lk.DisconnectReason.CLIENT_INITIATED
      ) {
        leave();
      } else {
        setState('failed');
      }
    });
    let cancelled = false;
    (async () => {
      try {
        await startAudio();
        await r.connect(admission.url, admission.token);
        if (cancelled) {
          return;
        }
        setState('connected');
        if (r.remoteParticipants.size > 0) {
          joined = true;
          setSince(Date.now());
        }
        await routeToSpeaker(video).catch(() => undefined);
        try {
          await r.localParticipant.setMicrophoneEnabled(true);
          if (video) {
            await r.localParticipant.setCameraEnabled(true);
          }
        } catch {
          setError('devices');
        }
        bump();
      } catch {
        if (!cancelled) {
          setState('failed');
        }
      }
    })();
    return () => {
      cancelled = true;
      for (const stop of players.values()) {
        stop();
      }
      r.removeAllListeners();
      void r.disconnect();
      void stopAudio().catch(() => undefined);
    };
  }, [admission, video, leave]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => true);
    return () => sub.remove();
  }, []);

  const r = room.current;
  const lk = livekit();
  const cameraOf = (p: Participant | undefined): Camera | null => {
    const publication = p?.getTrackPublication(lk.Track.Source.Camera);
    const track = publication?.track;
    return p && publication && track && !publication.isMuted
      ? { track: track as LocalVideoTrack | RemoteVideoTrack, participant: p, publication }
      : null;
  };
  const others = r ? [...r.remoteParticipants.values()] : [];
  const theirs = others.map(cameraOf).find(Boolean) ?? null;
  const mine = cameraOf(r?.localParticipant);
  const micOn = r?.localParticipant.isMicrophoneEnabled ?? false;
  const cameraOn = r?.localParticipant.isCameraEnabled ?? false;

  const status =
    state === 'failed'
      ? t.callLost
      : state === 'connecting'
        ? t.callConnecting
        : others.length === 0
          ? t.callRinging
          : since
            ? elapsed(now - since)
            : '';

  const toggle = async (what: 'mic' | 'camera') => {
    if (!r) {
      return;
    }
    try {
      if (what === 'mic') {
        await r.localParticipant.setMicrophoneEnabled(!micOn);
      } else {
        await r.localParticipant.setCameraEnabled(!cameraOn);
      }
      setError(null);
    } catch {
      setError('devices');
    }
    setVersion((v) => v + 1);
  };

  return (
    <Modal visible animationType="slide" presentationStyle="fullScreen" onRequestClose={() => undefined}>
      <View style={styles.screen}>
        {theirs ? (
          <VideoView {...theirs} style={StyleSheet.absoluteFill} />
        ) : (
          <View style={styles.face}>
            <View style={{ transform: [{ scale: 2.4 }] }}>
              <Avatar name={peer.name} address={peer.email} />
            </View>
          </View>
        )}
        <View style={styles.top}>
          <Text numberOfLines={1} style={styles.title}>
            {title}
          </Text>
          <Text accessibilityLiveRegion="polite" style={styles.status}>
            {status}
          </Text>
          {others.length > 1 && (
            <Text numberOfLines={2} style={styles.status}>
              {others.map((p) => nameOf(p.identity)).join(', ')}
            </Text>
          )}
          {error === 'devices' && <Text style={[styles.status, { color: '#ffb4b4' }]}>{t.callDevices}</Text>}
        </View>
        {mine && <VideoView {...mine} mirror style={styles.self} />}
        <View style={styles.controls}>
          {speakerChoice && (
            <Control
              icon={speaker ? 'volume-2' : 'volume-1'}
              label={t.callSpeaker}
              on={speaker}
              onPress={() => {
                setSpeaker(!speaker);
                void routeToSpeaker(!speaker).catch(() => undefined);
              }}
            />
          )}
          <Control
            icon={cameraOn ? 'video' : 'video-off'}
            label={cameraOn ? t.callCameraOff : t.callCameraOn}
            on={cameraOn}
            disabled={state !== 'connected'}
            onPress={() => void toggle('camera')}
          />
          <Control
            icon={micOn ? 'mic' : 'mic-off'}
            label={micOn ? t.callMute : t.callUnmute}
            on={micOn}
            disabled={state !== 'connected'}
            onPress={() => void toggle('mic')}
          />
          <Control icon="phone-off" label={t.callHangUp} danger onPress={leave} />
        </View>
      </View>
    </Modal>
  );
}

function Control({
  icon,
  label,
  on,
  danger,
  disabled,
  onPress,
}: {
  icon: IconName;
  label: string;
  on?: boolean;
  danger?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled, ...(on !== undefined && { selected: on }) }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.control,
        on && { backgroundColor: '#ffffff' },
        danger && { backgroundColor: '#e5484d' },
        (pressed || disabled) && { opacity: 0.6 },
      ]}
    >
      <Icon name={icon} size={26} color={on ? DARK : '#fff'} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: DARK },
  face: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, alignItems: 'center', justifyContent: 'center' },
  top: { position: 'absolute', top: 48, left: 24, right: 24, alignItems: 'center', gap: 6 },
  title: { color: '#fff', fontSize: 26, fontWeight: '700', letterSpacing: -0.5 },
  status: { color: '#c9cdd4', fontSize: 15, textAlign: 'center', fontVariant: ['tabular-nums'] },
  self: {
    position: 'absolute',
    right: 16,
    bottom: 140,
    width: 110,
    height: 160,
    borderRadius: 16,
    borderWidth: 2,
    borderColor: '#ffffff55',
    backgroundColor: '#000',
  },
  controls: {
    position: 'absolute',
    left: 16,
    right: 16,
    bottom: 32,
    flexDirection: 'row',
    justifyContent: 'space-evenly',
    paddingVertical: 14,
    borderRadius: 32,
    backgroundColor: '#ffffff1f',
  },
  control: {
    width: 60,
    height: 60,
    borderRadius: 30,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#ffffff2e',
  },
});
