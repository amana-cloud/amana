//! The microphone, for voice messages: the system's default input, which
//! tests replace.

use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;

use amana_desktop::core::voice;
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, SampleFormat, SizedSample};

/// What records the person's voice.
pub trait Microphone: Send + Sync + 'static {
    /// Starts recording, once the microphone is open. Blocks.
    fn start(&self) -> Result<Box<dyn Recording>, ()>;
}

/// A recording under way.
pub trait Recording: Send {
    /// Stops it: what was heard, mono at 48 kHz. Blocks.
    fn stop(self: Box<Self>) -> Vec<f32>;
}

/// The system's default input device.
pub struct SystemMicrophone;

impl Microphone for SystemMicrophone {
    fn start(&self) -> Result<Box<dyn Recording>, ()> {
        let (started, starts) = mpsc::channel();
        let (stop, stops) = mpsc::channel::<()>();
        let heard = Arc::new(Mutex::new(Vec::<f32>::new()));
        let samples = heard.clone();
        // The stream lives on a thread of its own: some systems' streams cannot move between threads.
        let thread = std::thread::spawn(move || {
            let stream = match open(samples) {
                Ok((stream, channels, rate)) => {
                    let _ = started.send(Ok((channels, rate)));
                    stream
                }
                Err(error) => {
                    log::warn!("microphone: {error}");
                    let _ = started.send(Err(()));
                    return;
                }
            };
            // Until stopped, or dropped.
            let _ = stops.recv();
            drop(stream);
        });
        let (channels, rate) = starts.recv().map_err(|_| ())??;
        Ok(Box::new(SystemRecording { stop, thread, heard, channels, rate }))
    }
}

/// Opens the default input and keeps what it hears in `heard`, interleaved,
/// as floats: the stream, and its channels and rate.
fn open(heard: Arc<Mutex<Vec<f32>>>) -> Result<(cpal::Stream, u16, u32), String> {
    let device = cpal::default_host().default_input_device().ok_or("no input device")?;
    let supported = device.default_input_config().map_err(|error| error.to_string())?;
    let config = supported.config();
    let stream = match supported.sample_format() {
        SampleFormat::F32 => build::<f32>(&device, &config, heard),
        SampleFormat::I16 => build::<i16>(&device, &config, heard),
        SampleFormat::I32 => build::<i32>(&device, &config, heard),
        SampleFormat::U16 => build::<u16>(&device, &config, heard),
        SampleFormat::U8 => build::<u8>(&device, &config, heard),
        format => return Err(format!("unsupported sample format {format}")),
    }?;
    stream.play().map_err(|error| error.to_string())?;
    Ok((stream, config.channels, config.sample_rate))
}

fn build<T>(
    device: &cpal::Device,
    config: &cpal::StreamConfig,
    heard: Arc<Mutex<Vec<f32>>>,
) -> Result<cpal::Stream, String>
where
    T: SizedSample,
    f32: FromSample<T>,
{
    device
        .build_input_stream::<T, _, _>(
            *config,
            move |data: &[T], _: &cpal::InputCallbackInfo| {
                if let Ok(mut heard) = heard.lock() {
                    heard.extend(data.iter().map(|sample| sample.to_sample::<f32>()));
                }
            },
            |error| log::warn!("microphone: {error}"),
            None,
        )
        .map_err(|error| error.to_string())
}

struct SystemRecording {
    stop: mpsc::Sender<()>,
    thread: JoinHandle<()>,
    heard: Arc<Mutex<Vec<f32>>>,
    channels: u16,
    rate: u32,
}

impl Recording for SystemRecording {
    fn stop(self: Box<Self>) -> Vec<f32> {
        let _ = self.stop.send(());
        let _ = self.thread.join();
        let heard = std::mem::take(&mut *self.heard.lock().unwrap_or_else(|poisoned| poisoned.into_inner()));
        voice::to_mono_48k(&heard, self.channels, self.rate)
    }
}
