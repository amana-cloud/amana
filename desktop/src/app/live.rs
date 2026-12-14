//! Timu's changes, kept coming while something listens: the event stream,
//! opened again whenever it ends, and a slower reading again of what it
//! might have missed. Both run on threads of their own, once for an
//! instance however many listen; each listener awaits what they find.

use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use amana_desktop::core::events::Event;
use futures_channel::mpsc::{UnboundedReceiver, UnboundedSender, unbounded};

use super::chat::{Chat, ChatFailure};

/// What the screen hears.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Change {
    /// Something changed in Timu.
    Event(Event),
    /// A while passed: the list and the unread counts are read again, should
    /// the stream have missed something without knowing it.
    Fallback,
    /// The session is over: the person signs in again.
    SessionOver,
    /// Keys came to this computer, or it was verified: encrypted messages may read now.
    Keys,
    /// This computer's device stopped: encrypted conversations are no longer read nor written here.
    DeviceGone,
}

/// How often the list and the unread counts are read again without being
/// told of a change, as the web client does.
const FALLBACK: Duration = Duration::from_secs(60);
/// The longest wait before opening the stream again after failures.
const MOST_DELAY: Duration = Duration::from_secs(60);

/// An instance's changes, heard once and told to each of its listeners:
/// its screen, its badge in the rail, its notifications.
#[derive(Clone)]
pub struct Hub {
    chat: Arc<dyn Chat>,
    listeners: Arc<Mutex<Listeners>>,
}

#[derive(Default)]
struct Listeners {
    senders: Vec<UnboundedSender<Change>>,
    /// Which hearing runs, if one does: threads of an earlier one stop.
    running: Option<u64>,
    runs: u64,
}

impl Hub {
    pub fn new(chat: Arc<dyn Chat>) -> Self {
        Self { chat, listeners: Arc::default() }
    }

    /// Tells whoever listens that keys came, or that this computer's encryption changed.
    pub fn keys(&self) {
        self.tell_all(Change::Keys);
    }

    /// Tells whoever listens that the session is over, as this computer's device found.
    pub fn session_over(&self) {
        self.tell_all(Change::SessionOver);
    }

    /// Tells whoever listens that this computer's device stopped.
    pub fn device_gone(&self) {
        self.tell_all(Change::DeviceGone);
    }

    fn tell_all(&self, change: Change) {
        let mut listeners = self.listeners.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        listeners.senders.retain(|sender| sender.unbounded_send(change.clone()).is_ok());
    }

    /// Starts hearing the instance's changes, if nothing does yet. A
    /// listener coming once the stream is open hears a `Resync` first:
    /// what changed before was never told to it. The threads stop once
    /// every receiver is dropped, at their next change or tick.
    pub fn listen(&self) -> UnboundedReceiver<Change> {
        let (sender, receiver) = unbounded();
        let mut listeners = self.listeners.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if listeners.running.is_some() {
            let _ = sender.unbounded_send(Change::Event(Event::Resync));
            listeners.senders.push(sender);
            return receiver;
        }
        listeners.senders.push(sender);
        listeners.runs += 1;
        let run = listeners.runs;
        listeners.running = Some(run);
        drop(listeners);
        let (chat, stream, ticks) = (self.chat.clone(), self.listeners.clone(), self.listeners.clone());
        std::thread::spawn(move || {
            keep_listening(chat.as_ref(), &|change| tell(&stream, run, change), &|| heard(&stream, run));
        });
        std::thread::spawn(move || {
            loop {
                std::thread::sleep(FALLBACK);
                if !tell(&ticks, run, Change::Fallback) {
                    return;
                }
            }
        });
        receiver
    }
}

impl PartialEq for Hub {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.listeners, &other.listeners)
    }
}

/// Tells `change` to the listeners of `run`; false once that hearing is
/// over: no one listens any more, or the session is over.
fn tell(listeners: &Mutex<Listeners>, run: u64, change: Change) -> bool {
    let mut listeners = listeners.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if listeners.running != Some(run) {
        return false;
    }
    let over = change == Change::SessionOver;
    listeners.senders.retain(|sender| sender.unbounded_send(change.clone()).is_ok());
    if over || listeners.senders.is_empty() {
        listeners.running = None;
        return false;
    }
    true
}

/// Whether someone still listens to `run`.
fn heard(listeners: &Mutex<Listeners>, run: u64) -> bool {
    let mut listeners = listeners.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    listeners.senders.retain(|sender| !sender.is_closed());
    if listeners.senders.is_empty() && listeners.running == Some(run) {
        listeners.running = None;
    }
    listeners.running == Some(run)
}

/// Opens the stream again each time it ends: at once when the server ended
/// it, later after each failure in a row; while someone listens.
fn keep_listening(chat: &dyn Chat, tell: &dyn Fn(Change) -> bool, heard: &dyn Fn() -> bool) {
    let mut failures = 0;
    while heard() {
        let mut heard = false;
        let mut listened = true;
        let ended = chat.listen(&mut |event| {
            heard = true;
            listened = tell(Change::Event(event));
            listened
        });
        if !listened {
            return;
        }
        match ended {
            Err(ChatFailure::SessionOver) => {
                tell(Change::SessionOver);
                return;
            }
            // Open, even for a while: the next try comes at once.
            _ if heard => failures = 0,
            _ => failures += 1,
        }
        std::thread::sleep(delay(failures) + jitter());
    }
}

/// A second after a first failure, doubling up to a minute.
fn delay(failures: u32) -> Duration {
    match failures {
        0 => Duration::ZERO,
        n => Duration::from_secs(1 << (n - 1).min(6)).min(MOST_DELAY),
    }
}

/// Up to a second more, so that clients cut off together do not all come
/// back together.
fn jitter() -> Duration {
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().subsec_nanos();
    Duration::from_millis(u64::from(nanos % 1000))
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::delay;

    #[test]
    fn waits_longer_after_each_failure_up_to_a_minute() {
        let seconds = |failures| delay(failures).as_secs();
        assert_eq!([0, 1, 2, 3, 4, 5, 6, 7, 20].map(seconds), [0, 1, 2, 4, 8, 16, 32, 60, 60]);
        assert_eq!(delay(0), Duration::ZERO);
    }
}
