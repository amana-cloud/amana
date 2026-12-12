/**
 * Seeds the calendars of the development accounts with events around today that show every case
 * the calendar views draw: several calendars and colours, events that overlap, whole days and
 * events over several days (some across a week's end), a timed event of more than a day, one
 * across midnight, a day too full for its month cell, repeating events, invitations awaiting an
 * answer, accepted, tentative and declined, a cancelled event, long titles and descriptions, places
 * and participants.
 *
 *   bun script/seed-calendar.ts              (moi and camille)
 *   bun script/seed-calendar.ts hugo lea     (other accounts)
 *
 * Seeded events have uids starting "amana-seed-": a new run removes them first, and leaves the
 * others (the stack tests' fixtures, what a person made) as they are. Times are in Europe/Paris.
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
const ZONE = "Europe/Paris";
const PREFIX = "amana-seed-";
const USING = [
	"urn:ietf:params:jmap:core",
	"urn:ietf:params:jmap:calendars",
];

const PEOPLE: Record<string, string> = {
	moi: "Moi",
	camille: "Camille Laurent",
	hugo: "Hugo Bernard",
	lea: "Léa Martin",
};

type Call = [method: string, args: Record<string, unknown>, id: string];
type Who = { name: string; email: string };

async function token(name: string): Promise<string> {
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
	return `Bearer ${((await response.json()) as { access_token: string }).access_token}`;
}

/** JMAP for Calendars on a user's own account. */
async function calendarsOf(name: string) {
	const authorization = await token(name);
	const session = await fetch(`${URL}/jmap/session`, {
		headers: { authorization },
	});
	if (!session.ok) throw new Error(`Session for ${name}: ${session.status}`);
	const accountId = ((await session.json()) as {
		primaryAccounts: Record<string, string>;
	}).primaryAccounts["urn:ietf:params:jmap:calendars"];
	if (!accountId) throw new Error(`${name} has no calendar account`);
	return async (calls: Call[]) => {
		const response = await fetch(`${URL}/jmap/`, {
			method: "POST",
			headers: { authorization, "content-type": "application/json" },
			body: JSON.stringify({
				using: USING,
				methodCalls: calls.map(([method, args, id]) => [
					method,
					{ accountId, ...args },
					id,
				]),
			}),
		});
		if (!response.ok)
			throw new Error(`${name}: ${response.status} ${await response.text()}`);
		const results = (
			(await response.json()) as { methodResponses: Call[] }
		).methodResponses;
		for (const [method, args] of results) {
			if (method === "error") throw new Error(`${name}: ${JSON.stringify(args)}`);
			for (const refused of ["notCreated", "notUpdated", "notDestroyed"])
				if (args[refused] && Object.keys(args[refused] as object).length)
					throw new Error(
						`${method} for ${name}: ${JSON.stringify(args[refused])}`,
					);
		}
		return results.map(([, args]) => args);
	};
}

const pad = (n: number) => String(n).padStart(2, "0");

/** Today plus `n` days, in Paris, as YYYY-MM-DD. */
function day(n: number): string {
	const now = new Date(new Date().toLocaleString("en-US", { timeZone: ZONE }));
	const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + n);
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

const participant = (who: Who, status: string, owner = false) => ({
	"@type": "Participant",
	name: who.name,
	calendarAddress: `mailto:${who.email}`,
	sendTo: { imip: `mailto:${who.email}` },
	roles: owner ? { owner: true, attendee: true } : { attendee: true },
	participationStatus: status,
});

const person = (name: string): Who => ({
	name: PEOPLE[name] ?? name,
	email: `${name}@${DOMAIN}`,
});

/** Calendars of these names, made when missing; the account's first is the person's own. */
async function ensureCalendars(
	jmap: Awaited<ReturnType<typeof calendarsOf>>,
): Promise<Record<"own" | "work" | "sport" | "family", string>> {
	const wanted = {
		work: { name: "Travail", color: "#16a34a", sortOrder: 1 },
		sport: { name: "Sport", color: "#ea580c", sortOrder: 2 },
		family: { name: "Famille", color: "#db2777", sortOrder: 3 },
	};
	const [got] = await jmap([
		["Calendar/get", { properties: ["name", "isDefault", "sortOrder"] }, "c"],
	]);
	const list = got.list as { id: string; name: string; isDefault?: boolean }[];
	const own = list.find((c) => c.isDefault) ?? list[0];
	const missing = Object.entries(wanted).filter(
		([, c]) => !list.some((l) => l.name === c.name),
	);
	const [made] = await jmap([
		[
			"Calendar/set",
			{
				...(own && { update: { [own.id]: { color: "#6142b6", isVisible: true } } }),
				create: Object.fromEntries(
					missing.map(([key, c]) => [key, { ...c, isVisible: true }]),
				),
			},
			"s",
		],
	]);
	const created = (made.created ?? {}) as Record<string, { id: string }>;
	const idOf = (key: keyof typeof wanted) =>
		created[key]?.id ?? list.find((l) => l.name === wanted[key].name)?.id ?? "";
	return {
		own: own?.id ?? "",
		work: idOf("work"),
		sport: idOf("sport"),
		family: idOf("family"),
	};
}

async function seed(name: string) {
	const jmap = await calendarsOf(name);
	const me = person(name);
	const others = Object.keys(PEOPLE)
		.filter((p) => p !== name)
		.map(person);
	const [colleague, friend, third] = others;

	// The seeded events of a previous run, removed telling no one.
	const [query] = await jmap([["CalendarEvent/query", { limit: 1000 }, "q"]]);
	const ids = query.ids as string[];
	const [got] = ids.length
		? await jmap([["CalendarEvent/get", { ids, properties: ["uid"] }, "g"]])
		: [{ list: [] }];
	const old = (got.list as { id: string; uid: string }[])
		.filter((e) => e.uid?.startsWith(PREFIX))
		.map((e) => e.id);
	if (old.length)
		await jmap([
			["CalendarEvent/set", { destroy: old, sendSchedulingMessages: false }, "d"],
		]);

	const cal = await ensureCalendars(jmap);
	const location = (place: string) => ({ l1: { "@type": "Location", name: place } });
	/** Organized by the person, those invited with the answers they gave. */
	const invites = (answers: [Who, string][]) => ({
		participants: {
			organizer: participant(me, "accepted", true),
			...Object.fromEntries(
				answers.map(([who, status], i) => [`p${i}`, participant(who, status)]),
			),
		},
		organizerCalendarAddress: `mailto:${me.email}`,
		replyTo: { imip: `mailto:${me.email}` },
	});
	/** Organized by someone else, the person invited and their answer so far. */
	const invitedBy = (organizer: Who, mine: string, more: [Who, string][] = []) => ({
		participants: {
			organizer: participant(organizer, "accepted", true),
			me: participant(me, mine),
			...Object.fromEntries(
				more.map(([who, status], i) => [`p${i}`, participant(who, status)]),
			),
		},
		organizerCalendarAddress: `mailto:${organizer.email}`,
		replyTo: { imip: `mailto:${organizer.email}` },
	});
	const timed = (
		uid: string,
		calendar: string,
		title: string,
		n: number,
		start: string,
		duration: string,
		more: Record<string, unknown> = {},
	) => ({
		"@type": "Event",
		uid: `${PREFIX}${uid}`,
		calendarIds: { [calendar]: true },
		title,
		start: `${day(n)}T${start}:00`,
		timeZone: ZONE,
		duration,
		useDefaultAlerts: false,
		...more,
	});
	const allDay = (
		uid: string,
		calendar: string,
		title: string,
		n: number,
		days: number,
		more: Record<string, unknown> = {},
	) => ({
		"@type": "Event",
		uid: `${PREFIX}${uid}`,
		calendarIds: { [calendar]: true },
		title,
		start: `${day(n)}T00:00:00`,
		duration: `P${days}D`,
		showWithoutTime: true,
		timeZone: null,
		useDefaultAlerts: false,
		...more,
	});
	const alert = (offset: string) => ({
		a1: {
			"@type": "Alert",
			trigger: { "@type": "OffsetTrigger", offset, relativeTo: "start" },
		},
	});

	const events = [
		// Today: a full day, three events that overlap at ten, and every kind of answer.
		allDay("birthday", cal.family, `Anniversaire de ${friend.name.split(" ")[0]}`, 0, 1),
		timed("run", cal.sport, "Course à pied", 0, "07:30", "PT45M", {
			locations: location("Parc de la Tête d’Or"),
		}),
		timed("product", cal.work, "Réunion produit", 0, "09:30", "PT1H30M", {
			...invites([
				[colleague, "accepted"],
				[friend, "needs-action"],
				[third, "tentative"],
			]),
			locations: location("Salle Atlas"),
			description:
				"Revue des retours utilisateurs du mois, priorités du prochain cycle et répartition des sujets entre les équipes.",
			alerts: alert("-PT15M"),
		}),
		timed("supplier", cal.work, "Appel fournisseur", 0, "10:00", "PT1H", {
			...invitedBy(colleague, "accepted"),
		}),
		timed("quick", cal.own, "Rappeler la banque", 0, "10:15", "PT30M"),
		timed("lunch", cal.own, `Déjeuner avec ${colleague.name.split(" ")[0]}`, 0, "12:30", "PT1H15M", {
			locations: location("Le Petit Bistrot, 4 rue Mercière"),
		}),
		timed("roadmap", cal.work, "Atelier roadmap 2027", 0, "14:00", "PT2H", {
			...invitedBy(colleague, "needs-action", [[friend, "accepted"]]),
			locations: location("Visio"),
		}),
		timed("marketing", cal.work, "Point marketing", 0, "16:30", "PT30M", {
			...invitedBy(friend, "declined"),
		}),
		timed("farewell", cal.work, "Pot de départ de Marc", 0, "18:00", "PT2H", {
			...invitedBy(third, "accepted"),
			status: "cancelled",
		}),
		timed("night", cal.own, "Garde de nuit", 0, "22:30", "PT3H"),

		// Tomorrow: a tentative answer and a long title.
		timed("brunch", cal.family, "Brunch en famille", 1, "11:00", "PT2H", {
			...invitedBy(friend, "tentative", [[colleague, "accepted"]]),
		}),
		timed(
			"long",
			cal.work,
			"Préparation de la présentation trimestrielle pour le comité de direction et les actionnaires",
			1,
			"15:00",
			"PT1H",
		),

		// A timed event of more than a day, and whole days across a week's end.
		timed("hackathon", cal.work, "Hackathon interne", 2, "09:00", "P1DT9H", {
			locations: location("Campus, bâtiment B"),
		}),
		allDay("seminar", cal.work, "Séminaire à Lyon", 4, 3, {
			locations: location("Hôtel Mercure Lyon Centre"),
		}),

		// A day too full for its cell of the month.
		...["08:30", "10:00", "11:30", "13:30", "15:00", "16:30", "18:00"].map((start, i) =>
			timed(`busy-${i}`, i % 2 ? cal.work : cal.own, `Entretien candidat ${i + 1}`, 8, start, "PT45M"),
		),

		// Repeating: every weekday, every Wednesday, every month.
		timed("standup", cal.work, "Stand-up", -14, "09:15", "PT15M", {
			recurrenceRules: [
				{
					"@type": "RecurrenceRule",
					frequency: "weekly",
					byDay: ["mo", "tu", "we", "th", "fr"].map((d) => ({ "@type": "NDay", day: d })),
				},
			],
		}),
		timed("yoga", cal.sport, "Yoga", -21, "19:00", "PT1H", {
			recurrenceRules: [{ "@type": "RecurrenceRule", frequency: "weekly" }],
			alerts: alert("-PT1H"),
		}),
		timed("rent", cal.own, "Payer le loyer", -30, "09:00", "PT15M", {
			recurrenceRules: [{ "@type": "RecurrenceRule", frequency: "monthly" }],
		}),

		// Holidays over two weeks, next month; and some of the month before.
		allDay("holidays", cal.family, "Vacances à la montagne", 20, 9, {
			locations: location("Chamonix"),
		}),
		timed("doctor", cal.own, "Médecin", -9, "17:00", "PT30M", {
			locations: location("Cabinet du Dr Roux"),
		}),
		timed("review", cal.work, "Revue de code", -6, "14:00", "PT1H", {
			...invites([[colleague, "accepted"]]),
		}),
		timed("cinema", cal.family, "Cinéma", -3, "20:30", "PT2H30M"),
		timed("match", cal.sport, "Match de foot", 12, "15:00", "PT2H", {
			locations: location("Stade municipal"),
		}),
		timed("dinner", cal.family, "Dîner chez les parents", 16, "19:30", "PT3H"),
	];

	await jmap([
		[
			"CalendarEvent/set",
			{
				create: Object.fromEntries(events.map((e) => [e.uid, e])),
				sendSchedulingMessages: false,
			},
			"e",
		],
	]);
	console.log(`${name}: ${events.length} events`);
}

const names = process.argv.slice(2);
for (const name of names.length ? names : ["moi", "camille"]) await seed(name);
