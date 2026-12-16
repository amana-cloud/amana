/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** OpenID Connect issuer URL (discovery is read from it). */
  readonly VITE_OIDC_ISSUER?: string;
  /** Public client registered for this app at the issuer. */
  readonly VITE_OIDC_CLIENT_ID?: string;
  /** Optional: the identity provider's account page (password, sessions), linked from the account panel. */
  readonly VITE_OIDC_ACCOUNT_URL?: string;
  /** Optional: the sync service's address, when the app is served at an address of its own. */
  readonly VITE_API_URL?: string;
  /** Optional: Timu's address, when the app is served at an address of its own (else the API's). */
  readonly VITE_TIMU_URL?: string;
}
