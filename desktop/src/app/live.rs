//! Timu's changes, kept coming while the screen is open: the event stream,
//! opened again whenever it ends, and a slower reading again of what it
//! might have missed. Both run on threads of their own; the screen awaits
//! what they find.

use std::sync::Arc;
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
}

/// How often the list and the unread counts are read again without being
/// told of a change, as the web client does.
const FALLBACK: Duration = Duration::from_secs(60);
/// The longest wait before opening the stream again after failures.
const MOST_DELAY: Duration = Duration::from_secs(60);

/// Starts hearing Timu's changes. The threads stop once the receiver is
/// dropped, at their next change or tick.
pub fn listen(chat: Arc<dyn Chat>) -> UnboundedReceiver<Change> {
    let (sender, receiver) = unbounded();
    let stream = sender.clone();
    std::thread::spawn(move || keep_listening(chat.as_ref(), &stream));
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(FALLBACK);
            if sender.unbounded_send(Change::Fallback).is_err() {
                return;
            }
        }
    });
    receiver
}

/// Opens the stream again each time it ends: at once when the server ended
/// it, later after each failure in a row.
fn keep_listening(chat: &dyn Chat, sender: &UnboundedSender<Change>) {
    let mut failures = 0;
    while !sender.is_closed() {
        let mut heard = false;
        let ended = chat.listen(&mut |event| {
            heard = true;
            sender.unbounded_send(Change::Event(event)).is_ok()
        });
        match ended {
            Err(ChatFailure::SessionOver) => {
                let _ = sender.unbounded_send(Change::SessionOver);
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
