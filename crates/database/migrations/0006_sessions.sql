-- Signing in through the sync service: the identity provider's tokens stay here, the apps hold a
-- session. Every row is looked up by the digest of a secret, never the secret itself, and what
-- must be read back is sealed with a key the database does not hold. Expiry times are Unix
-- seconds, decided by the service.

-- A sign-in under way: sent to the identity provider, not back yet.
CREATE TABLE sign_in (
    -- The state sent to the provider.
    state_digest bytea PRIMARY KEY,
    -- The browser that started it, by its sign-in cookie: only it may finish it.
    browser_digest bytea NOT NULL,
    -- The PKCE verifier and nonce sent to the provider, and what the app asked for.
    sealed bytea NOT NULL,
    expires_at bigint NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sign_in_expiry ON sign_in (expires_at);

-- A native app's sign-in, back from the provider and waiting for the app to claim it once.
CREATE TABLE handoff (
    code_digest bytea PRIMARY KEY,
    -- The app's loopback redirect and PKCE challenge: only the app that started it may claim it.
    redirect text NOT NULL,
    challenge text NOT NULL,
    -- The provider's code and the verifier and nonce to redeem it with, redeemed once claimed.
    sealed bytea NOT NULL,
    expires_at bigint NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX handoff_expiry ON handoff (expires_at);

-- A signed-in app: a browser by its cookie, or a native app by its token.
CREATE TABLE session (
    id uuid PRIMARY KEY,
    handle_digest bytea NOT NULL UNIQUE,
    subject text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('web', 'native')),
    -- The provider's tokens: access, refresh and ID token.
    sealed bytea NOT NULL,
    access_expires_at bigint NOT NULL,
    expires_at bigint NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX session_subject ON session (subject);
CREATE INDEX session_expiry ON session (expires_at);
