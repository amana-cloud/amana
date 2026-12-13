//! The app's words, in each language it speaks: English and French, as the
//! web and mobile apps. The system's language chooses, English otherwise.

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
    pub no_messages: &'static str,
    pub older_messages: &'static str,
    pub attachments: &'static str,
    /// When a message was sent (chrono's format): today, and before.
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
    no_messages: "No messages yet.",
    older_messages: "Older messages",
    attachments: "Attachments",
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
    no_messages: "Aucun message pour l’instant.",
    older_messages: "Messages plus anciens",
    attachments: "Pièces jointes",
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
    use super::Lang;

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
}
