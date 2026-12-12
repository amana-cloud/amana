/**
 * Seeds the local mail server (docker compose) with a few messages exchanged
 * between the test accounts, so the JMAP client has real mail to show.
 * Accounts live in the identity provider (config/issuerd/provision.yaml, or
 * config/keycloak/amana-realm.json with KEYCLOAK_PORT set): the script
 * signs in there and uses the access tokens with the mail server. The sync
 * service (sync/) sets up the mail server and creates the mail accounts.
 *
 *   bun script/seed-mail.ts           (idempotent)
 *   bun script/seed-mail.ts --reset   (deletes the seeded accounts' mail, then seeds again)
 */

const URL = process.env.STALWART_URL ?? "http://127.0.0.1:8580";
const TOKEN_URL =
	process.env.OIDC_TOKEN_URL ??
	`http://127.0.0.1:${process.env.KEYCLOAK_PORT ?? process.env.ISSUERD_PORT ?? 8592}/realms/amana/protocol/openid-connect/token`;
const CLIENT_ID = "amana-web";
const SCOPE = [
	"openid",
	"urn:ietf:params:oauth:scope:mail",
	"urn:ietf:params:oauth:scope:calendars",
	"urn:ietf:params:oauth:scope:contacts",
].join(" ");
const DOMAIN = "amana.test";
/** Development-only password shared by every account in config/issuerd/provision.yaml. */
const PASSWORD = "amana-dev";

const ACCOUNTS = [
	{ name: "moi", description: "Moi" },
	{ name: "camille", description: "Camille Laurent" },
	{ name: "hugo", description: "Hugo Bernard" },
];

type Call = [method: string, args: Record<string, unknown>, id: string];

const tokens = new Map<string, string>();

/** Bearer token for a test account, from the identity provider (password grant, development only). */
async function auth(name: string): Promise<string> {
	const cached = tokens.get(name);
	if (cached) return cached;
	const response = await fetch(TOKEN_URL, {
		method: "POST",
		body: new URLSearchParams({
			grant_type: "password",
			client_id: CLIENT_ID,
			username: name,
			password: PASSWORD,
			// The mail server refuses a token without its own scopes.
			scope: SCOPE,
		}),
	});
	if (!response.ok)
		throw new Error(
			`Token for ${name}: ${response.status} ${await response.text()}`,
		);
	const header = `Bearer ${((await response.json()) as { access_token: string }).access_token}`;
	tokens.set(name, header);
	return header;
}

async function jmap(name: string, using: string[], calls: Call[]) {
	const response = await fetch(`${URL}/jmap/`, {
		method: "POST",
		headers: {
			authorization: await auth(name),
			"content-type": "application/json",
		},
		body: JSON.stringify({
			using: ["urn:ietf:params:jmap:core", ...using],
			methodCalls: calls,
		}),
	});
	if (!response.ok)
		throw new Error(`${response.status} ${await response.text()}`);
	const { methodResponses } = (await response.json()) as {
		methodResponses: Call[];
	};
	for (const [method, args] of methodResponses) {
		if (method === "error") throw new Error(JSON.stringify(args));
		if (args.notCreated) throw new Error(JSON.stringify(args.notCreated));
	}
	return methodResponses;
}

/** Mail account id of a test account. */
async function session(name: string) {
	const response = await fetch(`${URL}/jmap/session`, {
		headers: { authorization: await auth(name) },
	});
	if (!response.ok) throw new Error(`Session for ${name}: ${response.status}`);
	const data = (await response.json()) as {
		primaryAccounts: Record<string, string>;
	};
	return data.primaryAccounts["urn:ietf:params:jmap:mail"];
}

const MAIL = ["urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"];

/** Message-ID of the latest message with this subject in the account, to reply to it. */
async function messageId(name: string, subject: string): Promise<string> {
	const accountId = await session(name);
	const [, [, result]] = await jmap(name, MAIL, [
		[
			"Email/query",
			{
				accountId,
				filter: { subject },
				sort: [{ property: "receivedAt", isAscending: false }],
			},
			"q",
		],
		[
			"Email/get",
			{
				accountId,
				"#ids": { resultOf: "q", name: "Email/query", path: "/ids" },
				properties: ["messageId"],
			},
			"g",
		],
	]);
	const id = (result.list as { messageId: string[] | null }[])[0]
		?.messageId?.[0];
	if (!id) throw new Error(`No message "${subject}" for ${name}`);
	return id;
}

/** Sends a plain text message through JMAP, like the client will. */
async function send(
	from: string,
	to: string[],
	subject: string,
	text: string,
	inReplyTo?: string,
) {
	const accountId = await session(from);
	const [[, mailboxes], [, identities]] = await jmap(from, MAIL, [
		["Mailbox/get", { accountId, ids: null, properties: ["role"] }, "m"],
		["Identity/get", { accountId }, "i"],
	]);
	const sent = (mailboxes.list as { id: string; role: string | null }[]).find(
		(m) => m.role === "sent",
	);
	// The person's own identity: group members also get their groups', in no set order.
	const identity = (identities.list as { id: string; email: string }[]).find(
		(i) => i.email === `${from}@${DOMAIN}`,
	);
	if (!sent || !identity)
		throw new Error(`No sent mailbox or identity for ${from}`);

	const account = ACCOUNTS.find((a) => a.name === from);
	await jmap(from, MAIL, [
		[
			"Email/set",
			{
				accountId,
				create: {
					draft: {
						mailboxIds: { [sent.id]: true },
						keywords: { $seen: true },
						from: [{ name: account?.description, email: `${from}@${DOMAIN}` }],
						to: to.map((name) => ({
							name: ACCOUNTS.find((a) => a.name === name)?.description,
							email: `${name}@${DOMAIN}`,
						})),
						subject,
						...(inReplyTo && {
							inReplyTo: [inReplyTo],
							references: [inReplyTo],
						}),
						bodyValues: { body: { value: text } },
						textBody: [{ partId: "body", type: "text/plain" }],
					},
				},
			},
			"e",
		],
		[
			"EmailSubmission/set",
			{
				accountId,
				create: { s: { emailId: "#draft", identityId: identity.id } },
			},
			"s",
		],
	]);
	console.log(`> ${from} → ${to.join(", ")} : ${subject}`);
}

/** Messages in the person's inbox. */
async function inboxCount(name: string) {
	const accountId = await session(name);
	const [[, inbox]] = await jmap(name, MAIL, [
		["Mailbox/query", { accountId, filter: { role: "inbox" } }, "m"],
	]);
	const [[, result]] = await jmap(name, MAIL, [
		[
			"Email/query",
			{ accountId, filter: { inMailbox: inbox.ids[0] }, calculateTotal: true },
			"q",
		],
	]);
	return result.total as number;
}

/** Delivery is asynchronous: waits for `check` to hold, ten seconds at most. */
async function until<T>(check: () => Promise<T | null | undefined>): Promise<T> {
	for (let i = 0; i < 40; i++) {
		const value = await check().catch(() => null);
		if (value) return value;
		await Bun.sleep(250);
	}
	throw new Error("Timed out waiting for delivery");
}

async function reset() {
	for (const a of ACCOUNTS) {
		const accountId = await session(a.name);
		let deleted = 0;
		// By pages, as the server returns them, until none is left.
		for (;;) {
			const [[, result]] = await jmap(a.name, MAIL, [
				["Email/query", { accountId }, "q"],
			]);
			const ids = result.ids as string[];
			if (ids.length === 0) break;
			const [[, destroyed]] = await jmap(a.name, MAIL, [
				["Email/set", { accountId, destroy: ids }, "d"],
			]);
			if (destroyed.notDestroyed)
				throw new Error(
					`${a.name}: not deleted: ${JSON.stringify(destroyed.notDestroyed)}`,
				);
			deleted += ids.length;
		}
		console.log(`- ${a.name}: ${deleted} message(s) deleted`);
	}
}

// The sync service sets up the mail server: until then, it refuses the tokens.
const probe = await fetch(`${URL}/jmap/session`, {
	headers: { authorization: await auth("moi") },
});
if (probe.status === 401) {
	console.log(
		"The mail server does not accept the identity provider's tokens yet: start the stack (docker compose up -d) and wait for the sync service to set it up (docker compose logs sync).",
	);
	process.exit(1);
}
if (process.argv.includes("--reset")) await reset();

if ((await inboxCount("moi")) === 0) {
	await send(
		"camille",
		["moi"],
		"Bienvenue sur Amana",
		"Salut !\n\nPremier message envoyé par le vrai serveur.\n\nCamille",
	);
	await send(
		"hugo",
		["moi", "camille"],
		"Point d’équipe de jeudi",
		"Hello,\n\nOn se cale jeudi à 10 h ?\n\nHugo",
	);
	const original = await until(() => messageId("moi", "Bienvenue sur Amana"));
	await send(
		"moi",
		["camille"],
		"Re: Bienvenue sur Amana",
		"Bien reçu, merci !",
		original,
	);
} else {
	console.log("= messages already seeded");
}

// Delivery is asynchronous: the last message seeded arrived, then report.
await until(() => messageId("camille", "Re: Bienvenue sur Amana"));
for (const a of ACCOUNTS)
	console.log(`${a.name}: ${await inboxCount(a.name)} message(s)`);
