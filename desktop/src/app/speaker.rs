//! The speaker, for voice messages: the system's default output, which tests
//! replace.

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, mpsc};

use amana_desktop::core::voice;
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, SampleFormat, SizedSample};

/// What plays sound.
pub trait Speaker: Send + Sync + 'static {
    /// Starts playing mono samples at 48 kHz. Blocks until the output is open.
    fn play(&self, samples: Vec<f32>) -> Result<Box<dyn Playing>, ()>;
}

/// Sound being played.
pub trait Playing: Send {
    /// Whether it played to its end.
    fn done(&self) -> bool;
    /// Stops it, if it still plays.
    fn stop(self: Box<Self>);
}

/// The system's default output device.
pub struct SystemSpeaker;

impl Speaker for SystemSpeaker {
    fn play(&self, samples: Vec<f32>) -> Result<Box<dyn Playing>, ()> {
        let (started, starts) = mpsc::channel();
        let (stop, stops) = mpsc::channel::<()>();
        let done = Arc::new(AtomicBool::new(false));
        let finished = done.clone();
        // The stream lives on a thread of its own: some systems' streams cannot move between threads.
        std::thread::spawn(move || {
            let stream = match open(samples, finished) {
                Ok(stream) => {
                    let _ = started.send(Ok(()));
                    stream
                }
                Err(error) => {
                    log::warn!("speaker: {error}");
                    let _ = started.send(Err(()));
                    return;
                }
            };
            // Until stopped, or the sound is over and the handle dropped.
            let _ = stops.recv();
            drop(stream);
        });
        starts.recv().map_err(|_| ())??;
        Ok(Box::new(SystemPlaying { stop, done }))
    }
}

/// Opens the default output and plays `samples` there, resampled to its
/// rate, on each of its channels; `done` once they are all played.
fn open(samples: Vec<f32>, done: Arc<AtomicBool>) -> Result<cpal::Stream, String> {
    let device = cpal::default_host().default_output_device().ok_or("no output device")?;
    let supported = device.default_output_config().map_err(|error| error.to_string())?;
    let config = supported.config();
    let samples = Arc::new(voice::resample(&samples, voice::RATE, config.sample_rate));
    let stream = match supported.sample_format() {
        SampleFormat::F32 => build::<f32>(&device, &config, samples, done),
        SampleFormat::I16 => build::<i16>(&device, &config, samples, done),
        SampleFormat::I32 => build::<i32>(&device, &config, samples, done),
        SampleFormat::U16 => build::<u16>(&device, &config, samples, done),
        SampleFormat::U8 => build::<u8>(&device, &config, samples, done),
        format => return Err(format!("unsupported sample format {format}")),
    }?;
    stream.play().map_err(|error| error.to_string())?;
    Ok(stream)
}

fn build<T>(
    device: &cpal::Device,
    config: &cpal::StreamConfig,
    samples: Arc<Vec<f32>>,
    done: Arc<AtomicBool>,
) -> Result<cpal::Stream, String>
where
    T: SizedSample + FromSample<f32>,
{
    let channels = usize::from(config.channels.max(1));
    let position = AtomicUsize::new(0);
    device
        .build_output_stream::<T, _, _>(
            *config,
            move |data: &mut [T], _: &cpal::OutputCallbackInfo| {
                let mut at = position.load(Ordering::Relaxed);
                for frame in data.chunks_mut(channels) {
                    let sample = samples.get(at).copied().unwrap_or(0.0);
                    frame.fill(T::from_sample(sample));
                    at += 1;
                }
                position.store(at, Ordering::Relaxed);
                if at >= samples.len() {
                    done.store(true, Ordering::Relaxed);
                }
            },
            |error| log::warn!("speaker: {error}"),
            None,
        )
        .map_err(|error| error.to_string())
}

struct SystemPlaying {
    stop: mpsc::Sender<()>,
    done: Arc<AtomicBool>,
}

impl Playing for SystemPlaying {
    fn done(&self) -> bool {
        self.done.load(Ordering::Relaxed)
    }

    fn stop(self: Box<Self>) {
        let _ = self.stop.send(());
    }
}

impl Drop for SystemPlaying {
    fn drop(&mut self) {
        let _ = self.stop.send(());
    }
}
