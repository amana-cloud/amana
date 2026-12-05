import type {
  LocalVideoTrack,
  Participant,
  RemoteVideoTrack,
  Room,
  RoomOptions,
  Track,
  TrackPublication,
} from 'livekit-client';
import type { StyleProp, ViewStyle } from 'react-native';
import { inExpoGo } from '../../shared/expoGo';

/**
 * Calls on Android and iOS: LiveKit's native WebRTC module. Expo Go does not carry it, so there it is
 * never loaded and calls say they need the installed app; everything else of Timu works the same.
 * The module is loaded when the first call starts, not when the app does.
 */
export const callsSupported = !inExpoGo;

type Native = typeof import('@livekit/react-native');
let native: Native | null = null;
function nativeModule(): Native {
  if (!native) {
    // Required here, not imported: Expo Go would fail on the native module as the app starts.
    native = require('@livekit/react-native') as Native;
    native.registerGlobals();
  }
  return native;
}

/** LiveKit's client, once the native module and its WebRTC are set up. */
export function livekit(): typeof import('livekit-client') {
  nativeModule();
  return require('livekit-client') as typeof import('livekit-client');
}

/** A room to join. */
export function newRoom(options?: RoomOptions): Room {
  return new (livekit().Room)(options);
}

/** The phone's audio set up for a call (earpiece, echo cancellation), and given back after. */
export async function startAudio() {
  await nativeModule().AudioSession.startAudioSession();
}
export async function stopAudio() {
  await nativeModule().AudioSession.stopAudioSession();
}

/** Sound through the loudspeaker, or the earpiece. */
export async function routeToSpeaker(on: boolean) {
  const { AudioSession } = nativeModule();
  const outputs = await AudioSession.getAudioOutputs();
  const wanted = on ? 'speaker' : 'earpiece';
  if (outputs.includes(wanted)) {
    await AudioSession.selectAudioOutput(wanted);
  }
}
export const speakerChoice = true;

/** Others' sound plays by itself on the phone: nothing to attach. */
export function playAudio(_track: Track): () => void {
  return () => undefined;
}

/** A participant's camera. */
export function VideoView({
  track,
  participant,
  publication,
  mirror,
  style,
}: {
  track: LocalVideoTrack | RemoteVideoTrack;
  participant: Participant;
  publication: TrackPublication;
  mirror?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const { VideoTrack } = nativeModule();
  return (
    <VideoTrack
      trackRef={{ participant, publication, source: track.source }}
      mirror={mirror}
      objectFit="cover"
      style={style as ViewStyle}
    />
  );
}
