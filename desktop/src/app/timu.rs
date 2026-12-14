//! Timu, the chat: the person's conversations in the sidebar, channels then
//! direct messages, and the messages of the one they open, oldest first,
//! older ones on request.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::Arc;
use std::time::{Duration, Instant};

use amana_desktop::core::events::Event;
use amana_desktop::core::sealing::Changed;
use amana_desktop::core::timu::{
    Closed, Conversation, Kind, MAX_FILES, Message, NewMessage, Notify, Page, People, Presence, SearchHit, Unread,
    Visibility,
};
use amana_desktop::core::voice::encode as encode_voice;
use dioxus::prelude::*;

use super::account::off_thread;
use super::attachments::{Images, SessionOver};
use super::avatar::{Avatar, Badge, Group, channel_icon};
use super::chat::{ChatFailure, Encryption, Opened, SendFailure, Shared, Standing, UploadFailure, file_name};
use super::composer::{Composer, FileState, Mentionable, PendingFile, Quoted, Voice, sendable};
use super::encrypt::EncryptConversation;
use super::files::Picker;
use super::hearing::Hearing;
use super::herald::Opening;
use super::i18n::{Lang, Texts};
use super::icons::{Icon, Svg};
use super::live::{Change, Hub};
use super::markup::CustomEmojis;
use super::microphone::{Microphone, Recording};
use super::new_conversation::{BrowseChannels, ChannelDetails, CreateChannel, NewDirect, Starting};
use super::presence::{PresenceMap, StatusChange, StatusDialog, StatusEmoji, WithPresence};
use super::search::SearchDialog;
use super::thread::{Changes, Deleting, Editing, Messages, ThreadScroller};

/// Something read from Timu, on its way or there.
#[derive(Clone, PartialEq)]
enum Load<T> {
    Loading,
    Ready(T),
    Failed,
}

/// The messages shown of the conversation open.
#[derive(Clone, PartialEq)]
struct Thread {
    conversation: String,
    messages: Vec<Message>,
    /// Whether older messages may come before them.
    older: bool,
    /// Older ones on their way.
    loading_older: bool,
    /// The older ones did not come: asked again from the oldest shown.
    older_failed: bool,
}

/// A message on its way to Timu, or that did not go.
#[derive(Clone, PartialEq)]
struct Outgoing {
    key: u32,
    conversation: String,
    message: NewMessage,
    /// The message it answers, as quoted over the field.
    quote: Option<Quoted>,
    /// The files it carries.
    files: Vec<PendingFile>,
    failed: bool,
    /// Not sent as the identity of members changed: it goes once the person accepts it.
    withheld: bool,
}

#[component]
pub fn TimuView(
    origin: String,
    chat: Shared,
    changes: Hub,
    /// The message a notification opened, shown once this instance's.
    opening: Signal<Option<Opening>>,
    on_session_over: EventHandler<()>,
    /// Opens this account's encryption, for this computer to read encrypted conversations.
    #[props(default)]
    on_set_up_encryption: EventHandler<()>,
) -> Element {
    let chat: Arc<_> = chat.0;
    let t = use_context::<Lang>().texts();
    // What this computer does with encrypted conversations; whether Timu offers them.
    let mut encryption = use_signal(Encryption::default);
    // The conversation the person is encrypting, asked for from its header.
    let mut encrypting = use_signal(|| None::<String>);
    // How often keys came, or identities and devices changed: a reading begun before the last
    // time is read again once it is shown.
    let mut keys_came = use_signal(|| 0_u32);
    // Which reading of this computer's encryption is the current one.
    let mut encryption_read = use_signal(|| 0_u32);
    // Which decrypting anew of the messages shown is the current one.
    let mut rereads = use_signal(|| 0_u32);
    // The members whose identity changed, unaccepted, by conversation: its messages wait.
    let mut changed = use_signal(HashMap::<String, Vec<Changed>>::new);
    let mut accepting = use_signal(|| false);
    // The conversation whose changed identities were accepted: the change it held back, saved again.
    let mut resume_edit = use_signal(|| None::<String>);
    // The change held back as identities changed: its conversation, its message, its text.
    let mut held_edit = use_signal(|| None::<(String, String, String)>);
    let read_encryption = use_callback({
        let chat = chat.clone();
        move |()| {
            let mine = *encryption_read.peek() + 1;
            encryption_read.set(mine);
            let chat = chat.clone();
            spawn(async move {
                let found = off_thread(move || chat.encryption()).await;
                if found == Err(ChatFailure::SessionOver) {
                    return on_session_over.call(());
                }
                // A later reading answers in its place.
                if *encryption_read.peek() != mine {
                    return;
                }
                match found {
                    Ok(found) => encryption.set(found),
                    // Offered as it was; this computer's standing not known: encrypted conversations
                    // closed until it is, read again at the next resync.
                    Err(_) => encryption.write().computer = Standing::Unknown,
                }
            });
        }
    });
    use_hook(move || read_encryption.call(()));
    let mut opened = use_signal(|| Load::<Opened>::Loading);
    let mut selected = use_signal(|| None::<String>);
    let mut thread = use_signal(|| Load::<Thread>::Loading);
    // Which read is the current one: a later one makes the earlier ones' answers stale.
    let mut reading = use_signal(|| 0_u32);
    // What is written in each conversation, not sent yet.
    let mut drafts = use_signal(HashMap::<String, String>::new);
    // The message answered in each conversation, quoted over its field.
    let mut quotes = use_signal(HashMap::<String, Quoted>::new);
    let mut outgoing = use_signal(Vec::<Outgoing>::new);
    let mut next_key = use_signal(|| 0_u32);
    // The files attached in each conversation, and those where more were refused.
    let mut attached = use_signal(HashMap::<String, Vec<PendingFile>>::new);
    let mut too_many = use_signal(HashSet::<String>::new);
    let picker = use_context::<Arc<dyn Picker>>();
    // The voice message being recorded, in one conversation at a time, and
    // the conversations where recording failed.
    let microphone = use_context::<Arc<dyn Microphone>>();
    let mut voice = use_signal(|| None::<(String, Voice)>);
    let mut voice_failed = use_signal(HashSet::<String>::new);
    let recording = use_hook(|| Rc::new(RefCell::new(None::<Box<dyn Recording>>)));
    // Conversations whose message goes once their voice message is sent to Timu.
    let mut send_when_ready = use_signal(HashSet::<String>::new);
    // The conversations with unread messages, and the latest message marked
    // read in each conversation.
    let mut unread = use_signal(Vec::<Unread>::new);
    let mut marked = use_signal(HashMap::<String, String>::new);
    // Which reading again of the list, and of the unread counts, is the
    // current one: a later one makes the earlier ones' answers stale.
    let mut listing = use_signal(|| 0_u32);
    let mut counting = use_signal(|| 0_u32);
    // The conversations whose newest messages are being read again, and those
    // that changed meanwhile, to read once more.
    let mut refreshing = use_signal(HashSet::<String>::new);
    let mut changed_again = use_signal(HashSet::<String>::new);

    // Reads again which conversations have unread messages.
    let refresh_unread = use_callback({
        let chat = chat.clone();
        move |()| {
            let mine = counting() + 1;
            counting.set(mine);
            let chat = chat.clone();
            spawn(async move {
                match off_thread(move || chat.unread()).await {
                    Ok(counts) if counting() == mine => unread.set(counts),
                    Ok(_) | Err(ChatFailure::Unavailable) => {}
                    Err(ChatFailure::SessionOver) => on_session_over.call(()),
                }
            });
        }
    });

    // The list of messages, to scroll to the message a search opened.
    let mut scroller = use_signal(|| None::<Rc<MountedData>>);
    use_context_provider(|| ThreadScroller(scroller));
    // What the files of the messages below are read with, and their images read so far.
    use_context_provider(|| Shared(chat.clone()));
    use_context_provider(|| Images(Signal::new(HashMap::new())));
    use_context_provider(|| SessionOver(on_session_over));
    // The organization's own emojis, each with its image once read, for
    // everything shown below.
    let mut emoji_images = use_signal(HashMap::<String, String>::new);
    use_context_provider(|| CustomEmojis(emoji_images));
    let refresh_emoji = use_callback({
        let chat = chat.clone();
        move |()| {
            let chat = chat.clone();
            spawn(async move {
                let listing = chat.clone();
                let names = match off_thread(move || listing.custom_emoji()).await {
                    Ok(names) => names,
                    Err(ChatFailure::SessionOver) => return on_session_over.call(()),
                    Err(ChatFailure::Unavailable) => return,
                };
                emoji_images.write().retain(|name, _| names.contains(name));
                // Only the images not read yet: an emoji keeps its image.
                let new: Vec<String> =
                    names.into_iter().filter(|name| !emoji_images.peek().contains_key(name)).collect();
                for name in new {
                    let (chat, asked) = (chat.clone(), name.clone());
                    match off_thread(move || chat.emoji_image(&asked)).await {
                        Ok(image) => {
                            emoji_images.write().insert(name, image);
                        }
                        Err(ChatFailure::SessionOver) => return on_session_over.call(()),
                        // Shown by its name meanwhile; read again with the list.
                        Err(ChatFailure::Unavailable) => {}
                    }
                }
            });
        }
    });

    // Who is around, read every minute, and when the person last touched the
    // app: they are said to be around while they use it.
    let mut presence = use_signal(HashMap::<String, Presence>::new);
    use_context_provider(|| PresenceMap(presence));
    let mut touched = use_signal(Instant::now);
    let refresh_presence = use_callback({
        let chat = chat.clone();
        move |say_seen: bool| {
            let chat = chat.clone();
            spawn(async move {
                let reading = chat.clone();
                let read = off_thread(move || {
                    if say_seen {
                        let _ = reading.seen();
                    }
                    reading.presence()
                })
                .await;
                match read {
                    Ok(all) => presence.set(all.into_iter().map(|it| (it.subject.clone(), it)).collect()),
                    Err(ChatFailure::SessionOver) => on_session_over.call(()),
                    Err(ChatFailure::Unavailable) => {}
                }
            });
        }
    });
    // The person's status, being set.
    let mut status_open = use_signal(|| false);
    let mut status_busy = use_signal(|| false);
    let mut status_failed = use_signal(|| false);
    let save_status = use_callback({
        let chat = chat.clone();
        move |change: StatusChange| {
            status_busy.set(true);
            status_failed.set(false);
            let chat = chat.clone();
            spawn(async move {
                let saved = off_thread(move || {
                    chat.set_status(change.status.as_ref())?;
                    if let Some(away) = change.away {
                        chat.set_away(away)?;
                    }
                    Ok::<(), ChatFailure>(())
                })
                .await;
                status_busy.set(false);
                match saved {
                    Ok(()) => {
                        status_open.set(false);
                        refresh_presence.call(false);
                    }
                    Err(ChatFailure::SessionOver) => on_session_over.call(()),
                    Err(ChatFailure::Unavailable) => status_failed.set(true),
                }
            });
        }
    });

    let open = use_callback({
        let chat = chat.clone();
        move |()| {
            opened.set(Load::Loading);
            let chat = chat.clone();
            spawn(async move {
                match off_thread(move || chat.open()).await {
                    Ok(it) => {
                        opened.set(Load::Ready(it));
                        refresh_unread.call(());
                        refresh_emoji.call(());
                        refresh_presence.call(true);
                    }
                    Err(ChatFailure::SessionOver) => on_session_over.call(()),
                    Err(ChatFailure::Unavailable) => opened.set(Load::Failed),
                }
            });
        }
    });
    use_hook(move || open.call(()));

    // Reads the person's conversations again; the one open closes if they
    // are no longer in it.
    let refresh_list = use_callback({
        let chat = chat.clone();
        move |()| {
            let mine = listing() + 1;
            listing.set(mine);
            let chat = chat.clone();
            spawn(async move {
                match off_thread(move || chat.conversations()).await {
                    Ok(conversations) if listing() == mine => {
                        let Load::Ready(it) = &mut *opened.write() else { return };
                        if let Some(id) = selected()
                            && !conversations.iter().any(|conversation| conversation.id == id)
                        {
                            selected.set(None);
                        }
                        it.conversations = conversations;
                    }
                    Ok(_) | Err(ChatFailure::Unavailable) => {}
                    Err(ChatFailure::SessionOver) => on_session_over.call(()),
                }
            });
        }
    });

    // What is shown of a conversation is read, up to its latest message.
    let seen = use_callback({
        let chat = chat.clone();
        move |(conversation, message): (String, String)| {
            if marked().get(&conversation) == Some(&message) {
                return;
            }
            marked.write().insert(conversation.clone(), message.clone());
            let chat = chat.clone();
            spawn(async move {
                let asked = conversation.clone();
                match off_thread(move || chat.mark_read(&asked, &message)).await {
                    Ok(()) => unread.write().retain(|counts| counts.conversation_id != conversation),
                    Err(ChatFailure::SessionOver) => on_session_over.call(()),
                    // Marked again with the next message shown.
                    Err(ChatFailure::Unavailable) => {
                        marked.write().remove(&conversation);
                    }
                }
            });
        }
    });

    // Reads the newest messages of the conversation open again, and puts them
    // in what is shown: new ones, and those that changed.
    let refresh_thread = use_callback({
        let chat = chat.clone();
        move |conversation: String| {
            if !matches!(&*thread.peek(), Load::Ready(shown) if shown.conversation == conversation) {
                return;
            }
            // One reading at a time: a change meanwhile makes another once it is done.
            if !refreshing.write().insert(conversation.clone()) {
                changed_again.write().insert(conversation);
                return;
            }
            let chat = chat.clone();
            spawn(async move {
                loop {
                    let (chat, asked) = (chat.clone(), conversation.clone());
                    let keys = *keys_came.peek();
                    let page = off_thread(move || chat.messages(&asked, None)).await;
                    // Keys came meanwhile: read once more, with them.
                    if *keys_came.peek() != keys {
                        changed_again.write().insert(conversation.clone());
                    }
                    match page {
                        Ok(page) => {
                            let mut latest = None;
                            if let Load::Ready(shown) = &mut *thread.write()
                                && shown.conversation == conversation
                            {
                                merge(shown, page);
                                latest = shown.messages.last().map(|message| message.id.clone());
                            }
                            if let Some(latest) = latest {
                                seen.call((conversation.clone(), latest));
                            }
                        }
                        Err(ChatFailure::SessionOver) => {
                            refreshing.write().remove(&conversation);
                            return on_session_over.call(());
                        }
                        // What is shown stays; the next change reads it again.
                        Err(ChatFailure::Unavailable) => {}
                    }
                    if !changed_again.write().remove(&conversation) {
                        break;
                    }
                }
                refreshing.write().remove(&conversation);
            });
        }
    });

    // Who is typing in each conversation, each with the mark of their latest
    // signal: one not renewed within six seconds is no longer shown.
    let mut typers = use_signal(HashMap::<String, HashMap<String, u64>>::new);
    let mut marks = use_signal(|| 0_u64);
    let heard_typing = use_callback(move |(conversation, typer, active): (String, String, bool)| {
        if !active {
            // Written only when it changes: what is shown is drawn again on each write.
            if typers.peek().get(&conversation).is_some_and(|those| those.contains_key(&typer))
                && let Some(those) = typers.write().get_mut(&conversation)
            {
                those.remove(&typer);
            }
            return;
        }
        let mark = marks() + 1;
        marks.set(mark);
        typers.write().entry(conversation.clone()).or_default().insert(typer.clone(), mark);
        spawn(async move {
            off_thread(|| std::thread::sleep(TYPING_SHOWN)).await;
            if typers.peek().get(&conversation).is_some_and(|those| those.get(&typer) == Some(&mark))
                && let Some(those) = typers.write().get_mut(&conversation)
            {
                those.remove(&typer);
            }
        });
    });

    // The person typing: told at most every 2.5 seconds, and no longer once
    // they stop for 3.5 seconds, send, empty the field or leave.
    let mut told_typing = use_signal(HashMap::<String, (Instant, u64)>::new);
    let stop_typing = use_callback({
        let chat = chat.clone();
        move |conversation: String| {
            if told_typing.write().remove(&conversation).is_none() {
                return;
            }
            let chat = chat.clone();
            spawn(async move {
                let _ = off_thread(move || chat.typing(&conversation, false)).await;
            });
        }
    });
    let typing = use_callback({
        let chat = chat.clone();
        move |(conversation, text): (String, String)| {
            if text.trim().is_empty() {
                return stop_typing.call(conversation);
            }
            let mark = marks() + 1;
            marks.set(mark);
            let renew = told_typing.peek().get(&conversation).is_none_or(|(at, _)| at.elapsed() >= TYPING_RENEWED);
            let at = if renew { Instant::now() } else { told_typing.peek()[&conversation].0 };
            told_typing.write().insert(conversation.clone(), (at, mark));
            if renew {
                let (chat, asked) = (chat.clone(), conversation.clone());
                spawn(async move {
                    let _ = off_thread(move || chat.typing(&asked, true)).await;
                });
            }
            spawn(async move {
                off_thread(|| std::thread::sleep(TYPING_IDLE)).await;
                if told_typing.peek().get(&conversation).is_some_and(|(_, latest)| *latest == mark) {
                    stop_typing.call(conversation);
                }
            });
        }
    });

    // Decrypts anew every encrypted message shown, older pages included, from what Timu gave of
    // them: what reads and whom to trust change as keys come. Nothing is asked of Timu.
    let reread = use_callback({
        let chat = chat.clone();
        move |()| {
            // Being read: that reading is decrypted anew once it is shown.
            let Load::Ready(shown) = &*thread.peek() else { return };
            if !shown
                .messages
                .iter()
                .any(|it| it.encrypted.is_some() || it.quote.as_ref().is_some_and(|q| q.encrypted.is_some()))
            {
                return;
            }
            let (conversation, messages) = (shown.conversation.clone(), shown.messages.clone());
            let mine = *rereads.peek() + 1;
            rereads.set(mine);
            let keys = *keys_came.peek();
            let chat = chat.clone();
            spawn(async move {
                let asked = conversation.clone();
                let read = match off_thread(move || chat.reread(&asked, messages)).await {
                    Ok(read) => read,
                    Err(ChatFailure::SessionOver) => return on_session_over.call(()),
                    Err(ChatFailure::Unavailable) => return,
                };
                // A later one decrypts with what came since, or keys came or went meanwhile and
                // another is under way: its answer is the one shown.
                if *rereads.peek() != mine || *keys_came.peek() != keys {
                    return;
                }
                let Load::Ready(now) = &mut *thread.write() else { return };
                if now.conversation != conversation {
                    return;
                }
                for message in now.messages.iter_mut() {
                    let Some(again) = read.iter().find(|it| it.id == message.id) else { continue };
                    // Only what was decrypted, of the very message decrypted: one changed or
                    // deleted meanwhile is shown as it is now.
                    let quoted =
                        |it: &Message| it.quote.as_ref().map(|q| (q.id.clone(), q.encrypted.clone(), q.deleted));
                    if again.encrypted != message.encrypted || again.deleted != message.deleted {
                        continue;
                    }
                    // The files as Timu said them both times: one taken off meanwhile stays off.
                    if message.encrypted.is_some() && again.sealed_files == message.sealed_files {
                        message.body = again.body.clone();
                        message.attachments = again.attachments.clone();
                        message.sealing = again.sealing;
                    }
                    // An encrypted quote's excerpt alone: one in clear is as Timu gives it now.
                    if again.quote.as_ref().is_some_and(|q| q.encrypted.is_some()) && quoted(again) == quoted(message) {
                        message.quote = again.quote.clone();
                    }
                }
            });
        }
    });

    // What changed in Timu makes stale what shows it: read again.
    let on_change = use_callback(move |change: Change| match change {
        Change::Event(Event::Message { conversation, .. }) => {
            let known =
                matches!(&*opened.peek(), Load::Ready(it) if it.conversations.iter().any(|c| c.id == conversation));
            if !known {
                refresh_list.call(());
            }
            refresh_thread.call(conversation);
            refresh_unread.call(());
        }
        Change::Event(Event::Reaction { conversation, .. }) => refresh_thread.call(conversation),
        Change::Event(Event::Conversation { .. }) => refresh_list.call(()),
        Change::Event(Event::Read { .. }) => refresh_unread.call(()),
        Change::Event(Event::Resync) => {
            read_encryption.call(());
            refresh_list.call(());
            refresh_unread.call(());
            refresh_emoji.call(());
            if let Some(conversation) = selected() {
                refresh_thread.call(conversation);
            }
        }
        // In the conversation, not in a thread, and someone else.
        Change::Event(Event::Typing { conversation, typer, active, parent: None }) => {
            let me = match &*opened.peek() {
                Load::Ready(it) => it.me.clone(),
                _ => return,
            };
            if typer != me {
                heard_typing.call((conversation, typer, active));
            }
        }
        Change::Event(Event::Call { .. } | Event::Typing { .. }) => {}
        Change::Fallback => {
            if encryption.peek().computer == Standing::Unknown {
                read_encryption.call(());
            }
            refresh_list.call(());
            refresh_unread.call(());
            refresh_emoji.call(());
            // Around while touched in the last five minutes, as the web client says.
            refresh_presence.call(touched.peek().elapsed() < IDLE);
        }
        Change::SessionOver => on_session_over.call(()),
        // Messages unreadable until now may read, their authors trusted or not now, and this
        // computer may be verified now.
        Change::Keys => {
            keys_came += 1;
            read_encryption.call(());
            reread.call(());
        }
        // Not verified from now on, whatever a reading under way says.
        Change::DeviceGone => {
            encryption_read += 1;
            encryption.write().computer = Standing::Unknown;
            // What quotes of encrypted conversations read, above a field or a message on its way, goes too.
            let sealed: Vec<String> = match &*opened.peek() {
                Load::Ready(it) => it.conversations.iter().filter(|c| c.encrypted).map(|c| c.id.clone()).collect(),
                _ => Vec::new(),
            };
            for (conversation, quote) in quotes.write().iter_mut() {
                if sealed.contains(conversation) {
                    quote.excerpt = String::new();
                }
            }
            for it in outgoing.write().iter_mut().filter(|it| sealed.contains(&it.conversation)) {
                if let Some(quote) = it.quote.as_mut() {
                    quote.excerpt = String::new();
                }
            }
            keys_came += 1;
            reread.call(());
        }
    });
    use_hook({
        let changes = changes.clone();
        move || {
            let mut changes = changes.listen();
            spawn(async move {
                while let Ok(change) = changes.recv().await {
                    on_change.call(change);
                }
            });
        }
    });

    // Reads the newest messages of a conversation, or those before the oldest shown.
    let read = use_callback({
        let chat = chat.clone();
        move |(conversation, older): (String, bool)| {
            let before = match (older, thread()) {
                (true, Load::Ready(shown)) if shown.conversation == conversation => {
                    if shown.loading_older {
                        return;
                    }
                    thread.set(Load::Ready(Thread { loading_older: true, older_failed: false, ..shown.clone() }));
                    shown.messages.first().map(|message| message.id.clone())
                }
                _ => {
                    thread.set(Load::Loading);
                    None
                }
            };
            let mine = reading() + 1;
            reading.set(mine);
            let keys = *keys_came.peek();
            let chat = chat.clone();
            spawn(async move {
                let asked = conversation.clone();
                let page = off_thread(move || chat.messages(&asked, before.as_deref())).await;
                // Keys came meanwhile: what this page shows of encrypted messages is read again.
                let stale = *keys_came.peek() != keys;
                // The session is over for every conversation, whichever is open now.
                if page == Err(ChatFailure::SessionOver) {
                    return on_session_over.call(());
                }
                // Another read came after this one: its answer is the one shown.
                if reading() != mine {
                    return;
                }
                let shown = match thread() {
                    Load::Ready(shown) if older && shown.conversation == conversation => Some(shown),
                    _ => None,
                };
                match (page, shown) {
                    (Ok(Page { messages, older: more }), Some(shown)) => {
                        let mut all = messages;
                        all.extend(shown.messages);
                        thread.set(Load::Ready(Thread { messages: all, older: more, loading_older: false, ..shown }));
                    }
                    (Ok(Page { messages, older: more }), None) => {
                        if let Some(latest) = messages.last() {
                            seen.call((conversation.clone(), latest.id.clone()));
                        }
                        thread.set(Load::Ready(Thread {
                            conversation,
                            messages,
                            older: more,
                            loading_older: false,
                            older_failed: false,
                        }));
                    }
                    // What was read stays: the older ones are asked again from there.
                    (Err(_), Some(shown)) => {
                        thread.set(Load::Ready(Thread { loading_older: false, older_failed: true, ..shown }))
                    }
                    (Err(_), None) => thread.set(Load::Failed),
                }
                if stale {
                    reread.call(());
                }
            });
        }
    });

    // The identities a message found changed, told with those told already: the one first told
    // of each member is the one accepted, should theirs change again meanwhile.
    let tell_changed = use_callback(move |(conversation, found): (String, Vec<Changed>)| {
        let mut all = changed.write();
        let told = all.entry(conversation).or_default();
        for it in found {
            if !told.iter().any(|kept| kept.subject == it.subject) {
                told.push(it);
            }
        }
    });

    // Sends a message on its way, then puts it in the thread as Timu kept it; one that did not
    // go waits to be taken back, or, when the identity of members changed, to be accepted.
    let deliver = use_callback({
        let chat = chat.clone();
        move |(key, conversation, message): (u32, String, NewMessage)| {
            let chat = chat.clone();
            spawn(async move {
                let asked = conversation.clone();
                match off_thread(move || chat.send(&asked, &message)).await {
                    Ok(message) => {
                        outgoing.write().retain(|it| it.key != key);
                        if let Load::Ready(shown) = &mut *thread.write()
                            && shown.conversation == conversation
                            && !shown.messages.iter().any(|it| it.id == message.id)
                        {
                            shown.messages.push(message);
                        }
                    }
                    Err(SendFailure::SessionOver) => on_session_over.call(()),
                    Err(SendFailure::Unavailable) => {
                        if let Some(it) = outgoing.write().iter_mut().find(|it| it.key == key) {
                            it.failed = true;
                        }
                    }
                    Err(SendFailure::IdentityChanged(members)) => {
                        if let Some(it) = outgoing.write().iter_mut().find(|it| it.key == key) {
                            it.failed = true;
                            it.withheld = true;
                        }
                        tell_changed.call((conversation, members));
                    }
                }
            });
        }
    });

    // Sends a message: shown on its way at once, the draft emptied.
    let send = use_callback(move |(conversation, message): (String, NewMessage)| {
        let key = next_key();
        next_key.set(key + 1);
        let quote = quotes.write().remove(&conversation);
        let files = attached.write().remove(&conversation).unwrap_or_default();
        too_many.write().remove(&conversation);
        outgoing.write().push(Outgoing {
            key,
            conversation: conversation.clone(),
            message: message.clone(),
            quote,
            files: files.into_iter().filter(|file| matches!(file.state, FileState::Ready(_))).collect(),
            failed: false,
            withheld: false,
        });
        drafts.write().remove(&conversation);
        deliver.call((key, conversation, message));
    });

    // The new identities of a conversation's members accepted, what waited for them goes.
    let accept = use_callback({
        let chat = chat.clone();
        move |conversation: String| {
            // Those told of, as they were found.
            let Some(told) = changed.peek().get(&conversation).cloned() else { return };
            accepting.set(true);
            let (chat, asked) = (chat.clone(), told.clone());
            spawn(async move {
                let accepted = off_thread(move || chat.accept_identities(&asked)).await;
                accepting.set(false);
                match accepted {
                    Ok(()) => {
                        // Those asked alone: one told of meanwhile stays.
                        let mut all = changed.write();
                        if let Some(left) = all.get_mut(&conversation) {
                            left.retain(|it| !told.contains(it));
                            if left.is_empty() {
                                all.remove(&conversation);
                            }
                        }
                        drop(all);
                        let waiting: Vec<Outgoing> = outgoing
                            .peek()
                            .iter()
                            .filter(|it| it.conversation == conversation && it.withheld)
                            .cloned()
                            .collect();
                        // Those withheld for it alone: another that did not go may have reached Timu.
                        for it in waiting {
                            if let Some(kept) = outgoing.write().iter_mut().find(|kept| kept.key == it.key) {
                                kept.failed = false;
                                kept.withheld = false;
                            }
                            deliver.call((it.key, it.conversation, it.message));
                        }
                        // A change it held back is saved again.
                        resume_edit.set(Some(conversation.clone()));
                    }
                    Err(ChatFailure::SessionOver) => on_session_over.call(()),
                    Err(ChatFailure::Unavailable) => {}
                }
            });
        }
    });

    // Puts a message that did not go back in its conversation's empty field.
    let restore = use_callback(move |key: u32| {
        let Some(failed) = outgoing().into_iter().find(|it| it.key == key) else { return };
        let mut drafts = drafts.write();
        let draft = drafts.entry(failed.conversation.clone()).or_default();
        if draft.trim().is_empty() {
            *draft = failed.message.body;
            if let Some(quote) = failed.quote {
                quotes.write().insert(failed.conversation.clone(), quote);
            }
            if !failed.files.is_empty() {
                attached.write().entry(failed.conversation).or_default().extend(failed.files);
            }
            outgoing.write().retain(|it| it.key != key);
        }
    });

    // Sends what is written in the conversation, with its quote and the files Timu took.
    let send_now = use_callback(move |conversation: String| {
        stop_typing.call(conversation.clone());
        let Load::Ready(it) = opened() else { return };
        let Some(open) = it.conversations.iter().find(|c| c.id == conversation).cloned() else {
            return;
        };
        let body = drafts().get(&conversation).cloned().unwrap_or_default();
        let files = attached().get(&conversation).cloned().unwrap_or_default();
        if !sendable(&body, &files) {
            return;
        }
        let beyond = it.people.named_beyond(&body, &open);
        let message = NewMessage {
            mentions: it.people.mentioned(&body, &open),
            groups: beyond.groups,
            broadcast: beyond.broadcast,
            reply_to_id: quotes().get(&conversation).map(|quote| quote.id.clone()),
            body,
            attachments: files
                .iter()
                .filter_map(|file| match &file.state {
                    FileState::Ready(attachment) => Some(attachment.clone()),
                    _ => None,
                })
                .collect(),
            ..NewMessage::default()
        };
        send.call((conversation, message));
    });

    // Sends each file as soon as it is attached, at most ten per message; a
    // temporary one, a voice message, is deleted once sent.
    let attach = use_callback({
        let chat = chat.clone();
        move |(conversation, paths, temporary): (String, Vec<PathBuf>, bool)| {
            let room = MAX_FILES.saturating_sub(attached().get(&conversation).map_or(0, Vec::len));
            if paths.len() > room {
                too_many.write().insert(conversation.clone());
            }
            for path in paths.into_iter().take(room) {
                let key = next_key();
                next_key.set(key + 1);
                let size = std::fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0);
                let file = PendingFile { key, name: file_name(&path), size, state: FileState::Uploading };
                attached.write().entry(conversation.clone()).or_default().push(file);
                let (chat, conversation) = (chat.clone(), conversation.clone());
                spawn(async move {
                    let asked = conversation.clone();
                    let result = off_thread(move || {
                        let result = chat.upload(&asked, &path);
                        if temporary && let Some(folder) = path.parent() {
                            let _ = std::fs::remove_dir_all(folder);
                        }
                        result
                    })
                    .await;
                    if result == Err(UploadFailure::SessionOver) {
                        return on_session_over.call(());
                    }
                    // A file removed meanwhile stays removed.
                    if let Some(file) = attached
                        .write()
                        .get_mut(&conversation)
                        .and_then(|files| files.iter_mut().find(|file| file.key == key))
                    {
                        file.state = match result {
                            Ok(attachment) => FileState::Ready(attachment.id),
                            Err(failure) => FileState::Failed(failure),
                        };
                    }
                    // A message waiting for its voice message goes once every file is in.
                    let uploading = attached()
                        .get(&conversation)
                        .is_some_and(|files| files.iter().any(|file| file.state == FileState::Uploading));
                    if !uploading && send_when_ready.write().remove(&conversation) {
                        send_now.call(conversation);
                    }
                });
            }
        }
    });

    // Opens the microphone, off the interface's thread; a recording cancelled
    // meanwhile is stopped as soon as it starts.
    let start_voice = use_callback({
        let recording = recording.clone();
        move |conversation: String| {
            voice.set(Some((conversation.clone(), Voice::Waiting)));
            voice_failed.write().remove(&conversation);
            let (microphone, recording) = (microphone.clone(), recording.clone());
            spawn(async move {
                let started = off_thread(move || microphone.start()).await;
                let waiting = voice() == Some((conversation.clone(), Voice::Waiting));
                match started {
                    Ok(handle) if waiting => {
                        *recording.borrow_mut() = Some(handle);
                        voice.set(Some((conversation, Voice::Recording)));
                    }
                    Ok(handle) => {
                        let _ = off_thread(move || handle.stop()).await;
                    }
                    Err(()) if waiting => {
                        voice.set(None);
                        voice_failed.write().insert(conversation);
                    }
                    Err(()) => {}
                }
            });
        }
    });

    // Ends the recording: encoded, then attached as any file; sent with the
    // message at once when the person asked to send.
    let stop_voice = use_callback({
        let recording = recording.clone();
        move |(conversation, then_send): (String, bool)| {
            let Some(handle) = recording.borrow_mut().take() else { return };
            voice.set(None);
            if then_send {
                send_when_ready.write().insert(conversation.clone());
            }
            let name = format!("{}.ogg", t.voice_name);
            spawn(async move {
                let written = off_thread(move || -> std::io::Result<PathBuf> {
                    let samples = handle.stop();
                    let bytes = encode_voice(&samples).map_err(std::io::Error::other)?;
                    let folder = std::env::temp_dir().join(format!(
                        "amana-voice-{}-{}",
                        std::process::id(),
                        std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)
                            .unwrap_or_default()
                            .as_nanos()
                    ));
                    std::fs::create_dir_all(&folder)?;
                    let path = folder.join(name);
                    std::fs::write(&path, bytes)?;
                    Ok(path)
                })
                .await;
                match written {
                    Ok(path) => attach.call((conversation, vec![path], true)),
                    Err(error) => {
                        log::warn!("voice message: {error}");
                        send_when_ready.write().remove(&conversation);
                        voice_failed.write().insert(conversation);
                    }
                }
            });
        }
    });

    // Drops the recording, or the microphone still opening.
    let cancel_voice = use_callback({
        let recording = recording.clone();
        move |()| {
            voice.set(None);
            if let Some(handle) = recording.borrow_mut().take() {
                spawn(async move {
                    let _ = off_thread(move || handle.stop()).await;
                });
            }
        }
    });

    // Asks the system's picker for files to attach, off the interface's thread.
    let pick = use_callback(move |conversation: String| {
        let picker = picker.clone();
        let title = t.attach;
        spawn(async move {
            let paths = off_thread(move || picker.pick(title)).await;
            if !paths.is_empty() {
                attach.call((conversation, paths, false));
            }
        });
    });

    // The message being changed in place, and the one whose deletion is asked.
    let mut editing = use_signal(|| None::<Editing>);
    let mut deleting = use_signal(|| None::<Deleting>);

    // Saves the message being changed: shown as Timu keeps it once it took it.
    let save_edit = use_callback({
        let chat = chat.clone();
        move |()| {
            let (Some(edit), Load::Ready(shown)) = (editing(), thread()) else { return };
            if edit.saving || edit.text.trim().is_empty() {
                return;
            }
            // Nothing written to an encrypted conversation but by a computer verified.
            let sealed = matches!(&*opened.peek(), Load::Ready(it)
                if it.conversations.iter().any(|c| c.id == shown.conversation && c.encrypted));
            if sealed && encryption.peek().computer != Standing::Verified {
                return;
            }
            held_edit.set(None);
            editing.set(Some(Editing { saving: true, failed: false, ..edit.clone() }));
            let (chat, conversation) = (chat.clone(), shown.conversation.clone());
            let conversation_of_edit = conversation.clone();
            spawn(async move {
                let Editing { id, text, .. } = edit;
                let (asked, said) = (id.clone(), text.clone());
                match off_thread(move || chat.edit_message(&conversation, &asked, &said)).await {
                    Ok(changed) => {
                        if let Load::Ready(shown) = &mut *thread.write()
                            && let Some(message) = shown.messages.iter_mut().find(|message| message.id == changed.id)
                        {
                            *message = changed;
                        }
                        if editing().is_some_and(|it| it.id == id) {
                            editing.set(None);
                        }
                    }
                    Err(SendFailure::SessionOver) => on_session_over.call(()),
                    Err(failure) => {
                        // The text kept: saved again once the person accepts the identities said.
                        if let SendFailure::IdentityChanged(members) = failure {
                            held_edit.set(Some((conversation_of_edit.clone(), id.clone(), text.clone())));
                            tell_changed.call((conversation_of_edit.clone(), members));
                        }
                        if let Some(it) = editing.write().as_mut().filter(|it| it.id == id) {
                            it.saving = false;
                            it.failed = true;
                        }
                    }
                }
            });
        }
    });

    use_effect(move || {
        let Some(conversation) = resume_edit() else { return };
        resume_edit.set(None);
        // The very change held back, not typed in since: one typed further is saved by the person.
        let Some((there, message, text)) = held_edit.peek().clone() else { return };
        let held = there == conversation
            && editing.peek().as_ref().is_some_and(|edit| edit.failed && edit.id == message && edit.text == text);
        if held {
            save_edit.call(());
        }
    });

    // Deletes a message, then reads the conversation again: one with replies
    // stays, emptied, the others go.
    let delete = use_callback({
        let chat = chat.clone();
        move |id: String| {
            let Load::Ready(shown) = thread() else { return };
            deleting.set(Some(Deleting { id: id.clone(), busy: true, failed: false }));
            let (chat, conversation) = (chat.clone(), shown.conversation.clone());
            spawn(async move {
                let (asked, message) = (conversation.clone(), id.clone());
                match off_thread(move || chat.delete_message(&asked, &message)).await {
                    Ok(()) => {
                        deleting.set(None);
                        refresh_thread.call(conversation);
                    }
                    Err(ChatFailure::SessionOver) => on_session_over.call(()),
                    Err(ChatFailure::Unavailable) => {
                        if let Some(it) = deleting.write().as_mut().filter(|it| it.id == id) {
                            it.busy = false;
                            it.failed = true;
                        }
                    }
                }
            });
        }
    });

    // The message offered the quick reactions, and the one offered every emoji.
    let mut picking = use_signal(|| None::<String>);
    let mut reacting = use_signal(|| None::<String>);

    // Puts an emoji on a message, or takes the person's off, then reads the
    // conversation again to show it.
    let react = use_callback({
        let chat = chat.clone();
        move |(message, emoji, active): (String, String, bool)| {
            picking.set(None);
            let Load::Ready(shown) = thread() else { return };
            let (chat, conversation) = (chat.clone(), shown.conversation.clone());
            spawn(async move {
                let asked = conversation.clone();
                match off_thread(move || chat.react(&asked, &message, &emoji, active)).await {
                    Ok(()) => refresh_thread.call(conversation),
                    Err(ChatFailure::SessionOver) => on_session_over.call(()),
                    // Shown as it was: nothing changed.
                    Err(ChatFailure::Unavailable) => {}
                }
            });
        }
    });

    let changes = Changes {
        edit: EventHandler::new(move |edit: Option<(String, String)>| match edit {
            Some((id, text)) => {
                // Typed in since it was held back: the person saves it, not the acceptance.
                held_edit.set(None);
                let keep = editing().filter(|it| it.id == id);
                editing.set(Some(Editing { id, text, saving: false, failed: keep.is_some_and(|it| it.failed) }));
            }
            None => editing.set(None),
        }),
        save: EventHandler::new(move |()| save_edit.call(())),
        ask_delete: EventHandler::new(move |id: Option<String>| {
            deleting.set(id.map(|id| Deleting { id, busy: false, failed: false }));
        }),
        delete: EventHandler::new(move |id: String| delete.call(id)),
        react: EventHandler::new(move |reaction| react.call(reaction)),
        pick: EventHandler::new(move |id: Option<String>| picking.set(id)),
        more: EventHandler::new(move |id: Option<String>| {
            picking.set(None);
            reacting.set(id);
        }),
    };

    // The search dialog, and the message a search opened, to show: its
    // conversation, and how many older pages were read to find it.
    let mut searching = use_signal(|| false);
    let mut target = use_signal(|| None::<(String, String)>);
    let mut target_pages = use_signal(|| 0_u32);
    // The dialog starting a conversation, if one is open, and the open
    // channel's details, and how the person hears the open conversation.
    let mut starting = use_signal(|| None::<Starting>);
    let mut details = use_signal(|| false);
    let mut hearing = use_signal(|| false);

    let choose = use_callback(move |conversation: String| {
        if target.peek().as_ref().is_some_and(|(open, _)| *open != conversation) {
            target.set(None);
        }
        details.set(false);
        hearing.set(false);
        encrypting.set(None);
        editing.set(None);
        deleting.set(None);
        picking.set(None);
        reacting.set(None);
        selected.set(Some(conversation.clone()));
        read.call((conversation, false));
    });

    // A conversation joined, created or opened: listed, then shown.
    let started = use_callback(move |conversation: Conversation| {
        starting.set(None);
        if let Load::Ready(it) = &mut *opened.write() {
            match it.conversations.iter_mut().find(|c| c.id == conversation.id) {
                Some(listed) => *listed = conversation.clone(),
                None => it.conversations.insert(0, conversation.clone()),
            }
        }
        choose.call(conversation.id);
    });

    // A message a search found, not among those shown: older ones read until it is, twenty pages at most.
    use_effect(move || {
        let Some((conversation, message)) = target() else { return };
        let Load::Ready(shown) = thread() else { return };
        if shown.conversation != conversation || shown.messages.iter().any(|it| it.id == message) {
            return;
        }
        let pages = *target_pages.peek();
        if shown.older && !shown.loading_older && !shown.older_failed && pages < 20 {
            target_pages.set(pages + 1);
            read.call((conversation, true));
        }
    });

    // Writes to a colleague found by the search: their conversation, opened or found again.
    let write_to = use_callback({
        let chat = chat.clone();
        move |subject: String| {
            searching.set(false);
            let chat = chat.clone();
            spawn(async move {
                match off_thread(move || chat.open_direct(&[subject], false)).await {
                    Ok(conversation) => started.call(conversation),
                    Err(ChatFailure::SessionOver) => on_session_over.call(()),
                    Err(ChatFailure::Unavailable) => {}
                }
            });
        }
    });

    // Opens the message a notification of this instance opened, once the
    // conversations are read.
    use_effect(move || {
        let Some(asked) = opening() else { return };
        if asked.origin != origin || !matches!(*opened.read(), Load::Ready(_)) {
            return;
        }
        opening.set(None);
        searching.set(false);
        target_pages.set(0);
        // A notification of the conversation itself opens it where it is read, no message sought.
        target.set(asked.message.map(|message| (asked.conversation.clone(), message)));
        choose.call(asked.conversation);
    });

    // Opens where a message the search found is: its thread's first message for a reply.
    let open_hit = use_callback(move |hit: SearchHit| {
        searching.set(false);
        let Some(found_in) = hit.conversation else { return };
        let message = hit.parent_id.unwrap_or(hit.id);
        target_pages.set(0);
        target.set(Some((found_in.id.clone(), message)));
        choose.call(found_in.id);
    });

    let ready = match opened() {
        Load::Ready(it) => Some(it),
        _ => None,
    };
    let current: Option<Conversation> =
        ready.as_ref().and_then(|it| selected().and_then(|id| it.conversations.iter().find(|c| c.id == id).cloned()));

    rsx! {
        aside {
            class: "sidebar",
            onmousedown: move |_| touched.set(Instant::now()),
            onkeydown: move |_| touched.set(Instant::now()),
            // Timu's own mark, as in the web client: a landscape at sunrise.
            header { class: "cover",
                div { class: "landscape", "aria-hidden": "true",
                    span { class: "sun" }
                    span { class: "ridge" }
                    span { class: "hill" }
                }
                h2 { class: "cover-title", {t.timu} }
            }
            div { class: "sidebar-body",
                match opened() {
                    Load::Loading => rsx! {
                        p { class: "sidebar-note", role: "status", {t.loading} }
                    },
                    Load::Failed => rsx! {
                        p { class: "sidebar-note", role: "alert", {t.timu_unavailable} }
                        button {
                            class: "sidebar-retry",
                            "data-action": "retry",
                            onclick: move |_| open.call(()),
                            {t.retry}
                        }
                    },
                    Load::Ready(it) => rsx! {
                        // The person, and their status: a click sets it.
                        button {
                            class: "me",
                            "data-action": "status",
                            onclick: move |_| {
                                status_failed.set(false);
                                status_open.set(true);
                            },
                            WithPresence { subject: it.me.clone(),
                                Avatar { name: it.people.name(&it.me).to_owned(), seed: it.people.username(&it.me).to_owned(), size: 28 }
                            }
                            span { class: "me-text",
                                strong { {it.people.name(&it.me).to_owned()} }
                                small { class: "me-status",
                                    {my_status(t, presence().get(&it.me))}
                                }
                            }
                        }
                        button {
                            class: "search-open",
                            "data-action": "search",
                            onclick: move |_| searching.set(true),
                            Svg { icon: Icon::Search }
                            span { {t.search_hint} }
                        }
                        if it.conversations.is_empty() {
                            p { class: "sidebar-note", {t.no_conversations} }
                        }
                        nav { class: "conversations", "aria-label": t.conversations,
                            for (label, channels, action, start) in [
                                (t.channels, true, t.create_channel, Starting::Create),
                                (t.direct_messages, false, t.new_conversation, Starting::Direct),
                            ] {
                                {
                                    rsx! {
                                    section { key: "{label}", class: "section",
                                        div { class: "section-top",
                                            h3 { class: "section-heading", {label} }
                                            button {
                                                class: "icon-action section-action",
                                                "data-action": if channels { "create-channel" } else { "new-direct" },
                                                title: action,
                                                "aria-label": action,
                                                onclick: move |_| starting.set(Some(start)),
                                                Svg { icon: Icon::Plus }
                                            }
                                        }
                                        for conversation in it.conversations.iter().filter(|c| c.name.is_some() == channels) {
                                            ConversationRow {
                                                key: "{conversation.id}",
                                                conversation: conversation.clone(),
                                                me: it.me.clone(),
                                                people: it.people.clone(),
                                                current: selected().as_deref() == Some(conversation.id.as_str()),
                                                unread: shown_unread(&unread(), conversation, selected().as_deref()),
                                                on_choose: move |id| choose.call(id),
                                            }
                                        }
                                        if channels {
                                            button {
                                                class: "conversation quiet",
                                                "data-action": "browse-channels",
                                                onclick: move |_| starting.set(Some(Starting::Browse)),
                                                span { class: "conversation-mark", Svg { icon: Icon::Compass } }
                                                span { class: "conversation-name", {t.browse_channels} }
                                            }
                                        }
                                    }
                                    }
                                }
                            }
                        }
                    },
                }
            }
        }
        main {
            class: "content",
            onmousedown: move |_| touched.set(Instant::now()),
            onkeydown: move |_| touched.set(Instant::now()),
            header { class: "content-header",
                match (&ready, &current) {
                    (Some(it), Some(conversation)) => rsx! {
                        Badge { conversation: conversation.clone(), me: it.me.clone(), people: it.people.clone(), size: 32 }
                        div { class: "content-heading",
                            h1 { class: "content-title",
                                {conversation.title(&it.me, &it.people)}
                                if conversation.encrypted {
                                    span {
                                        class: "encrypted-mark",
                                        "data-encrypted": "true",
                                        title: t.encrypted_conversation,
                                        "aria-label": t.encrypted_conversation,
                                        Svg { icon: Icon::LockKeyhole }
                                    }
                                }
                            }
                            p { class: "content-subtitle",
                                {subtitle(t, conversation, &it.me, &it.people)}
                                if conversation.kind == Kind::Direct && !conversation.is_group() {
                                    " "
                                    StatusEmoji { subject: conversation.peer(&it.me).to_owned(), words: true }
                                }
                            }
                        }
                        if encryption().offered && conversation.may_encrypt(&it.me) {
                            button {
                                class: "icon-action header-action",
                                "data-action": "encrypt",
                                title: t.encrypt,
                                "aria-label": t.encrypt,
                                onclick: {
                                    let id = conversation.id.clone();
                                    move |_| encrypting.set(Some(id.clone()))
                                },
                                Svg { icon: Icon::LockKeyhole }
                            }
                        }
                        button {
                            class: "icon-action header-action",
                            "data-action": "hearing",
                            title: t.notify_preferences,
                            "aria-label": t.notify_preferences,
                            onclick: move |_| hearing.set(true),
                            Svg { icon: if conversation.muted || conversation.level() == Notify::None { Icon::BellOff } else { Icon::Bell } }
                        }
                        if conversation.kind == Kind::Channel {
                            button {
                                class: "icon-action header-action",
                                "data-action": "channel-details",
                                title: t.channel_details,
                                "aria-label": t.channel_details,
                                onclick: move |_| details.set(true),
                                Svg { icon: Icon::Settings }
                            }
                        }
                    },
                    _ => rsx! {
                        h1 { class: "content-title", {t.timu} }
                    },
                }
            }
            // Anchored at the bottom, as a chat is read: its newest messages show first.
            div {
                class: if selected().is_some() && matches!(thread(), Load::Ready(_)) { "content-body thread" } else { "content-body" },
                onmounted: move |event| scroller.set(Some(event.data())),
                div { class: "thread-inner",
                match (selected(), thread(), &ready, &current) {
                    (None, _, _, _) | (_, _, None, _) | (_, _, _, None) => rsx! {
                        p { class: "content-note", {t.choose_conversation} }
                    },
                    (Some(_), Load::Loading, _, _) => rsx! {
                        p { class: "content-note", role: "status", {t.loading} }
                    },
                    (Some(conversation), Load::Failed, _, _) => rsx! {
                        p { class: "content-note", role: "alert", {t.timu_unavailable} }
                        button {
                            class: "content-retry",
                            "data-action": "retry-messages",
                            onclick: move |_| read.call((conversation.clone(), false)),
                            {t.retry}
                        }
                    },
                    (Some(_), Load::Ready(shown), Some(it), Some(conversation)) => rsx! {
                        if shown.older_failed {
                            p { class: "content-note", role: "alert", {t.timu_unavailable} }
                        }
                        if shown.older {
                            button {
                                class: "older",
                                "data-action": "older",
                                disabled: shown.loading_older,
                                onclick: {
                                    let conversation = shown.conversation.clone();
                                    move |_| read.call((conversation.clone(), true))
                                },
                                if shown.older_failed { {t.retry} } else { {t.older_messages} }
                            }
                        }
                        if shown.messages.is_empty() {
                            div { class: "first",
                                Badge { conversation: conversation.clone(), me: it.me.clone(), people: it.people.clone(), size: 52 }
                                h3 { class: "first-title", {conversation.title(&it.me, &it.people)} }
                                p { class: "first-note", {t.first_message} }
                            }
                        }
                        Messages {
                            messages: shown.messages.clone(),
                            conversation: conversation.clone(),
                            me: it.me.clone(),
                            people: it.people.clone(),
                            moderate: it.admin && conversation.kind == Kind::Channel,
                            older: shown.older,
                            editing: editing(),
                            deleting: deleting(),
                            picking: picking(),
                            reacting: reacting(),
                            target: target().filter(|(id, _)| *id == shown.conversation).map(|(_, message)| message),
                            changes,
                            on_reply: {
                                let conversation = shown.conversation.clone();
                                move |quote| {
                                    quotes.write().insert(conversation.clone(), quote);
                                }
                            },
                        }
                        Pending {
                            outgoing: outgoing().into_iter().filter(|it| it.conversation == shown.conversation).collect::<Vec<_>>(),
                            author: it.people.name(&it.me).to_owned(),
                            draft_empty: drafts().get(&shown.conversation).is_none_or(|draft| draft.trim().is_empty()),
                            on_restore: move |key| restore.call(key),
                        }
                    },
                }
                }
            }
            if let (Some(it), Some(conversation)) = (&ready, &current) {
                p { class: "typing", role: "status",
                    {typing_line(t, typers().get(&conversation.id), &it.people)}
                }
            }
            if let Some(closed) = ready.as_ref().zip(current.as_ref()).and_then(|(it, c)| c.closed(&it.me, it.admin)) {
                p { class: "closed", role: "status",
                    match closed {
                        Closed::Archived => t.archived,
                        Closed::Announcements => t.announcements,
                    }
                }
            } else if current.as_ref().is_some_and(|c| c.encrypted && encryption().computer != Standing::Verified) {
                // Not read, nor written, on this computer until it is verified.
                div { class: "closed sealed", role: "status", "data-closed": "encryption",
                    p {
                        match encryption().computer {
                            Standing::NoIdentity => t.encrypted_needs_identity,
                            Standing::Unknown => t.encryption_unknown,
                            _ => t.encrypted_needs_verification,
                        }
                    }
                    button {
                        class: "small-button primary",
                        "data-action": "set-up-encryption",
                        onclick: move |_| on_set_up_encryption.call(()),
                        {t.open_encryption}
                    }
                }
            } else if let (Some(it), Some(conversation)) = (&ready, &current) {
                // Keyed by the conversation: another one shown, nothing typed for this one stays.
                Fragment { key: "{conversation.id}",
                if let Some(members) = changed().get(&conversation.id).filter(|members| !members.is_empty()) {
                    div { class: "identity-changed", role: "alert",
                        p {
                            {(t.identity_changed)(&members.iter().map(|m| it.people.name(&m.subject)).collect::<Vec<_>>().join(", "))}
                        }
                        button {
                            class: "small-button primary",
                            "data-action": "accept-identity",
                            disabled: accepting(),
                            onclick: {
                                let id = conversation.id.clone();
                                move |_| accept.call(id.clone())
                            },
                            {t.accept_identity}
                        }
                    }
                }
                Composer {
                    draft: drafts().get(&conversation.id).cloned().unwrap_or_default(),
                    placeholder: placeholder(t, conversation, &it.me, &it.people),
                    on_input: {
                        let id = conversation.id.clone();
                        move |text: String| {
                            typing.call((id.clone(), text.clone()));
                            drafts.write().insert(id.clone(), text);
                        }
                    },
                    members: mentionable(t, conversation, &it.me, &it.people),
                    quote: quotes().get(&conversation.id).cloned(),
                    on_send: {
                        let id = conversation.id.clone();
                        move |_body: String| send_now.call(id.clone())
                    },
                    on_cancel_quote: {
                        let id = conversation.id.clone();
                        move |()| {
                            quotes.write().remove(&id);
                        }
                    },
                    files: attached().get(&conversation.id).cloned().unwrap_or_default(),
                    too_many: too_many().contains(&conversation.id),
                    on_attach: {
                        let id = conversation.id.clone();
                        move |()| pick.call(id.clone())
                    },
                    on_drop: {
                        let id = conversation.id.clone();
                        move |paths| attach.call((id.clone(), paths, false))
                    },
                    voice: voice().filter(|(id, _)| *id == conversation.id).map(|(_, state)| state),
                    voice_failed: voice_failed().contains(&conversation.id),
                    on_voice_start: {
                        let id = conversation.id.clone();
                        move |()| start_voice.call(id.clone())
                    },
                    on_voice_stop: {
                        let id = conversation.id.clone();
                        move |then_send| stop_voice.call((id.clone(), then_send))
                    },
                    on_voice_cancel: move |()| cancel_voice.call(()),
                    on_remove_file: {
                        let id = conversation.id.clone();
                        move |key| {
                            if let Some(files) = attached.write().get_mut(&id) {
                                files.retain(|file| file.key != key);
                            }
                            too_many.write().remove(&id);
                        }
                    },
                }
                }
            }
        }
        if let (true, Some(it)) = (searching(), &ready) {
            SearchDialog {
                chat: Shared(chat.clone()),
                me: it.me.clone(),
                people: it.people.clone(),
                conversations: it.conversations.clone(),
                on_person: move |subject| write_to.call(subject),
                on_hit: move |hit| open_hit.call(hit),
                on_close: move |()| searching.set(false),
                on_session_over,
            }
        }
        if let (true, Some(it)) = (status_open(), &ready) {
            StatusDialog {
                current: presence().get(&it.me).cloned(),
                failed: status_failed(),
                busy: status_busy(),
                on_save: move |change| save_status.call(change),
                on_close: move |()| status_open.set(false),
            }
        }
        if let (true, Some(it), Some(conversation)) = (hearing(), &ready, &current) {
            Hearing {
                chat: Shared(chat.clone()),
                conversation: conversation.clone(),
                title: conversation.title(&it.me, &it.people),
                on_saved: move |heard: Conversation| {
                    hearing.set(false);
                    if let Load::Ready(it) = &mut *opened.write()
                        && let Some(kept) = it.conversations.iter_mut().find(|c| c.id == heard.id)
                    {
                        *kept = heard;
                    }
                },
                on_close: move |()| hearing.set(false),
                on_session_over,
            }
        }
        if let (Some(it), Some(conversation)) =
            (&ready, current.as_ref().filter(|c| encrypting().as_deref() == Some(c.id.as_str())))
        {
            EncryptConversation {
                // Its members told again should they change.
                key: "{conversation.id} {conversation.members.join(\" \")}",
                chat: Shared(chat.clone()),
                conversation: conversation.clone(),
                people: it.people.clone(),
                on_encrypted: move |encrypted: Conversation| {
                    encrypting.set(None);
                    let id = encrypted.id.clone();
                    if let Load::Ready(it) = &mut *opened.write()
                        && let Some(kept) = it.conversations.iter_mut().find(|c| c.id == encrypted.id)
                    {
                        *kept = encrypted;
                    }
                    refresh_thread.call(id);
                },
                on_close: move |()| encrypting.set(None),
                on_session_over,
            }
        }
        if let (true, Some(it), Some(channel)) = (details(), &ready, &current) {
            ChannelDetails {
                chat: Shared(chat.clone()),
                channel: channel.clone(),
                people: it.people.clone(),
                on_left: move |id: String| {
                    details.set(false);
                    selected.set(None);
                    if let Load::Ready(it) = &mut *opened.write() {
                        it.conversations.retain(|c| c.id != id);
                    }
                },
                on_close: move |()| details.set(false),
                on_session_over,
            }
        }
        if let (Some(start), Some(it)) = (starting(), &ready) {
            match start {
                Starting::Browse => rsx! {
                    BrowseChannels {
                        chat: Shared(chat.clone()),
                        on_open: move |conversation| started.call(conversation),
                        on_create: move |()| starting.set(Some(Starting::Create)),
                        on_close: move |()| starting.set(None),
                        on_session_over,
                    }
                },
                Starting::Create => rsx! {
                    CreateChannel {
                        chat: Shared(chat.clone()),
                        offer_encryption: encryption().offered,
                        me: it.me.clone(),
                        people: it.people.clone(),
                        on_open: move |conversation| started.call(conversation),
                        on_close: move |()| starting.set(None),
                        on_session_over,
                    }
                },
                Starting::Direct => rsx! {
                    NewDirect {
                        chat: Shared(chat.clone()),
                        offer_encryption: encryption().offered,
                        me: it.me.clone(),
                        people: it.people.clone(),
                        on_open: move |conversation| started.call(conversation),
                        on_close: move |()| starting.set(None),
                        on_session_over,
                    }
                },
            }
        }
    }
}

/// Without a key or a click for this long, the person is no longer said to be around.
const IDLE: Duration = Duration::from_secs(5 * 60);

/// What the person's row says under their name: their status, or how to set one.
fn my_status(t: &Texts, presence: Option<&Presence>) -> String {
    match presence.and_then(|it| it.status.as_ref()) {
        Some(status) => format!("{} {}", status.emoji, status.text).trim().to_owned(),
        None => t.set_status.to_owned(),
    }
}

/// How long someone shows as typing after their latest signal.
const TYPING_SHOWN: Duration = Duration::from_secs(6);
/// How often the person tells they are still typing.
const TYPING_RENEWED: Duration = Duration::from_millis(2500);
/// How long without a key before they are no longer typing.
const TYPING_IDLE: Duration = Duration::from_millis(3500);

/// Who is typing, by name, and that they are; nothing when nobody is.
fn typing_line(t: &Texts, typers: Option<&HashMap<String, u64>>, people: &People) -> String {
    let Some(typers) = typers.filter(|typers| !typers.is_empty()) else { return String::new() };
    let mut names: Vec<&str> = typers.keys().map(|subject| people.name(subject)).collect();
    names.sort_unstable();
    let doing = if names.len() == 1 { t.typing_one } else { t.typing_many };
    format!("{} {doing}", names.join(", "))
}

/// The person's messages on their way to Timu, under the thread; one that did
/// not go can be taken back into the empty field.
#[component]
fn Pending(outgoing: Vec<Outgoing>, author: String, draft_empty: bool, on_restore: EventHandler<u32>) -> Element {
    let t = use_context::<Lang>().texts();
    if outgoing.is_empty() {
        return rsx! {};
    }
    rsx! {
        ol { class: "messages pending",
            for message in outgoing.iter() {
                li { key: "{message.key}", class: "pending-message", "data-pending": "{message.key}",
                    strong { class: "message-author", {author.clone()} }
                    if let Some(quote) = &message.quote {
                        blockquote { class: "quote",
                            strong { {(t.in_reply_to)(&quote.author)} }
                            span { class: "quote-excerpt", {quote.excerpt.clone()} }
                        }
                    }
                    if !message.message.body.is_empty() {
                        p { class: "message-body", {message.message.body.clone()} }
                    }
                    if !message.files.is_empty() {
                        ul { class: "message-files", "aria-label": t.attachments,
                            for file in message.files.iter() {
                                li { key: "{file.key}", class: "file-card",
                                    span { class: "file-name", {file.name.clone()} }
                                }
                            }
                        }
                    }
                    span { class: "send-status", role: "status",
                        if message.failed { {t.send_failed} } else { {t.sending} }
                    }
                    if message.failed {
                        button {
                            class: "restore-draft",
                            "data-action": "restore-draft",
                            disabled: !draft_empty,
                            onclick: {
                                let key = message.key;
                                move |_| on_restore.call(key)
                            },
                            {t.restore_draft}
                        }
                    }
                }
            }
        }
    }
}

/// Whom the person can mention in the conversation: the others, and in a
/// channel everyone, those around, and the directory's groups with a member
/// in it.
fn mentionable(t: &Texts, conversation: &Conversation, me: &str, people: &People) -> Vec<Mentionable> {
    let others = conversation.members.iter().filter(|member| *member != me).map(|member| Mentionable {
        name: people.name(member).to_owned(),
        username: people.username(member).to_owned(),
    });
    let mut all: Vec<Mentionable> = others.collect();
    if conversation.kind == Kind::Channel {
        all.push(Mentionable { name: t.everyone.to_owned(), username: "channel".into() });
        all.push(Mentionable { name: t.around.to_owned(), username: "here".into() });
        all.extend(
            people
                .groups_in(conversation)
                .map(|group| Mentionable { name: (t.group)(&group.name), username: group.name.clone() }),
        );
    }
    all
}

/// What the field suggests: to write to the others, or in the channel.
fn placeholder(t: &Texts, conversation: &Conversation, me: &str, people: &People) -> String {
    match &conversation.name {
        Some(name) => (t.write_in_channel)(name),
        None => (t.write_to)(&conversation.title(me, people)),
    }
}

/// A conversation in the sidebar: its mark, then its title.
#[component]
fn ConversationRow(
    conversation: Conversation,
    me: String,
    people: People,
    current: bool,
    unread: Option<Unread>,
    on_choose: EventHandler<String>,
) -> Element {
    let t = use_context::<Lang>().texts();
    let title = conversation.title(&me, &people);
    let id = conversation.id.clone();
    rsx! {
        button {
            class: match (unread.is_some(), conversation.muted) {
                (true, true) => "conversation has-unread muted",
                (true, false) => "conversation has-unread",
                (false, true) => "conversation muted",
                (false, false) => "conversation",
            },
            "data-conversation": "{conversation.id}",
            "aria-current": if current { "page" } else { "false" },
            onclick: move |_| on_choose.call(id.clone()),
            if conversation.name.is_some() {
                span { class: "conversation-mark", Svg { icon: channel_icon(&conversation) } }
            } else if conversation.is_group() {
                Group { conversation: conversation.clone(), size: 22 }
            } else {
                WithPresence { subject: conversation.peer(&me).to_owned(),
                    Avatar { name: people.name(conversation.peer(&me)).to_owned(), seed: people.username(conversation.peer(&me)).to_owned(), size: 22 }
                }
            }
            span { class: "conversation-name", {title} }
            if conversation.name.is_none() && !conversation.is_group() {
                StatusEmoji { subject: conversation.peer(&me).to_owned(), words: false }
            }
            if conversation.muted {
                span { class: "muted-mark", title: t.muted, "aria-label": t.muted, Svg { icon: Icon::BellOff } }
            }
            if let Some(counts) = &unread {
                // Mentions first: they are what the person is waited for.
                if counts.mentions > 0 {
                    b { class: "unread unread-mention", "aria-label": (t.unread_mentions)(counts.mentions),
                        "@{counts.mentions}"
                    }
                } else {
                    b { class: "unread", "aria-label": (t.unread_count)(counts.unread), "{counts.unread}" }
                }
            }
        }
    }
}

/// What the list shows unread of a conversation: nothing of the one open,
/// and only the mentions of one muted.
fn shown_unread(unread: &[Unread], conversation: &Conversation, open: Option<&str>) -> Option<Unread> {
    if open == Some(conversation.id.as_str()) {
        return None;
    }
    unread
        .iter()
        .find(|counts| counts.conversation_id == conversation.id)
        .filter(
            |counts| if conversation.muted { counts.mentions > 0 } else { counts.unread > 0 || counts.mentions > 0 },
        )
        .cloned()
}

/// Puts the newest messages of a conversation, read again, in what is shown
/// of it: those shown from the oldest of the page on give way to the page,
/// with the messages that came and the changes to the others. A page that
/// does not reach what is shown, after a long time away, starts it again.
fn merge(shown: &mut Thread, page: Page) {
    let first = page.messages.first().map(|message| message.id.as_str());
    match first.and_then(|first| shown.messages.iter().position(|message| message.id == first)) {
        Some(from) => {
            shown.messages.truncate(from);
            shown.messages.extend(page.messages);
        }
        // Every message there is, or none: nothing shown before them.
        None if !page.older => {
            shown.messages = page.messages;
            shown.older = false;
        }
        None => {
            shown.messages = page.messages;
            shown.older = true;
            shown.older_failed = false;
        }
    }
}

/// Under a conversation's title: a channel's visibility, a group's size, or
/// the other person's username.
fn subtitle(t: &Texts, conversation: &Conversation, me: &str, people: &People) -> String {
    match (&conversation.name, conversation.visibility) {
        (Some(_), Visibility::Public) => t.public_channel.to_owned(),
        (Some(_), Visibility::Private) => t.private_channel.to_owned(),
        (None, _) if conversation.is_group() => (t.member_count)(conversation.members.len()),
        (None, _) => format!("@{}", people.username(conversation.peer(me))),
    }
}

#[cfg(test)]
mod tests {
    use amana_desktop::core::timu::{Conversation, Kind, Message, Page, Unread, Visibility};

    use super::{Thread, merge, shown_unread};

    fn message(id: &str, body: &str) -> Message {
        Message {
            id: id.into(),
            author_subject: "u1".into(),
            body: body.into(),
            created_at_ms: 0,
            reply_count: 0,
            last_reply_at_ms: None,
            quote: None,
            reactions: vec![],
            attachments: vec![],
            edited_at_ms: None,
            deleted: false,
            encrypted: None,
            sealing: None,
            sealed_files: None,
        }
    }

    fn thread(ids: &[&str], older: bool) -> Thread {
        Thread {
            conversation: "c1".into(),
            messages: ids.iter().map(|id| message(id, "")).collect(),
            older,
            loading_older: false,
            older_failed: false,
        }
    }

    fn ids(thread: &Thread) -> Vec<&str> {
        thread.messages.iter().map(|message| message.id.as_str()).collect()
    }

    #[test]
    fn adds_what_came_and_keeps_the_older_messages_read() {
        let mut shown = thread(&["m1", "m2", "m3", "m4"], true);
        merge(&mut shown, Page { messages: vec![message("m3", "changed"), message("m5", "")], older: true });
        assert_eq!(ids(&shown), ["m1", "m2", "m3", "m5"]);
        assert_eq!(shown.messages[2].body, "changed");
        assert!(shown.older);
    }

    #[test]
    fn starts_again_from_a_page_that_does_not_reach_what_is_shown() {
        let mut shown = thread(&["m1", "m2"], false);
        merge(&mut shown, Page { messages: vec![message("m80", ""), message("m81", "")], older: true });
        assert_eq!(ids(&shown), ["m80", "m81"]);
        assert!(shown.older);

        let mut shown = thread(&[], false);
        merge(&mut shown, Page { messages: vec![message("m1", "")], older: false });
        assert_eq!(ids(&shown), ["m1"]);
        assert!(!shown.older);
    }

    #[test]
    fn shows_unread_but_of_the_conversation_open_and_only_mentions_when_muted() {
        let mut conversation = Conversation {
            id: "c1".into(),
            kind: Kind::Channel,
            name: Some("produit".into()),
            visibility: Visibility::Public,
            members: vec![],
            ..Default::default()
        };
        let counts = |unread, mentions| vec![Unread { conversation_id: "c1".into(), unread, mentions }];
        assert_eq!(shown_unread(&counts(3, 0), &conversation, None).map(|u| u.unread), Some(3));
        assert_eq!(shown_unread(&counts(3, 0), &conversation, Some("c1")), None);
        assert_eq!(shown_unread(&counts(0, 0), &conversation, None), None);
        conversation.muted = true;
        assert_eq!(shown_unread(&counts(3, 0), &conversation, None), None);
        assert_eq!(shown_unread(&counts(3, 1), &conversation, None).map(|u| u.mentions), Some(1));
    }
}
