//! The icons the web client draws with Lucide (ISC license), as SVG.

use dioxus::prelude::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Icon {
    AtSign,
    Bell,
    BellOff,
    Check,
    Compass,
    FileText,
    Globe,
    Hash,
    LockKeyhole,
    LogOut,
    MessageSquareText,
    MessagesSquare,
    Mic,
    Moon,
    Paperclip,
    Pencil,
    Play,
    Plus,
    Reply,
    Search,
    Send,
    Settings,
    Smile,
    SmilePlus,
    Square,
    Sun,
    Trash,
    X,
}

/// An icon, sized by the `icon` class and drawn in the text's color, hidden
/// from assistive technologies: the control around it carries the name.
///
/// Its strokes are set as attributes, as Lucide does: Blitz draws inline
/// SVG without the page's stylesheet.
#[component]
pub fn Svg(icon: Icon) -> Element {
    rsx! {
        svg {
            class: "icon",
            view_box: "0 0 24 24",
            fill: "none",
            stroke: "currentColor",
            stroke_width: "1.8",
            stroke_linecap: "round",
            stroke_linejoin: "round",
            "aria-hidden": "true",
            match icon {
                Icon::AtSign => rsx! {
                    circle { cx: "12", cy: "12", r: "4" }
                    path { d: "M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8" }
                },
                Icon::MessagesSquare => rsx! {
                    path { d: "M16 10a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 14.286V4a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" }
                    path { d: "M20 9a2 2 0 0 1 2 2v10.286a.71.71 0 0 1-1.212.502l-2.202-2.202A2 2 0 0 0 17.172 19H10a2 2 0 0 1-2-2v-1" }
                },
                Icon::Bell => rsx! {
                    path { d: "M10.268 21a2 2 0 0 0 3.464 0" }
                    path { d: "M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326" }
                },
                Icon::BellOff => rsx! {
                    path { d: "M10.268 21a2 2 0 0 0 3.464 0" }
                    path { d: "M17 17H4a1 1 0 0 1-.74-1.673C4.59 13.956 6 12.499 6 8a6 6 0 0 1 .258-1.742" }
                    path { d: "m2 2 20 20" }
                    path { d: "M8.668 3.01A6 6 0 0 1 18 8c0 2.687.77 4.653 1.707 6.05" }
                },
                Icon::Check => rsx! {
                    path { d: "M20 6 9 17l-5-5" }
                },
                Icon::Compass => rsx! {
                    path { d: "m16.24 7.76-2.12 6.36-6.36 2.12 2.12-6.36 6.36-2.12z" }
                    circle { cx: "12", cy: "12", r: "10" }
                },
                Icon::Globe => rsx! {
                    circle { cx: "12", cy: "12", r: "10" }
                    path { d: "M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20" }
                    path { d: "M2 12h20" }
                },
                Icon::Search => rsx! {
                    circle { cx: "11", cy: "11", r: "8" }
                    path { d: "m21 21-4.3-4.3" }
                },
                Icon::FileText => rsx! {
                    path { d: "M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" }
                    path { d: "M14 2v4a2 2 0 0 0 2 2h4" }
                    path { d: "M10 9H8" }
                    path { d: "M16 13H8" }
                    path { d: "M16 17H8" }
                },
                Icon::Hash => rsx! {
                    line { x1: "4", x2: "20", y1: "9", y2: "9" }
                    line { x1: "4", x2: "20", y1: "15", y2: "15" }
                    line { x1: "10", x2: "8", y1: "3", y2: "21" }
                    line { x1: "16", x2: "14", y1: "3", y2: "21" }
                },
                Icon::LockKeyhole => rsx! {
                    circle { cx: "12", cy: "16", r: "1" }
                    rect { x: "3", y: "10", width: "18", height: "12", rx: "2" }
                    path { d: "M7 10V7a5 5 0 0 1 10 0v3" }
                },
                Icon::MessageSquareText => rsx! {
                    path { d: "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" }
                    path { d: "M13 8H7" }
                    path { d: "M17 12H7" }
                },
                Icon::LogOut => rsx! {
                    path { d: "m16 17 5-5-5-5" }
                    path { d: "M21 12H9" }
                    path { d: "M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" }
                },
                Icon::Moon => rsx! {
                    path { d: "M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401" }
                },
                Icon::Mic => rsx! {
                    path { d: "M12 19v3" }
                    path { d: "M19 10v2a7 7 0 0 1-14 0v-2" }
                    rect { x: "9", y: "2", width: "6", height: "13", rx: "3" }
                },
                Icon::SmilePlus => rsx! {
                    path { d: "M22 11v1a10 10 0 1 1-9-10" }
                    path { d: "M8 14s1.5 2 4 2 4-2 4-2" }
                    line { x1: "9", x2: "9.01", y1: "9", y2: "9" }
                    line { x1: "15", x2: "15.01", y1: "9", y2: "9" }
                    path { d: "M16 5h6" }
                    path { d: "M19 2v6" }
                },
                Icon::Square => rsx! {
                    rect { x: "3", y: "3", width: "18", height: "18", rx: "2" }
                },
                Icon::Paperclip => rsx! {
                    path { d: "m16 6-8.414 8.586a2 2 0 0 0 2.829 2.829l8.414-8.586a4 4 0 1 0-5.657-5.657l-8.379 8.551a6 6 0 1 0 8.485 8.485l8.379-8.551" }
                },
                Icon::Pencil => rsx! {
                    path { d: "M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z" }
                    path { d: "m15 5 4 4" }
                },
                Icon::Play => rsx! {
                    polygon { points: "6 3 20 12 6 21 6 3" }
                },
                Icon::Plus => rsx! {
                    path { d: "M5 12h14" }
                    path { d: "M12 5v14" }
                },
                Icon::Reply => rsx! {
                    polyline { points: "9 17 4 12 9 7" }
                    path { d: "M20 18v-2a4 4 0 0 0-4-4H4" }
                },
                Icon::Settings => rsx! {
                    path { d: "M20 7h-9" }
                    path { d: "M14 17H5" }
                    circle { cx: "17", cy: "17", r: "3" }
                    circle { cx: "7", cy: "7", r: "3" }
                },
                Icon::Smile => rsx! {
                    circle { cx: "12", cy: "12", r: "10" }
                    path { d: "M8 14s1.5 2 4 2 4-2 4-2" }
                    line { x1: "9", x2: "9.01", y1: "9", y2: "9" }
                    line { x1: "15", x2: "15.01", y1: "9", y2: "9" }
                },
                Icon::Trash => rsx! {
                    path { d: "M3 6h18" }
                    path { d: "M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" }
                    path { d: "M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" }
                    line { x1: "10", x2: "10", y1: "11", y2: "17" }
                    line { x1: "14", x2: "14", y1: "11", y2: "17" }
                },
                Icon::X => rsx! {
                    path { d: "M18 6 6 18" }
                    path { d: "m6 6 12 12" }
                },
                Icon::Send => rsx! {
                    path { d: "M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z" }
                    path { d: "m21.854 2.147-10.94 10.939" }
                },
                Icon::Sun => rsx! {
                    circle { cx: "12", cy: "12", r: "4" }
                    path { d: "M12 2v2" }
                    path { d: "M12 20v2" }
                    path { d: "m4.93 4.93 1.41 1.41" }
                    path { d: "m17.66 17.66 1.41 1.41" }
                    path { d: "M2 12h2" }
                    path { d: "M20 12h2" }
                    path { d: "m6.34 17.66-1.41 1.41" }
                    path { d: "m19.07 4.93-1.41 1.41" }
                },
            }
        }
    }
}
