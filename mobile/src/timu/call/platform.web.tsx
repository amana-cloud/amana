import type {
  LocalVideoTrack,
  Participant,
  RemoteVideoTrack,
  Room,
  RoomOptions,
  Track,
  TrackPublication,
} from 'livekit-client';
import * as LiveKit from 'livekit-client';
import { createElement, useEffect, useRef } from 'react';
import { type StyleProp, StyleSheet, View, type ViewStyle } from 'react-native';

/** Calls in the browser: its own WebRTC, where the page may use the microphone (HTTPS or localhost). */
export const callsSupported =
  typeof window !== 'undefined' && 'RTCPeerConnection' in window && !!navigator.mediaDevices && window.isSecureContext;

export function livekit(): typeof import('livekit-client') {
  return LiveKit;
}

export function newRoom(options?: RoomOptions): Room {
  return new LiveKit.Room(options);
}

/** The browser handles its audio itself. */
export async function startAudio() {}
export async function stopAudio() {}
export async function routeToSpeaker(_on: boolean) {}
/** A browser has no earpiece to choose instead of the speaker. */
export const speakerChoice = false;

/** Others' sound, played by an element of its own until the track goes. */
export function playAudio(track: Track): () => void {
  const element = track.attach();
  element.style.display = 'none';
  document.body.appendChild(element);
  return () => {
    track.detach(element);
    element.remove();
  };
}

/** A participant's camera, in a video element. */
export function VideoView({
  track,
  mirror,
  style,
}: {
  track: LocalVideoTrack | RemoteVideoTrack;
  participant: Participant;
  publication: TrackPublication;
  mirror?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const ref = useRef<HTMLVideoElement | null>(null);
  useEffect(() => {
    const element = ref.current;
    if (!element) {
      return;
    }
    track.attach(element);
    return () => {
      track.detach(element);
    };
  }, [track]);
  return (
    <View style={[{ overflow: 'hidden' }, style]}>
      {createElement('video', {
        ref,
        autoPlay: true,
        playsInline: true,
        muted: true,
        style: {
          ...StyleSheet.flatten(StyleSheet.absoluteFill),
          width: '100%',
          height: '100%',
          objectFit: 'cover',
          transform: mirror ? 'scaleX(-1)' : undefined,
        },
      })}
    </View>
  );
}
