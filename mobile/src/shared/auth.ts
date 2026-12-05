import {
  type DiscoveryDocument,
  AuthRequest,
  Prompt,
  TokenResponse,
  exchangeCodeAsync,
  fetchDiscoveryAsync,
  revokeAsync,
} from "expo-auth-session";
import * as WebBrowser from "expo-web-browser";
import { Platform } from "react-native";
import { lang, t } from "../i18n";

WebBrowser.maybeCompleteAuthSession();

const issuer = process.env.EXPO_PUBLIC_OIDC_ISSUER || "http://issuerd.localhost:8080/realms/amana";
const clientId = process.env.EXPO_PUBLIC_OIDC_CLIENT_ID || "amana-web";

export interface Session {
  authorization(): Promise<string>;
  close(): Promise<void>;
}

export async function prepareSignIn() {
  if (Platform.OS === "web" && !window.isSecureContext) {
    throw new Error(t.insecureContext);
  }
  const discovery = await fetchDiscoveryAsync(issuer);
  if (
    !discovery.authorizationEndpoint ||
    !discovery.tokenEndpoint ||
    discovery.discoveryDocument?.issuer !== issuer
  ) {
    throw new Error(t.badSignInConfig);
  }
  const redirectUri = Platform.OS === "web" ? `${location.origin}/` : "amana://auth";
  const request = new AuthRequest({
    clientId,
    redirectUri,
    scopes: ["openid", "profile", "email"],
    usePKCE: true,
    prompt: Prompt.Login,
    extraParams: { ui_locales: lang },
  });
  await request.makeAuthUrlAsync(discovery);
  return async (): Promise<Session | null> => {
    const result = await request.promptAsync(discovery);
    if (result.type === "cancel" || result.type === "dismiss") return null;
    if (result.type !== "success" || !result.params.code || !request.codeVerifier) {
      throw new Error(t.signInRefused);
    }
    const tokens = await exchangeCodeAsync(
      {
        clientId,
        redirectUri,
        code: result.params.code,
        extraParams: { code_verifier: request.codeVerifier },
      },
      discovery,
    );
    return createSession(tokens, discovery);
  };
}

export function createSession(tokens: TokenResponse, discovery: DiscoveryDocument): Session {
  let renewing: Promise<TokenResponse> | undefined;
  return {
    async authorization() {
      if (!TokenResponse.isTokenFresh(tokens, 20)) {
        if (!tokens.refreshToken) throw new Error(t.sessionExpired);
        renewing ??= tokens.refreshAsync({ clientId }, discovery).finally(() => {
          renewing = undefined;
        });
        tokens = await renewing;
      }
      return "Bearer " + tokens.accessToken;
    },
    async close() {
      if (discovery.revocationEndpoint) {
        await revokeAsync({ clientId, token: tokens.refreshToken || tokens.accessToken }, discovery);
      }
    },
  };
}
