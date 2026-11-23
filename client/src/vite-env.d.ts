/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** OpenID Connect issuer URL (discovery is read from it). */
  readonly VITE_OIDC_ISSUER?: string;
  /** Public client registered for this app at the issuer. */
  readonly VITE_OIDC_CLIENT_ID?: string;
  /** Optional: the identity provider's account page (password, sessions), linked from the account panel. */
  readonly VITE_OIDC_ACCOUNT_URL?: string;
}
