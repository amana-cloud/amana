//! Voice messages, as the web client records them: speech in Opus at
//! 24 kbit/s, in an Ogg file (RFC 7845), mono at 48 kHz.

use ogg::writing::{PacketWriteEndInfo, PacketWriter};
use opus::{Application, Bitrate, Channels, Encoder};

/// The rate Opus encodes at, in samples a second.
pub const RATE: u32 = 48_000;
/// 20 ms of sound, the length of each Opus packet.
const FRAME: usize = RATE as usize / 50;
const BITRATE: i32 = 24_000;
/// The Ogg stream's serial number: the file holds one stream.
const SERIAL: u32 = 0x0a3a_7a01;

/// Interleaved samples of `channels` at `rate`, mixed down to mono and
/// resampled to 48 kHz, linearly: enough for speech.
pub fn to_mono_48k(samples: &[f32], channels: u16, rate: u32) -> Vec<f32> {
    let channels = usize::from(channels.max(1));
    let mono: Vec<f32> = samples.chunks(channels).map(|frame| frame.iter().sum::<f32>() / frame.len() as f32).collect();
    if rate == RATE || mono.is_empty() || rate == 0 {
        return mono;
    }
    let length = (mono.len() as u64 * u64::from(RATE) / u64::from(rate)) as usize;
    let step = f64::from(rate) / f64::from(RATE);
    (0..length)
        .map(|index| {
            let position = index as f64 * step;
            let before = position.floor() as usize;
            let after = (before + 1).min(mono.len() - 1);
            let weight = (position - before as f64) as f32;
            mono[before] * (1.0 - weight) + mono[after] * weight
        })
        .collect()
}

/// Mono samples at 48 kHz as an Ogg Opus file.
pub fn encode(samples: &[f32]) -> Result<Vec<u8>, opus::Error> {
    let mut encoder = Encoder::new(RATE, Channels::Mono, Application::Voip)?;
    encoder.set_bitrate(Bitrate::Bits(BITRATE))?;
    // The samples the decoder drops at the start: the encoder's delay.
    let pre_skip = u16::try_from(encoder.get_lookahead()?).unwrap_or(0);

    let mut writer = PacketWriter::new(Vec::new());
    let page = PacketWriteEndInfo::EndPage;
    // Each header packet on a page of its own, at position 0.
    write(&mut writer, head(pre_skip), page, 0);
    write(&mut writer, tags(), page, 0);

    // Enough frames for the sound to come out past the encoder's delay, the
    // last padded with silence; each position counts the samples decoded so
    // far, delay included, and the last says where the sound ends.
    let frames = (samples.len() + usize::from(pre_skip)).div_ceil(FRAME).max(1);
    let mut packet = vec![0; 4000];
    for index in 0..frames {
        let start = index * FRAME;
        let mut frame = samples[start.min(samples.len())..(start + FRAME).min(samples.len())].to_vec();
        frame.resize(FRAME, 0.0);
        let length = encoder.encode_float(&frame, &mut packet)?;
        let last = index + 1 == frames;
        let position = if last { u64::from(pre_skip) + samples.len() as u64 } else { (start + FRAME) as u64 };
        let end = if last { PacketWriteEndInfo::EndStream } else { PacketWriteEndInfo::NormalPacket };
        write(&mut writer, packet[..length].to_vec(), end, position);
    }
    Ok(writer.into_inner())
}

/// Writes to a `Vec`, which does not fail.
fn write(writer: &mut PacketWriter<'_, Vec<u8>>, packet: Vec<u8>, end: PacketWriteEndInfo, position: u64) {
    writer.write_packet(packet, SERIAL, end, position).expect("writing to memory");
}

/// The identification header (RFC 7845, 5.1): one channel, no mapping.
fn head(pre_skip: u16) -> Vec<u8> {
    let mut head = b"OpusHead".to_vec();
    head.push(1);
    head.push(1);
    head.extend_from_slice(&pre_skip.to_le_bytes());
    head.extend_from_slice(&RATE.to_le_bytes());
    head.extend_from_slice(&0_i16.to_le_bytes());
    head.push(0);
    head
}

/// The comment header (RFC 7845, 5.2): who encoded, no comments.
fn tags() -> Vec<u8> {
    let vendor = b"Amana desktop";
    let mut tags = b"OpusTags".to_vec();
    tags.extend_from_slice(&(vendor.len() as u32).to_le_bytes());
    tags.extend_from_slice(vendor);
    tags.extend_from_slice(&0_u32.to_le_bytes());
    tags
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use ogg::reading::PacketReader;
    use opus::{Channels, Decoder};

    use super::{RATE, encode, to_mono_48k};

    /// One second of a 440 Hz tone at 48 kHz.
    fn tone(seconds: f32) -> Vec<f32> {
        (0..(RATE as f32 * seconds) as usize)
            .map(|n| (n as f32 * 440.0 * std::f32::consts::TAU / RATE as f32).sin() * 0.5)
            .collect()
    }

    #[test]
    fn mixes_down_and_resamples_to_48k() {
        // Stereo at 24 kHz: twice as many samples once resampled, the channels averaged.
        let stereo: Vec<f32> = (0..100).flat_map(|_| [1.0, 0.0]).collect();
        let mono = to_mono_48k(&stereo, 2, 24_000);
        assert_eq!(mono.len(), 200);
        assert!(mono.iter().all(|sample| (sample - 0.5).abs() < 1e-6));
        assert_eq!(to_mono_48k(&[0.25, 0.75], 1, RATE), [0.25, 0.75]);
        assert_eq!(to_mono_48k(&[0.0; 441], 1, 44_100).len(), 480);
    }

    #[test]
    fn writes_an_ogg_opus_file_a_decoder_reads_back() {
        let samples = tone(1.01);
        let file = encode(&samples).unwrap();
        assert_eq!(&file[..4], b"OggS");
        let mut reader = PacketReader::new(Cursor::new(file));
        let head = reader.read_packet_expected().unwrap();
        assert_eq!(&head.data[..8], b"OpusHead");
        assert_eq!((head.data[8], head.data[9]), (1, 1), "version 1, mono");
        let pre_skip = u16::from_le_bytes([head.data[10], head.data[11]]);
        assert_eq!(u32::from_le_bytes(head.data[12..16].try_into().unwrap()), RATE);
        let tags = reader.read_packet_expected().unwrap();
        assert_eq!(&tags.data[..8], b"OpusTags");

        let mut decoder = Decoder::new(RATE, Channels::Mono).unwrap();
        let mut decoded = 0;
        let mut last = None;
        while let Some(packet) = reader.read_packet().unwrap() {
            let mut output = vec![0.0; 5760];
            decoded += decoder.decode_float(&packet.data, &mut output, false).unwrap();
            last = Some((packet.absgp_page(), packet.last_in_stream()));
        }
        // 51 packets of 20 ms, the last ending where the sound does.
        assert_eq!(decoded, 51 * 960);
        assert_eq!(last, Some((u64::from(pre_skip) + samples.len() as u64, true)));
    }

    #[test]
    fn keeps_the_end_of_a_recording_that_ends_on_a_frame() {
        // 1.5 s: 75 frames exactly, the encoder's delay past them.
        let samples = tone(1.5);
        let mut reader = PacketReader::new(Cursor::new(encode(&samples).unwrap()));
        let head = reader.read_packet_expected().unwrap();
        let pre_skip = usize::from(u16::from_le_bytes([head.data[10], head.data[11]]));
        reader.read_packet_expected().unwrap();
        let mut decoder = Decoder::new(RATE, Channels::Mono).unwrap();
        let mut decoded = 0;
        while let Some(packet) = reader.read_packet().unwrap() {
            decoded += decoder.decode_float(&packet.data, &mut vec![0.0; 5760], false).unwrap();
        }
        assert!(decoded >= pre_skip + samples.len(), "{decoded} samples for {} and {pre_skip}", samples.len());
    }

    #[test]
    fn encodes_an_empty_recording_as_a_silent_frame() {
        let file = encode(&[]).unwrap();
        let mut reader = PacketReader::new(Cursor::new(file));
        reader.read_packet_expected().unwrap();
        reader.read_packet_expected().unwrap();
        assert!(reader.read_packet_expected().unwrap().last_in_stream());
    }
}
