//! The app's words, in each language it speaks: English and French, as the
//! web and mobile apps. The system's language chooses, English otherwise.

use amana_desktop::core::notifications::Ago;

/// A language the app speaks.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Lang {
    #[default]
    En,
    Fr,
}

impl Lang {
    /// The language of a locale such as `fr-FR`, `fr_CA.UTF-8` or `en`:
    /// French for French, English for any other.
    pub fn of_locale(locale: &str) -> Self {
        let primary = locale.split(['-', '_', '.', '@']).next().unwrap_or_default();
        if primary.eq_ignore_ascii_case("fr") { Self::Fr } else { Self::En }
    }

    /// The system's language, as the person set it.
    pub fn system() -> Self {
        sys_locale::get_locale().map_or_else(Self::default, |locale| Self::of_locale(&locale))
    }

    /// The language named on the command line: `en` or `fr`.
    pub fn named(name: &str) -> Option<Self> {
        match name {
            "en" => Some(Self::En),
            "fr" => Some(Self::Fr),
            _ => None,
        }
    }

    pub fn texts(self) -> &'static Texts {
        match self {
            Self::En => &EN,
            Self::Fr => &FR,
        }
    }
}

/// A day: its number in the month, its month from 1 and its year.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Date {
    pub day: u32,
    pub month: u32,
    pub year: i32,
}

const EN_MONTHS: [&str; 12] = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
];
const EN_SHORT_MONTHS: [&str; 12] =
    ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const FR_MONTHS: [&str; 12] = [
    "janvier",
    "février",
    "mars",
    "avril",
    "mai",
    "juin",
    "juillet",
    "août",
    "septembre",
    "octobre",
    "novembre",
    "décembre",
];
const FR_SHORT_MONTHS: [&str; 12] =
    ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."];

fn month(names: &[&'static str; 12], date: Date) -> &'static str {
    names[(date.month.clamp(1, 12) - 1) as usize]
}

/// Bytes, kilobytes or megabytes, with at most one decimal, as the web client
/// writes them; `point` is the language's decimal separator.
fn size(bytes: u64, point: char, units: [&str; 3]) -> String {
    let (value, unit) = match bytes {
        1_000_000.. => (bytes as f64 / 1_000_000.0, units[2]),
        1000.. => (bytes as f64 / 1000.0, units[1]),
        _ => (bytes as f64, units[0]),
    };
    let tenths = (value * 10.0).round() as u64;
    let number = if tenths.is_multiple_of(10) {
        format!("{}", tenths / 10)
    } else {
        format!("{}{point}{}", tenths / 10, tenths % 10)
    };
    format!("{number}\u{a0}{unit}")
}

/// Names joined as a sentence lists them: "a, b and c".
fn list(names: &[&str], and: &str, serial_comma: bool) -> String {
    match names {
        [] => String::new(),
        [one] => (*one).to_owned(),
        [rest @ .., last] => {
            let comma = if serial_comma && rest.len() > 1 { "," } else { "" };
            format!("{}{comma} {and} {last}", rest.join(", "))
        }
    }
}

/// Every text the app shows, in one language.
pub struct Texts {
    /// The rail of the apps, as assistive technologies name it.
    pub applications: &'static str,
    pub timu: &'static str,
    /// The theme button, by what it switches to.
    pub dark_theme: &'static str,
    pub light_theme: &'static str,
    /// While the session kept from last time is checked.
    pub starting: &'static str,
    pub sign_out: &'static str,
    /// Followed by the server's name.
    pub sign_out_of: &'static str,
    /// Signing in: the server first.
    pub your_server: &'static str,
    pub server_intro: &'static str,
    pub server_address: &'static str,
    pub server_example: &'static str,
    pub continue_: &'static str,
    pub finding_server: &'static str,
    /// Then the person, as the server signs them in.
    pub change_server: &'static str,
    pub username: &'static str,
    pub password: &'static str,
    pub sign_in: &'static str,
    pub signing_in: &'static str,
    pub sign_in_with_browser: &'static str,
    pub continue_in_browser: &'static str,
    pub browser_only: &'static str,
    pub finish_in_browser: &'static str,
    pub cancel: &'static str,
    /// The page the browser shows once back from the provider.
    pub browser_signed_in: &'static str,
    pub browser_failed: &'static str,
    /// The session ended while the app was open.
    pub session_over: &'static str,
    /// Timu.
    pub conversations: &'static str,
    pub loading: &'static str,
    pub timu_unavailable: &'static str,
    pub retry: &'static str,
    pub no_conversations: &'static str,
    pub choose_conversation: &'static str,
    /// The sidebar's sections.
    pub channels: &'static str,
    pub direct_messages: &'static str,
    /// Under a conversation's title: what it is.
    pub public_channel: &'static str,
    pub private_channel: &'static str,
    pub member_count: fn(usize) -> String,
    /// Beside a conversation in the list: what is unread in it.
    pub unread_count: fn(u32) -> String,
    pub unread_mentions: fn(u32) -> String,
    /// On an instance not shown: messages wait there.
    pub unread_elsewhere: &'static str,
    /// What a channel's messages name beyond people, with @channel, @here and
    /// a group's name.
    pub everyone: &'static str,
    pub around: &'static str,
    pub group: fn(&str) -> String,
    /// Reacting to a message.
    pub react: &'static str,
    pub react_with: fn(&str) -> String,
    pub more_emoji: &'static str,
    pub close: &'static str,
    /// Searching Timu: colleagues, and messages.
    pub global_search: &'static str,
    pub search_hint: &'static str,
    pub more_people: &'static str,
    pub search_messages: &'static str,
    pub searching: &'static str,
    /// Who is around, and what they say they are up to.
    pub active: &'static str,
    pub away: &'static str,
    pub set_status: &'static str,
    pub status_emoji: &'static str,
    pub status_text: &'static str,
    pub status_presets: [(&'static str, &'static str); 5],
    pub status_clear_after: &'static str,
    pub status_never: &'static str,
    pub status_minutes: fn(u32) -> String,
    pub status_today: &'static str,
    pub status_this_week: &'static str,
    pub status_clear: &'static str,
    pub appear_away: &'static str,
    pub appear_away_hint: &'static str,
    /// A channel's details, and why the person cannot write in it.
    pub channel_details: &'static str,
    pub members: &'static str,
    pub manager: &'static str,
    pub leave_channel: &'static str,
    pub archived: &'static str,
    pub announcements: &'static str,
    /// How the person hears a conversation.
    pub notify_preferences: &'static str,
    pub notify_for: fn(&str) -> String,
    pub notify_all: &'static str,
    pub notify_all_hint: &'static str,
    pub notify_mentions: &'static str,
    pub notify_mentions_hint: &'static str,
    pub notify_none: &'static str,
    pub notify_none_hint: &'static str,
    pub notify_default: &'static str,
    pub mute: &'static str,
    pub mute_hint: &'static str,
    pub muted: &'static str,
    /// A notification's title: who wrote, and where.
    pub notif_message: fn(&str, &str) -> String,
    pub notif_mention: fn(&str, &str) -> String,
    pub notif_reply: fn(&str, &str) -> String,
    pub notif_quoted_reply: fn(&str, &str) -> String,
    pub notif_conversation: &'static str,
    /// What a notification offers.
    pub notif_open: &'static str,
    /// The notifications' panel, from the bell in the rail.
    pub notifications: &'static str,
    pub notifications_new: fn(usize) -> String,
    pub no_notifications: &'static str,
    pub no_notifications_hint: &'static str,
    pub notif_mark_all_read: &'static str,
    pub notif_unread: &'static str,
    /// How long ago, as the web client says it.
    pub ago: fn(Ago) -> String,
    /// Who is typing in the conversation open: their names, then this.
    pub typing_one: &'static str,
    pub typing_many: &'static str,
    /// The Amana instances the app is signed in to, in the rail.
    pub instances: &'static str,
    pub add_instance: &'static str,
    pub back_to_instances: &'static str,
    /// Starting a conversation: browsing and creating channels, writing to colleagues.
    pub browse_channels: &'static str,
    pub create_channel: &'static str,
    pub new_conversation: &'static str,
    pub find_channel: &'static str,
    pub no_public_channels: &'static str,
    pub no_public_channels_hint: &'static str,
    pub create_hint: &'static str,
    pub join: &'static str,
    pub channel_failed: &'static str,
    pub channel_name: &'static str,
    pub channel_placeholder: &'static str,
    pub channel_name_hint: &'static str,
    pub name_too_long: &'static str,
    pub description: &'static str,
    pub description_hint: &'static str,
    pub description_too_long: &'static str,
    pub visibility: &'static str,
    pub private_hint: &'static str,
    pub public_hint: &'static str,
    pub add_members: &'static str,
    pub find_colleague: &'static str,
    pub pick_colleagues: &'static str,
    pub to: &'static str,
    pub colleagues: &'static str,
    pub no_colleagues: &'static str,
    pub no_results: fn(&str) -> String,
    pub remove_recipient: fn(&str) -> String,
    pub start: &'static str,
    pub start_group: &'static str,
    pub open_failed: &'static str,
    /// The emoji picker.
    pub find_emoji: &'static str,
    pub recent_emoji: &'static str,
    pub our_emoji: &'static str,
    pub no_emoji: fn(&str) -> String,
    /// Changing and deleting a message.
    pub edit: &'static str,
    pub edited: &'static str,
    pub edited_at: fn(&str) -> String,
    pub edit_hint: &'static str,
    pub edit_failed: &'static str,
    pub save: &'static str,
    pub delete: &'static str,
    pub deleted: &'static str,
    pub deleted_quote: &'static str,
    pub delete_message: &'static str,
    pub delete_failed: &'static str,
    /// A conversation without messages.
    pub first_message: &'static str,
    pub older_messages: &'static str,
    /// The messages, as assistive technologies name the list.
    pub history: &'static str,
    pub attachments: &'static str,
    /// A message quoting another, by its author's name.
    pub in_reply_to: fn(&str) -> String,
    /// A reaction: the names of who put it, the person as "you", and the emoji.
    pub reacted_by: fn(&[&str], &str) -> String,
    pub you: &'static str,
    /// A message's thread: how many replies, and when the last came, today or before.
    pub reply_count: fn(u32) -> String,
    pub last_reply: fn(&str, bool) -> String,
    /// A file's size, from its bytes.
    pub file_size: fn(u64) -> String,
    /// Writing: the field, as assistive technologies name it, and what it
    /// suggests in a direct conversation and in a channel.
    pub write: &'static str,
    pub write_to: fn(&str) -> String,
    pub write_in_channel: fn(&str) -> String,
    pub send: &'static str,
    pub emoji: &'static str,
    /// Attaching files to the message.
    pub attach: &'static str,
    pub remove_file: fn(&str) -> String,
    pub uploading: fn(&str) -> String,
    pub file_too_big: fn(&str) -> String,
    pub file_infected: fn(&str) -> String,
    pub file_failed: fn(&str) -> String,
    /// A file received: opened, or not.
    pub open_file: fn(&str) -> String,
    pub file_open_failed: fn(&str) -> String,
    pub too_many_files: &'static str,
    pub drop_files: &'static str,
    /// Voice messages: the file's name, the recorder's actions and states.
    pub voice_name: &'static str,
    pub voice_play: &'static str,
    pub voice_stop_playing: &'static str,
    pub voice_start: &'static str,
    pub voice_stop: &'static str,
    pub voice_recording: &'static str,
    pub voice_waiting: &'static str,
    pub voice_error: &'static str,
    pub mention_someone: &'static str,
    /// Answering a message: its action, and the quote over the field.
    pub reply: &'static str,
    pub reply_to: fn(&str) -> String,
    pub cancel_reply: &'static str,
    pub message_actions: &'static str,
    pub keyboard: &'static str,
    pub message_too_long: &'static str,
    /// A message on its way, or that did not go.
    pub sending: &'static str,
    pub send_failed: &'static str,
    pub restore_draft: &'static str,
    /// The day the messages under it were sent: today, or its date.
    pub today: &'static str,
    pub long_date: fn(Date) -> String,
    /// A date of this year, in few words.
    pub short_date: fn(Date) -> String,
    /// When a message was sent (chrono's format): its time, and its date and time.
    pub time_format: &'static str,
    pub date_time_format: &'static str,
    /// Why signing in did not work.
    pub invalid_address: &'static str,
    pub unreachable: &'static str,
    pub not_amana: &'static str,
    pub no_browser: &'static str,
    pub too_long: &'static str,
    pub refused: &'static str,
    pub provider_unreachable: &'static str,
    pub no_sign_in: &'static str,
    pub wrong_credentials: &'static str,
    pub too_many_attempts: &'static str,
    pub account_needs_browser: &'static str,
    pub provider_needs_browser: &'static str,
}

static EN: Texts = Texts {
    applications: "Applications",
    timu: "Timu",
    dark_theme: "Dark theme",
    light_theme: "Light theme",
    starting: "Signing in…",
    sign_out: "Sign out",
    sign_out_of: "Sign out of",
    your_server: "Your Amana server",
    server_intro: "Enter the address where you open Amana in your browser.",
    server_address: "Server address",
    server_example: "amana.example.com",
    continue_: "Continue",
    finding_server: "Looking for the server…",
    change_server: "Change server",
    username: "Username",
    password: "Password",
    sign_in: "Sign in",
    signing_in: "Signing in…",
    sign_in_with_browser: "Sign in with the browser",
    continue_in_browser: "Continue in the browser",
    browser_only: "This server signs you in in your browser.",
    finish_in_browser: "Finish signing in in your browser.",
    cancel: "Cancel",
    browser_signed_in: "You’re signed in. You can close this tab and go back to Amana.",
    browser_failed: "Signing in didn’t go through. Go back to Amana to try again.",
    session_over: "Your session has ended. Sign in again.",
    conversations: "Conversations",
    loading: "Loading…",
    timu_unavailable: "Timu isn’t answering. Try again.",
    retry: "Try again",
    no_conversations: "No conversations yet.",
    choose_conversation: "Choose a conversation.",
    channels: "Channels",
    direct_messages: "Direct messages",
    public_channel: "Public channel",
    private_channel: "Private channel",
    member_count: |count| if count == 1 { "1 member".into() } else { format!("{count} members") },
    unread_count: |count| if count == 1 { "1 unread message".into() } else { format!("{count} unread messages") },
    unread_mentions: |count| if count == 1 { "1 unread mention".into() } else { format!("{count} unread mentions") },
    unread_elsewhere: "Unread messages",
    everyone: "Everyone in the channel",
    around: "Members around",
    group: |name| format!("Group {name}"),
    global_search: "Search Timu",
    search_hint: "Person or message…",
    more_people: "More colleagues",
    search_messages: "Messages",
    searching: "Searching…",
    active: "Active",
    away: "Away",
    set_status: "Set a status",
    status_emoji: "Emoji",
    status_text: "What are you up to?",
    status_presets: [
        ("🗓️", "In a meeting"),
        ("🚌", "Commuting"),
        ("🤒", "Out sick"),
        ("🌴", "On holiday"),
        ("🏠", "Working remotely"),
    ],
    status_clear_after: "Clear after",
    status_never: "Don’t clear",
    status_minutes: |n| match n {
        60 => "1 hour".into(),
        n if n < 60 => format!("{n} minutes"),
        n => format!("{} hours", n / 60),
    },
    status_today: "Today",
    status_this_week: "This week",
    status_clear: "Clear status",
    appear_away: "Appear away",
    appear_away_hint: "Others see you away, even while Amana is open.",
    channel_details: "Channel details",
    members: "Members",
    manager: "Manager",
    leave_channel: "Leave channel",
    archived: "This channel is archived: it can be read, not written to.",
    announcements: "Only managers post here. Reply to an announcement in its thread.",
    notify_preferences: "Notification preferences",
    notify_for: |name| format!("Notifications for {name}"),
    notify_all: "All new messages",
    notify_all_hint: "You hear of every message.",
    notify_mentions: "Mentions and replies",
    notify_mentions_hint: "When someone names you with @, or replies where you wrote.",
    notify_none: "Nothing",
    notify_none_hint: "No notifications from this conversation.",
    notify_default: "default",
    mute: "Mute",
    mute_hint: "No notifications, and the conversation steps back in the list.",
    muted: "Muted",
    notif_message: |author, place| format!("{author} in {place}"),
    notif_mention: |author, place| format!("{author} mentioned you in {place}"),
    notif_reply: |author, place| format!("{author} replied in a thread in {place}"),
    notif_quoted_reply: |author, place| format!("{author} replied to your message in {place}"),
    notif_conversation: "a conversation",
    notif_open: "Open",
    notifications: "Notifications",
    notifications_new: |count| format!("Notifications, {count} new"),
    no_notifications: "Nothing new",
    no_notifications_hint: "Mentions and messages show up here.",
    notif_mark_all_read: "Mark all as read",
    notif_unread: "Unread",
    ago: |ago| match ago {
        Ago::Now => "this minute".into(),
        Ago::Minutes(n) => format!("{n} min. ago"),
        Ago::Hours(n) => format!("{n} hr. ago"),
        Ago::Days(1) => "yesterday".into(),
        Ago::Days(n) => format!("{n} days ago"),
    },
    typing_one: "is typing…",
    typing_many: "are typing…",
    instances: "Amana instances",
    add_instance: "Add an Amana instance",
    back_to_instances: "Back",
    browse_channels: "Browse channels",
    create_channel: "Create a channel",
    new_conversation: "New conversation",
    find_channel: "Find a channel",
    no_public_channels: "No public channels to join.",
    no_public_channels_hint: "Create one, or ask a colleague to add you to a private channel.",
    create_hint: "Can’t find the right channel?",
    join: "Join",
    channel_failed: "This action failed. Check your access and try again.",
    channel_name: "Channel name",
    channel_placeholder: "e.g. website-project",
    channel_name_hint: "A short name that says what the channel is about.",
    name_too_long: "The name is too long.",
    description: "Description",
    description_hint: "What the channel is for: shown under its name.",
    description_too_long: "At most 1,000 characters.",
    visibility: "Visibility",
    private_hint: "Only people added to this channel can see it and read its messages.",
    public_hint: "Anyone in the organization can join and read the channel history.",
    add_members: "Add members",
    find_colleague: "Find a colleague",
    pick_colleagues: "Choose one or more colleagues: with several, the conversation brings the whole group together.",
    to: "To",
    colleagues: "Colleagues",
    no_colleagues: "No colleagues available.",
    no_results: |query| format!("No results for “{query}”"),
    remove_recipient: |name| format!("Remove {name}"),
    start: "Open the conversation",
    start_group: "Create the group conversation",
    open_failed: "Unable to open this conversation.",
    react: "React",
    react_with: |emoji| format!("React with {emoji}"),
    more_emoji: "More emoji",
    close: "Close",
    find_emoji: "Search emoji",
    recent_emoji: "Recent",
    our_emoji: "Organization emoji",
    no_emoji: |query| format!("No results for “{query}”"),
    edit: "Edit",
    edited: "(edited)",
    edited_at: |when| format!("Edited {when}"),
    edit_hint: "Enter to save, Escape to cancel",
    edit_failed: "The message could not be changed.",
    save: "Save",
    delete: "Delete",
    deleted: "This message was deleted.",
    deleted_quote: "Deleted message",
    delete_message: "Delete this message? It goes for everyone.",
    delete_failed: "The message could not be deleted.",
    first_message: "Write the first message.",
    older_messages: "Older messages",
    history: "Conversation history",
    attachments: "Attached files",
    in_reply_to: |name| format!("In reply to {name}"),
    reacted_by: |names, emoji| format!("{}: {emoji}", list(names, "and", true)),
    you: "you",
    reply_count: |count| if count == 1 { "1 reply".into() } else { format!("{count} replies") },
    last_reply: |when, today| if today { format!("last at {when}") } else { format!("last on {when}") },
    file_size: |bytes| size(bytes, '.', ["byte", "kB", "MB"]),
    write: "Write a message…",
    write_to: |title| format!("Message {title}…"),
    write_in_channel: |name| format!("Message #{name}…"),
    send: "Send",
    emoji: "Add an emoji",
    attach: "Attach files",
    remove_file: |name| format!("Remove {name}"),
    uploading: |name| format!("Sending {name}…"),
    file_too_big: |name| format!("{name} is over 25 MB."),
    file_infected: |name| format!("{name} was refused by the antivirus."),
    file_failed: |name| format!("{name} could not be sent."),
    open_file: |name| format!("Open {name}"),
    file_open_failed: |name| format!("{name} could not be opened."),
    too_many_files: "At most 10 files per message.",
    drop_files: "Drop the files to attach them",
    voice_name: "Voice message",
    voice_play: "Play voice message",
    voice_stop_playing: "Stop playing",
    voice_start: "Record a voice message",
    voice_stop: "Finish recording",
    voice_recording: "Recording…",
    voice_waiting: "Accessing microphone…",
    voice_error: "Could not record. Check the microphone and its access.",
    mention_someone: "Mention someone",
    reply: "Reply",
    reply_to: |name| format!("Reply to {name}"),
    cancel_reply: "Cancel reply",
    message_actions: "Message actions",
    keyboard: "Enter to send · Shift + Enter for a new line",
    message_too_long: "The message exceeds the 16 KiB limit.",
    sending: "Sending…",
    send_failed: "The message couldn’t be sent.",
    restore_draft: "Restore draft",
    today: "Today",
    long_date: |date| format!("{} {}, {}", month(&EN_MONTHS, date), date.day, date.year),
    short_date: |date| format!("{} {}", month(&EN_SHORT_MONTHS, date), date.day),
    time_format: "%H:%M",
    date_time_format: "%b %-d, %Y, %H:%M",
    invalid_address: "This address isn’t valid.",
    unreachable: "Can’t reach this address. Check it, and your connection.",
    not_amana: "No Amana server answers at this address.",
    no_browser: "Can’t open the browser.",
    too_long: "Signing in took too long. Try again.",
    refused: "Sign-in was refused.",
    provider_unreachable: "Can’t reach the identity provider. Check your connection.",
    no_sign_in: "This server doesn’t let you sign in from the app yet.",
    wrong_credentials: "Wrong username or password.",
    too_many_attempts: "Too many attempts. Wait a minute and try again.",
    account_needs_browser: "Your account needs one more step, such as changing a temporary password. Continue in the browser.",
    provider_needs_browser: "Your organization asks you to sign in in the browser.",
};

static FR: Texts = Texts {
    applications: "Applications",
    timu: "Timu",
    dark_theme: "Thème sombre",
    light_theme: "Thème clair",
    starting: "Connexion…",
    sign_out: "Se déconnecter",
    sign_out_of: "Se déconnecter de",
    your_server: "Votre instance Amana",
    server_intro: "Saisissez l’adresse où vous ouvrez Amana dans votre navigateur.",
    server_address: "Adresse de l’instance",
    server_example: "amana.exemple.fr",
    continue_: "Continuer",
    finding_server: "Recherche de l’instance…",
    change_server: "Changer d’instance",
    username: "Identifiant",
    password: "Mot de passe",
    sign_in: "Se connecter",
    signing_in: "Connexion en cours…",
    sign_in_with_browser: "Se connecter avec le navigateur",
    continue_in_browser: "Continuer dans le navigateur",
    browser_only: "Cette instance vous connecte dans votre navigateur.",
    finish_in_browser: "Terminez la connexion dans votre navigateur.",
    cancel: "Annuler",
    browser_signed_in: "Vous êtes connecté. Vous pouvez fermer cet onglet et revenir dans Amana.",
    browser_failed: "La connexion n’a pas abouti. Revenez dans Amana pour réessayer.",
    session_over: "Votre session a pris fin. Reconnectez-vous.",
    conversations: "Conversations",
    loading: "Chargement…",
    timu_unavailable: "Timu ne répond pas. Réessayez.",
    retry: "Réessayer",
    no_conversations: "Aucune conversation pour l’instant.",
    choose_conversation: "Choisissez une conversation.",
    channels: "Canaux",
    direct_messages: "Messages directs",
    public_channel: "Canal public",
    private_channel: "Canal privé",
    member_count: |count| if count > 1 { format!("{count} membres") } else { format!("{count} membre") },
    unread_count: |count| if count > 1 { format!("{count} messages non lus") } else { "1 message non lu".into() },
    unread_mentions: |count| if count > 1 { format!("{count} mentions non lues") } else { "1 mention non lue".into() },
    unread_elsewhere: "Messages non lus",
    everyone: "Tous les membres du canal",
    around: "Les membres présents",
    group: |name| format!("Groupe {name}"),
    global_search: "Rechercher dans Timu",
    search_hint: "Collègue ou message…",
    more_people: "Plus de collègues",
    search_messages: "Messages",
    searching: "Recherche en cours…",
    active: "Actif",
    away: "Absent",
    set_status: "Définir un statut",
    status_emoji: "Emoji",
    status_text: "Que faites-vous ?",
    status_presets: [
        ("🗓️", "En réunion"),
        ("🚌", "En déplacement"),
        ("🤒", "Malade"),
        ("🌴", "En congé"),
        ("🏠", "En télétravail"),
    ],
    status_clear_after: "Effacer après",
    status_never: "Ne pas effacer",
    status_minutes: |n| match n {
        60 => "1 heure".into(),
        n if n < 60 => format!("{n} minutes"),
        n => format!("{} heures", n / 60),
    },
    status_today: "Aujourd’hui",
    status_this_week: "Cette semaine",
    status_clear: "Effacer le statut",
    appear_away: "Apparaître absent",
    appear_away_hint: "Les autres vous voient absent, même quand Amana est ouvert.",
    channel_details: "Détails du canal",
    members: "Membres",
    manager: "Gestionnaire",
    leave_channel: "Quitter le canal",
    archived: "Ce canal est archivé : on peut le lire, plus y écrire.",
    announcements: "Seuls les gestionnaires publient ici. Répondez à une annonce dans son fil.",
    notify_preferences: "Préférences de notification",
    notify_for: |name| format!("Notifications de {name}"),
    notify_all: "Tous les nouveaux messages",
    notify_all_hint: "Chaque message vous est signalé.",
    notify_mentions: "Mentions et réponses",
    notify_mentions_hint: "Quand on vous nomme avec @, ou qu’on répond là où vous avez écrit.",
    notify_none: "Rien",
    notify_none_hint: "Aucune notification de cette conversation.",
    notify_default: "par défaut",
    mute: "Mettre en sourdine",
    mute_hint: "Aucune notification, et la conversation passe au second plan dans la liste.",
    muted: "En sourdine",
    notif_message: |author, place| format!("{author} dans {place}"),
    notif_mention: |author, place| format!("{author} vous a mentionné dans {place}"),
    notif_reply: |author, place| format!("{author} a répondu dans un fil de {place}"),
    notif_quoted_reply: |author, place| format!("{author} a répondu à votre message dans {place}"),
    notif_conversation: "une discussion",
    notif_open: "Ouvrir",
    notifications: "Notifications",
    notifications_new: |count| {
        if count == 1 { "Notifications, 1 nouvelle".into() } else { format!("Notifications, {count} nouvelles") }
    },
    no_notifications: "Rien de nouveau",
    no_notifications_hint: "Les mentions et les messages arrivent ici.",
    notif_mark_all_read: "Tout marquer comme lu",
    notif_unread: "Non lu",
    ago: |ago| match ago {
        Ago::Now => "cette minute-ci".into(),
        Ago::Minutes(n) => format!("il y a {n} min"),
        Ago::Hours(n) => format!("il y a {n} h"),
        Ago::Days(1) => "hier".into(),
        Ago::Days(n) => format!("il y a {n} j"),
    },
    typing_one: "est en train d’écrire…",
    typing_many: "sont en train d’écrire…",
    instances: "Instances Amana",
    add_instance: "Ajouter une instance Amana",
    back_to_instances: "Retour",
    browse_channels: "Parcourir les canaux",
    create_channel: "Créer un canal",
    new_conversation: "Nouvelle discussion",
    find_channel: "Rechercher un canal",
    no_public_channels: "Aucun canal public à rejoindre.",
    no_public_channels_hint: "Créez-en un, ou demandez à un collègue de vous ajouter à un canal privé.",
    create_hint: "Vous ne trouvez pas le bon canal ?",
    join: "Rejoindre",
    channel_failed: "L’action a échoué. Vérifiez vos accès et réessayez.",
    channel_name: "Nom du canal",
    channel_placeholder: "ex. projet-site",
    channel_name_hint: "Un nom court, qui dit de quoi on parle dans ce canal.",
    name_too_long: "Le nom est trop long.",
    description: "Description",
    description_hint: "À quoi sert le canal : elle s’affiche sous son nom.",
    description_too_long: "1 000 caractères au plus.",
    visibility: "Visibilité",
    private_hint: "Seules les personnes ajoutées peuvent voir le canal et ses messages.",
    public_hint: "Toute personne de l’organisation peut rejoindre le canal et lire son historique.",
    add_members: "Ajouter des membres",
    find_colleague: "Rechercher un collègue",
    pick_colleagues: "Choisissez un ou plusieurs collègues : à plusieurs, la discussion réunit tout le groupe.",
    to: "À",
    colleagues: "Collègues",
    no_colleagues: "Aucun collègue disponible.",
    no_results: |query| format!("Aucun résultat pour « {query} »"),
    remove_recipient: |name| format!("Retirer {name}"),
    start: "Ouvrir la discussion",
    start_group: "Créer la discussion de groupe",
    open_failed: "Impossible d’ouvrir cette discussion.",
    react: "Réagir",
    react_with: |emoji| format!("Réagir avec {emoji}"),
    more_emoji: "Plus d’emojis",
    close: "Fermer",
    find_emoji: "Rechercher un emoji",
    recent_emoji: "Récents",
    our_emoji: "Emojis de l’organisation",
    no_emoji: |query| format!("Aucun résultat pour « {query} »"),
    edit: "Modifier",
    edited: "(modifié)",
    edited_at: |when| format!("Modifié le {when}"),
    edit_hint: "Entrée pour enregistrer, Échap pour annuler",
    edit_failed: "Le message n’a pas pu être modifié.",
    save: "Enregistrer",
    delete: "Supprimer",
    deleted: "Ce message a été supprimé.",
    deleted_quote: "Message supprimé",
    delete_message: "Supprimer ce message ? Il disparaît pour tout le monde.",
    delete_failed: "Le message n’a pas pu être supprimé.",
    first_message: "Écrivez le premier message.",
    older_messages: "Messages plus anciens",
    history: "Historique de la discussion",
    attachments: "Fichiers joints",
    in_reply_to: |name| format!("En réponse à {name}"),
    reacted_by: |names, emoji| format!("{}\u{a0}: {emoji}", list(names, "et", false)),
    you: "vous",
    reply_count: |count| if count > 1 { format!("{count} réponses") } else { "1 réponse".into() },
    last_reply: |when, today| if today { format!("dernière à {when}") } else { format!("dernière le {when}") },
    file_size: |bytes| size(bytes, ',', ["octet", "ko", "Mo"]),
    write: "Écrire un message…",
    write_to: |title| format!("Écrire à {title}…"),
    write_in_channel: |name| format!("Écrire dans #{name}…"),
    send: "Envoyer",
    emoji: "Ajouter un émoji",
    attach: "Joindre des fichiers",
    remove_file: |name| format!("Retirer {name}"),
    uploading: |name| format!("Envoi de {name}…"),
    file_too_big: |name| format!("{name} dépasse 25 Mo."),
    file_infected: |name| format!("{name} a été refusé par l’antivirus."),
    file_failed: |name| format!("{name} n’a pas pu être envoyé."),
    open_file: |name| format!("Ouvrir {name}"),
    file_open_failed: |name| format!("{name} n’a pas pu être ouvert."),
    too_many_files: "Dix fichiers au plus par message.",
    drop_files: "Déposez les fichiers pour les joindre",
    voice_name: "Message vocal",
    voice_play: "Écouter le message vocal",
    voice_stop_playing: "Arrêter la lecture",
    voice_start: "Enregistrer un message vocal",
    voice_stop: "Terminer l’enregistrement",
    voice_recording: "Enregistrement…",
    voice_waiting: "Accès au micro…",
    voice_error: "Enregistrement impossible. Vérifiez le micro et son accès.",
    mention_someone: "Mentionner quelqu’un",
    reply: "Répondre",
    reply_to: |name| format!("Répondre à {name}"),
    cancel_reply: "Annuler la réponse",
    message_actions: "Actions du message",
    keyboard: "Entrée pour envoyer · Maj + Entrée pour aller à la ligne",
    message_too_long: "Le message dépasse la limite de 16 Kio.",
    sending: "Envoi…",
    send_failed: "Le message n’a pas pu être envoyé.",
    restore_draft: "Reprendre le brouillon",
    today: "Aujourd’hui",
    long_date: |date| format!("{} {} {}", date.day, month(&FR_MONTHS, date), date.year),
    short_date: |date| format!("{} {}", date.day, month(&FR_SHORT_MONTHS, date)),
    time_format: "%H:%M",
    date_time_format: "%d/%m/%Y %H:%M",
    invalid_address: "Cette adresse n’est pas valide.",
    unreachable: "Impossible de joindre cette adresse. Vérifiez-la, ainsi que votre connexion.",
    not_amana: "Aucune instance Amana ne répond à cette adresse.",
    no_browser: "Impossible d’ouvrir le navigateur.",
    too_long: "La connexion a pris trop de temps. Réessayez.",
    refused: "La connexion a été refusée.",
    provider_unreachable: "Connexion au fournisseur d’identité impossible. Vérifiez votre connexion.",
    no_sign_in: "Cette instance ne permet pas encore de se connecter depuis l’application.",
    wrong_credentials: "Identifiant ou mot de passe incorrect.",
    too_many_attempts: "Trop de tentatives. Patientez une minute avant de réessayer.",
    account_needs_browser: "Votre compte demande une étape de plus, par exemple changer un mot de passe temporaire. Continuez dans le navigateur.",
    provider_needs_browser: "Votre organisation demande de se connecter dans le navigateur.",
};

#[cfg(test)]
mod tests {
    use super::{Date, Lang};

    #[test]
    fn speaks_french_to_french_locales_and_english_to_the_others() {
        for locale in ["fr", "fr-FR", "fr_CA.UTF-8", "FR-be", "fr@euro"] {
            assert_eq!(Lang::of_locale(locale), Lang::Fr, "{locale}");
        }
        for locale in ["en-US", "de-DE", "", "C", "POSIX", "frr"] {
            assert_eq!(Lang::of_locale(locale), Lang::En, "{locale}");
        }
    }

    #[test]
    fn takes_a_language_by_name() {
        assert_eq!(Lang::named("fr"), Some(Lang::Fr));
        assert_eq!(Lang::named("en"), Some(Lang::En));
        assert_eq!(Lang::named("de"), None);
    }

    #[test]
    fn writes_dates_sizes_and_lists_as_the_web_client() {
        let (en, fr) = (Lang::En.texts(), Lang::Fr.texts());
        let date = Date { day: 1, month: 12, year: 2026 };
        assert_eq!(((en.long_date)(date), (fr.long_date)(date)), ("December 1, 2026".into(), "1 décembre 2026".into()));
        assert_eq!(((en.short_date)(date), (fr.short_date)(date)), ("Dec 1".into(), "1 déc.".into()));
        assert_eq!((en.file_size)(512), "512\u{a0}byte");
        assert_eq!((en.file_size)(2048), "2\u{a0}kB");
        assert_eq!((fr.file_size)(1_550_000), "1,6\u{a0}Mo");
        assert_eq!((en.reacted_by)(&["you", "Hugo", "Camille"], "👀"), "you, Hugo, and Camille: 👀");
        assert_eq!((en.reacted_by)(&["you", "Hugo"], "👀"), "you and Hugo: 👀");
        assert_eq!((fr.reacted_by)(&["vous", "Hugo", "Camille"], "👀"), "vous, Hugo et Camille\u{a0}: 👀");
        assert_eq!(((fr.member_count)(1), (fr.member_count)(3)), ("1 membre".into(), "3 membres".into()));
    }
}
