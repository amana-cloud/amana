//! Timu's changes as they happen: the server-sent events of `/timu/events`,
//! each carrying only identifiers, to read again through the API.

use std::io::{BufRead, BufReader, Read};

use serde::Deserialize;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Event {
    /// A message was sent; `parent` is its thread's first message for a reply.
    Message { conversation: String, message: String, parent: Option<String> },
    /// An emoji was put on a message or taken off.
    Reaction { conversation: String, message: String },
    /// A conversation was opened, joined, or its settings or members changed.
    Conversation { conversation: String },
    /// The active call started or ended.
    Call { conversation: String },
    /// The person read something on another device: a conversation, or
    /// their notifications.
    Read { conversation: Option<String> },
    /// Someone started or stopped typing, in the conversation or in the
    /// thread of `parent`.
    Typing { conversation: String, typer: String, active: bool, parent: Option<String> },
    /// Some events may have been missed: read everything again.
    Resync,
}

#[derive(Deserialize)]
struct Data {
    conversation_id: Option<String>,
    message_id: Option<String>,
    parent_id: Option<String>,
    typer: Option<String>,
    active: Option<bool>,
}

impl Event {
    /// The event of that name and data, if the app knows it.
    fn parse(name: &str, data: &str) -> Option<Self> {
        if name == "resync" {
            return Some(Self::Resync);
        }
        let data: Data = serde_json::from_str(data).ok()?;
        let conversation = data.conversation_id.clone();
        Some(match name {
            "message" => {
                Self::Message { conversation: conversation?, message: data.message_id?, parent: data.parent_id }
            }
            "reaction" => Self::Reaction { conversation: conversation?, message: data.message_id? },
            "conversation" => Self::Conversation { conversation: conversation? },
            "call" => Self::Call { conversation: conversation? },
            "read" => Self::Read { conversation },
            "typing" => Self::Typing {
                conversation: conversation?,
                typer: data.typer?,
                active: data.active?,
                parent: data.parent_id,
            },
            _ => return None,
        })
    }
}

/// Reads events from `stream` until it ends, giving each to `on_event`; stops
/// early when `on_event` returns false. An event the app does not know is
/// skipped. Returns how the stream ended.
pub fn read(stream: impl Read, mut on_event: impl FnMut(Event) -> bool) -> std::io::Result<()> {
    let mut name = String::new();
    let mut data = String::new();
    for line in BufReader::new(stream).lines() {
        let line = line?;
        if line.is_empty() {
            // A blank line ends an event.
            if !data.is_empty() || !name.is_empty() {
                let kind = if name.is_empty() { "message" } else { name.as_str() };
                if let Some(event) = Event::parse(kind, &data)
                    && !on_event(event)
                {
                    return Ok(());
                }
            }
            name.clear();
            data.clear();
        } else if line.starts_with(':') {
            // A comment, as the server sends to keep a quiet stream open.
        } else {
            let (field, value) = line.split_once(':').unwrap_or((&line, ""));
            let value = value.strip_prefix(' ').unwrap_or(value);
            match field {
                "event" => value.clone_into(&mut name),
                "data" => {
                    if !data.is_empty() {
                        data.push('\n');
                    }
                    data.push_str(value);
                }
                _ => {}
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{Event, read};

    fn events(stream: &str) -> Vec<Event> {
        let mut seen = Vec::new();
        read(stream.as_bytes(), |event| {
            seen.push(event);
            true
        })
        .unwrap();
        seen
    }

    #[test]
    fn reads_each_kind_of_event() {
        let stream = "event: message\ndata: {\"conversation_id\":\"c1\",\"message_id\":\"m1\"}\n\n\
                      event: message\ndata: {\"conversation_id\":\"c1\",\"message_id\":\"m2\",\"parent_id\":\"m1\"}\n\n\
                      event: reaction\ndata: {\"conversation_id\":\"c1\",\"message_id\":\"m1\"}\n\n\
                      event: conversation\ndata: {\"conversation_id\":\"c2\"}\n\n\
                      event: call\ndata: {\"conversation_id\":\"c2\"}\n\n\
                      event: read\ndata: {}\n\n\
                      event: typing\ndata: {\"conversation_id\":\"c1\",\"typer\":\"u2\",\"active\":true}\n\n\
                      event: resync\ndata: {}\n\n";
        let id = |s: &str| s.to_owned();
        assert_eq!(
            events(stream),
            [
                Event::Message { conversation: id("c1"), message: id("m1"), parent: None },
                Event::Message { conversation: id("c1"), message: id("m2"), parent: Some(id("m1")) },
                Event::Reaction { conversation: id("c1"), message: id("m1") },
                Event::Conversation { conversation: id("c2") },
                Event::Call { conversation: id("c2") },
                Event::Read { conversation: None },
                Event::Typing { conversation: id("c1"), typer: id("u2"), active: true, parent: None },
                Event::Resync,
            ]
        );
    }

    #[test]
    fn skips_comments_and_what_it_does_not_know() {
        let stream = ": keep alive\n\n\
                      event: party\ndata: {\"conversation_id\":\"c1\"}\n\n\
                      event: message\ndata: not json\n\n\
                      event: conversation\ndata: {\"conversation_id\":\"c3\"}\n\n";
        assert_eq!(events(stream), [Event::Conversation { conversation: "c3".into() }]);
    }

    #[test]
    fn stops_when_told_to() {
        let stream = "event: resync\ndata: {}\n\nevent: resync\ndata: {}\n\n";
        let mut count = 0;
        read(stream.as_bytes(), |_| {
            count += 1;
            false
        })
        .unwrap();
        assert_eq!(count, 1);
    }

    #[test]
    fn joins_data_split_over_lines() {
        let stream = "event: conversation\ndata: {\"conversation_id\":\ndata: \"c4\"}\n\n";
        assert_eq!(events(stream), [Event::Conversation { conversation: "c4".into() }]);
    }
}
