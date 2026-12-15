//! End-to-end encryption as Amana's native clients do it, apart from how each shows it: the device
//! of an account on a server (`device`), the account's identity and its recovery key
//! (`identity`), and Timu's encrypted conversations (`sealing`), over Amana's API (`http`). The
//! desktop client builds it in; the mobile app calls it through bindings.

pub mod device;
pub mod http;
pub mod identity;
pub mod sealing;
pub mod secrets;

#[cfg(test)]
mod testing;
