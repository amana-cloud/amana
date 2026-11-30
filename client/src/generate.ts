import { stripAccents } from './format';
import { createI18n } from './i18n';
import { quoteMessage } from './threads';
import type { Attachment, Contact, DemoEmail, StorageFolder } from './types';

/**
 * Deterministic generator for a realistic, high-volume mailbox: human threads
 * with replies, newsletters, promotions, social notifications, transactional
 * mail and spam, spread over three years. Same seed, same mailbox.
 */

function mulberry32(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FIRST = [
  'Adèle',
  'Benoît',
  'Clara',
  'Damien',
  'Élise',
  'Fabien',
  'Gaëlle',
  'Henri',
  'Inès',
  'Jérôme',
  'Katia',
  'Louis',
  'Manon',
  'Nicolas',
  'Océane',
  'Pierre',
  'Quentin',
  'Rose',
  'Samuel',
  'Théa',
  'Ugo',
  'Victoire',
  'William',
  'Yasmine',
];
const LAST = [
  'Arnaud',
  'Bonnet',
  'Colin',
  'Dupont',
  'Étienne',
  'Fournier',
  'Girard',
  'Henry',
  'Jacob',
  'Lambert',
  'Masson',
  'Noël',
  'Perrin',
  'Renard',
  'Simon',
  'Vidal',
  'Lemoine',
  'Marchand',
  'Picard',
  'Rolland',
];
const DOMAINS = ['example.org', 'mail.example', 'studio.example', 'agence.example', 'asso.example'];

const HUMAN_SUBJECTS = [
  'Point sur le projet',
  'Réunion de lundi',
  'Question rapide',
  'Retour sur la proposition',
  'Planning de la semaine',
  'Photos de la soirée',
  'Anniversaire surprise',
  'Week-end à la montagne',
  'Relecture du document',
  'Candidature',
  'Disponibilités pour un appel',
  'Compte rendu de l’atelier',
  'Nouvelle version en ligne',
  'Invitation à déjeuner',
  'Covoiturage pour samedi',
  'Déménagement',
  'Le livre dont je t’ai parlé',
  'Idées pour le site',
  'Budget prévisionnel',
  'Recrutement du stagiaire',
  'Accès au serveur de test',
  'Préparation de la démo',
  'Vacances de printemps',
];

const SENTENCES = [
  'Je reviens vers toi au sujet de ce dont on a parlé la semaine dernière.',
  'J’ai pris le temps de tout relire et je pense qu’on est sur la bonne voie.',
  'Il reste deux ou trois points à éclaircir avant de valider définitivement.',
  'Est-ce que tu aurais un moment cette semaine pour qu’on en discute ?',
  'Je t’ai mis le document en pièce jointe, n’hésite pas à annoter directement.',
  'Pour le planning, le plus simple serait de caler ça avant la fin du mois.',
  'De mon côté, je suis disponible mardi et jeudi après-midi.',
  'L’équipe a bien avancé, mais on a pris un peu de retard sur la partie technique.',
  'Je préfère qu’on se mette d’accord avant d’en parler aux autres.',
  'Merci encore pour ton aide, ça m’a vraiment débloqué.',
  'On pourrait aussi en profiter pour revoir l’organisation générale.',
  'Dis-moi ce que tu en penses, je reste ouvert à toute autre proposition.',
  'J’ai eu un retour assez positif, même si quelques remarques restent à intégrer.',
  'Je pense qu’on gagnerait à simplifier cette étape.',
];

const REPLIES = [
  'Merci, c’est noté !',
  'Parfait pour moi.',
  'Je regarde ça demain et je reviens vers toi.',
  'Bonne idée, allons-y comme ça.',
  'Je ne suis pas sûr, on peut en parler de vive voix ?',
  'Ça me va, je bloque le créneau.',
  'Super, merci pour le retour rapide.',
  'Je t’envoie la suite dans la journée.',
  'Ok pour moi, tiens-moi au courant.',
  'Attends, je vérifie un point et je te confirme.',
];

const ATTACHMENTS: Attachment[] = [
  { name: 'document.pdf', size: 248000 },
  { name: 'photo.jpg', size: 2100000 },
  { name: 'presentation.pptx', size: 4600000 },
  { name: 'tableau.xlsx', size: 86000 },
];

type Kind = 'newsletter' | 'promo' | 'social' | 'transactional' | 'spam';

interface Sender {
  contact: Contact;
  kind: Kind;
  subjects: string[];
  body: string;
  labels?: string[];
}

const AUTOMATED: Sender[] = [
  {
    kind: 'newsletter',
    contact: { name: 'La Lettre du Dev', email: 'hebdo@lettre-du-dev.example' },
    subjects: ['Le récap de la semaine n°{n}', 'Dossier : tester ses interfaces', 'Les articles à ne pas manquer'],
    body: 'Au sommaire cette semaine : les nouveautés des navigateurs, un retour d’expérience sur une migration et une sélection de lectures.',
  },
  {
    kind: 'newsletter',
    contact: { name: 'Le Petit Écho', email: 'redaction@petit-echo.example' },
    subjects: ['Le récap de la semaine', 'L’agenda du week-end', 'Ce qui change en ville ce mois-ci'],
    body: 'Cette semaine : les travaux du centre-ville, la réouverture du marché couvert et notre sélection de sorties.',
  },
  {
    kind: 'newsletter',
    contact: { name: 'Cuisine & Saisons', email: 'bonjour@cuisine-saisons.example' },
    subjects: ['3 recettes de saison', 'Le menu de la semaine', 'Nos idées pour le dimanche'],
    body: 'Des légumes de saison, des recettes simples et un dessert pour finir en beauté.',
  },
  {
    kind: 'newsletter',
    contact: { name: 'Tech Hebdo', email: 'news@tech-hebdo.example' },
    subjects: ['L’essentiel de la tech n°{n}', 'Ce qu’il fallait retenir cette semaine'],
    body: 'Les annonces marquantes de la semaine, résumées en cinq minutes de lecture.',
  },
  {
    kind: 'promo',
    contact: { name: 'Boutique Mode', email: 'offres@boutique-mode.example' },
    subjects: ['-{p} % sur une sélection', 'Les soldes continuent', 'Offre réservée aux membres'],
    body: 'Profitez de nos remises sur toute la collection, dans la limite des stocks disponibles.',
  },
  {
    kind: 'promo',
    contact: { name: 'Sport Avenue', email: 'promo@sport-avenue.example' },
    subjects: ['Livraison gratuite ce week-end', '-{p} % sur le running', 'Black Friday : jusqu’à -{p} %'],
    body: 'Équipez-vous pour la saison avec nos meilleures remises.',
  },
  {
    kind: 'promo',
    contact: { name: 'Maison & Déco', email: 'news@maison-deco.example' },
    subjects: ['Offre spéciale salon', 'Soldes d’hiver : -{p} %'],
    body: 'Nouvelle collection et remises exceptionnelles en magasin et en ligne.',
  },
  {
    kind: 'social',
    contact: { name: 'Réseau Pro', email: 'notifications@reseau-pro.example' },
    subjects: [
      '{name} a commenté votre publication',
      '{name} souhaite rejoindre votre réseau',
      'Vous apparaissez dans {n} recherches',
    ],
    body: 'Consultez l’activité de votre réseau depuis l’application.',
  },
  {
    kind: 'social',
    contact: { name: 'Photogram', email: 'no-reply@photogram.example' },
    subjects: ['{n} nouvelles personnes vous suivent', '{name} a aimé votre photo'],
    body: 'Découvrez qui interagit avec vos publications.',
  },
  {
    kind: 'transactional',
    contact: { name: 'Banque Horizon', email: 'notifications@banque-horizon.example' },
    subjects: ['Votre relevé mensuel est disponible', 'Opération sur votre compte'],
    body: 'Votre document est disponible dans votre espace client.',
    labels: ['factures'],
  },
  {
    kind: 'transactional',
    contact: { name: 'Énergie Verte', email: 'facturation@energie-verte.example' },
    subjects: ['Votre facture d’électricité', 'Échéancier mis à jour'],
    body: 'Votre facture est disponible. Elle sera prélevée à la date prévue.',
    labels: ['factures'],
  },
  {
    kind: 'transactional',
    contact: { name: 'Rail Express', email: 'billets@rail-express.example' },
    subjects: ['Confirmation de réservation', 'Votre billet électronique'],
    body: 'Votre réservation est confirmée. Pensez à télécharger votre billet avant le départ.',
    labels: ['voyages'],
  },
  {
    kind: 'transactional',
    contact: { name: 'Colis Rapide', email: 'suivi@colis-rapide.example' },
    subjects: ['Votre colis est en route', 'Votre colis a été livré'],
    body: 'Suivez l’acheminement de votre colis en temps réel.',
  },
  {
    kind: 'spam',
    contact: { name: 'Super Gagnant', email: 'win@promo-incroyable.example' },
    subjects: ['Vous avez été sélectionné !!!', 'Dernière chance pour votre cadeau'],
    body: 'Cliquez vite pour récupérer votre lot.',
  },
];

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const SPAN = 3 * 365 * DAY;

// Generated mail is French, whatever the interface language.
const { formatFull, t } = createI18n('fr');

export function generateEmails(count: number, me: Contact, seed = 42): DemoEmail[] {
  const rand = mulberry32(seed);
  const pick = <T>(list: T[]): T => list[Math.floor(rand() * list.length)];
  const chance = (p: number) => rand() < p;
  const now = Date.now();

  const people: Contact[] = Array.from({ length: 80 }, (_, i) => {
    const first = FIRST[i % FIRST.length];
    const last = LAST[(i * 7) % LAST.length];
    const local = stripAccents(`${first}.${last}`).toLowerCase();
    return { name: `${first} ${last}`, email: `${local}@${DOMAINS[i % DOMAINS.length]}` };
  });

  const fill = (template: string) =>
    template
      .replace('{n}', String(2 + Math.floor(rand() * 200)))
      .replace('{p}', String(10 + 10 * Math.floor(rand() * 5)))
      .replace('{name}', pick(people).name);

  const paragraphs = () =>
    Array.from({ length: 1 + Math.floor(rand() * 3) }, () =>
      Array.from({ length: 1 + Math.floor(rand() * 3) }, () => pick(SENTENCES)).join(' '),
    );

  // Recent mail is denser than old mail, like a real mailbox.
  const randomAge = () => Math.floor(rand() * rand() * SPAN);

  const receivedFolder = (age: number): StorageFolder => {
    if (age > 30 * DAY && chance(0.45)) return 'archive';
    if (chance(0.03)) return 'trash';
    return 'inbox';
  };
  const isRead = (age: number) => (age > 3 * DAY ? !chance(0.03) : !chance(0.5));

  const emails: DemoEmail[] = [];
  let thread = 0;

  while (emails.length < count) {
    const threadId = `gt${thread++}`;
    const roll = rand();

    if (roll < 0.38) {
      // Human conversation, possibly with replies from me and a few people in copy.
      const author = pick(people);
      const copied = chance(0.2) ? Array.from({ length: 1 + Math.floor(rand() * 4) }, () => pick(people)) : [];
      const length = chance(0.45) ? 1 : chance(0.45) ? 2 : 3 + Math.floor(rand() * 4);
      const subject = pick(HUMAN_SUBJECTS);
      const label = chance(0.35) ? [pick(['travail', 'perso', 'voyages'])] : [];
      let age = randomAge();
      const folder = receivedFolder(age);
      let previous: DemoEmail | null = null;

      for (let i = 0; i < length && emails.length < count; i++) {
        const fromMe = i % 2 === 1;
        const date = new Date(now - age).toISOString();
        const text =
          i === 0 ? `Bonjour,\n\n${paragraphs().join('\n\n')}\n\n${author.name.split(' ')[0]}` : pick(REPLIES);
        const quote = previous
          ? `\n\n${quoteMessage(previous.body, t.quoteHeader(formatFull(previous.date), previous.from.name))}`
          : '';
        const email: DemoEmail = {
          id: `g${emails.length}`,
          threadId,
          folder: fromMe ? 'sent' : folder,
          from: fromMe ? me : author,
          to: [fromMe ? author : me],
          cc: copied.length ? copied : undefined,
          subject: i === 0 ? subject : `Re: ${subject}`,
          body: text + quote,
          date,
          read: fromMe || isRead(age),
          starred: !fromMe && chance(0.02),
          labels: label,
          attachments: !fromMe && chance(0.08) ? [pick(ATTACHMENTS)] : undefined,
        };
        emails.push(email);
        previous = email;
        // Replies come later, but never in the future: a recent thread just ends sooner.
        age -= 10 * MINUTE + Math.floor(rand() * 2 * DAY);
        if (age < 5 * MINUTE) break;
      }
      continue;
    }

    const kind: Kind =
      roll < 0.62
        ? 'newsletter'
        : roll < 0.8
          ? 'promo'
          : roll < 0.88
            ? 'social'
            : roll < 0.97
              ? 'transactional'
              : 'spam';
    const sender = pick(AUTOMATED.filter((s) => s.kind === kind));
    const age = randomAge();
    emails.push({
      id: `g${emails.length}`,
      threadId,
      folder: kind === 'spam' ? 'spam' : receivedFolder(age),
      from: sender.contact,
      to: [me],
      subject: fill(pick(sender.subjects)),
      body: sender.body,
      date: new Date(now - age).toISOString(),
      read: isRead(age),
      starred: false,
      labels: sender.labels ?? [],
      headers: kind === 'newsletter' || kind === 'promo' ? { listUnsubscribe: true } : undefined,
    });
  }

  return emails;
}
