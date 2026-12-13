//! Who or what a row stands for, drawn as the web client draws it: a person
//! by their initials on a color of their own, a channel by its mark, a group
//! by how many others are in it.

use amana_desktop::core::timu::{Conversation, People, Visibility};
use dioxus::prelude::*;

use super::icons::{Icon, Svg};

/// A person's initials, on a hue taken from `seed`: the same person has the
/// same color here as in the web client, which takes it from their username.
#[component]
pub fn Avatar(name: String, seed: String, size: u32) -> Element {
    rsx! {
        span {
            class: "avatar",
            style: "--avatar-hue: {hue_of(&seed)}; --avatar-size: {size}px",
            "aria-hidden": "true",
            {initials(&name)}
        }
    }
}

/// A conversation's badge: a channel's mark, a group's count, or the other
/// person's avatar.
#[component]
pub fn Badge(conversation: Conversation, me: String, people: People, size: u32) -> Element {
    if conversation.name.is_some() {
        rsx! {
            span { class: "channel-badge", style: "--badge-size: {size}px", "aria-hidden": "true",
                Svg { icon: channel_icon(&conversation) }
            }
        }
    } else if conversation.is_group() {
        rsx! { Group { conversation, size } }
    } else {
        let peer = conversation.peer(&me);
        rsx! {
            Avatar { name: conversation.title(&me, &people), seed: people.username(peer).to_owned(), size }
        }
    }
}

/// A direct conversation of more than two: how many others are in it.
#[component]
pub fn Group(conversation: Conversation, size: u32) -> Element {
    rsx! {
        span { class: "group-badge", style: "--badge-size: {size}px", "aria-hidden": "true",
            {(conversation.members.len().saturating_sub(1)).to_string()}
        }
    }
}

/// A public channel's mark, or a private one's.
pub fn channel_icon(conversation: &Conversation) -> Icon {
    match conversation.visibility {
        Visibility::Public => Icon::Hash,
        Visibility::Private => Icon::LockKeyhole,
    }
}

/// The first letters of the first and last names, or the first two letters
/// of a single name, in capitals.
pub fn initials(name: &str) -> String {
    let parts: Vec<&str> = name.split_whitespace().collect();
    let letters: String = match parts.as_slice() {
        [] => String::new(),
        [one] => one.chars().take(2).collect(),
        [first, .., last] => first.chars().take(1).chain(last.chars().take(1)).collect(),
    };
    letters.to_uppercase()
}

/// A hue from 0 to 359, as the web client computes it from the same text:
/// over its characters, each by its first UTF-16 code unit.
pub fn hue_of(seed: &str) -> u32 {
    seed.chars().fold(0, |hash, c| {
        let unit = c.encode_utf16(&mut [0; 2])[0];
        (hash * 31 + u32::from(unit)) % 360
    })
}

#[cfg(test)]
mod tests {
    use super::{hue_of, initials};

    #[test]
    fn takes_initials_as_the_web_client() {
        assert_eq!(initials("Camille Laurent"), "CL");
        assert_eq!(initials("Jean Pierre de la Fontaine"), "JF");
        assert_eq!(initials("hugo"), "HU");
        assert_eq!(initials("  élodie  "), "ÉL");
        assert_eq!(initials(""), "");
    }

    #[test]
    fn colors_a_person_as_the_web_client() {
        // hueOf('camille') and hueOf('hugo') in client/src/format.ts.
        assert_eq!(hue_of("camille"), 187);
        assert_eq!(hue_of("hugo"), 285);
        assert_eq!(hue_of(""), 0);
    }
}
