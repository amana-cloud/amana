import { stripAccents } from './format';
import { generateEmails } from './generate';
import type { Unsubscribe } from './mail/unsubscribe';
import type { Contact, DemoEmail, Label } from './types';

export const me: Contact = { name: 'Moi', email: 'moi@amana.test' };
/** The shared mailbox of the demo user's group. */
export const team: Contact = { name: 'Équipe', email: 'equipe@amana.test' };
/** The demo user's identities: their own, and the shared mailbox they belong to. */
export const identities: Contact[] = [me, team];

export const labels: Label[] = [
  { id: 'travail', name: 'Travail', hue: 212 },
  { id: 'perso', name: 'Perso', hue: 152 },
  { id: 'factures', name: 'Factures', hue: 32 },
  { id: 'voyages', name: 'Voyages', hue: 278 },
];

const camille = { name: 'Camille Laurent', email: 'camille.laurent@example.org' };
const hugo = { name: 'Hugo Bernard', email: 'hugo.bernard@example.org' };
const lea = { name: 'Léa Martin', email: 'lea@studio-martin.example' };
const sofia = { name: 'Sofia Moreau', email: 'sofia.moreau@example.org' };
const thomas = { name: 'Thomas Petit', email: 'thomas.petit@example.org' };
const ines = { name: 'Inès Garnier', email: 'ines.garnier@example.org' };

function ago(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

const HOUR = 60;
const DAY = 24 * HOUR;

const FIRST_NAMES = [
  'Alice',
  'Bastien',
  'Chloé',
  'David',
  'Emma',
  'Farid',
  'Gabrielle',
  'Hamza',
  'Iris',
  'Jules',
  'Karim',
  'Lina',
  'Maxime',
  'Nora',
  'Oscar',
  'Pauline',
];
const LAST_NAMES = ['Roux', 'Fontaine', 'Chevalier', 'Mercier', 'Blanc', 'Guérin', 'Faure'];

/** A large, realistic distribution list to stress the recipients UI. */
const committee: Contact[] = Array.from({ length: 48 }, (_, i) => {
  const first = FIRST_NAMES[i % FIRST_NAMES.length];
  const last = LAST_NAMES[i % LAST_NAMES.length];
  return { name: `${first} ${last}`, email: stripAccents(`${first}.${last}.${i}@example.org`).toLowerCase() };
});

const longReport = [
  'Bonjour à toutes et à tous,',
  'Voici le compte rendu complet du comité de pilotage de mardi. Il est long, je m’en excuse : prenez le temps de le lire avant notre prochaine réunion, plusieurs décisions vous concernent directement.',
  ...Array.from(
    { length: 9 },
    (_, i) =>
      `${i + 1}. Point ${i + 1} de l’ordre du jour\nNous avons passé en revue l’avancement du chantier, les risques identifiés et les arbitrages budgétaires associés. L’équipe a confirmé que les délais restaient tenables à condition de geler le périmètre d’ici la fin du mois. Les responsables de lot doivent transmettre leur estimation révisée avant vendredi, en précisant les dépendances avec les autres équipes et les besoins éventuels en renfort.`,
  ),
  'Le support de présentation est disponible ici : https://intranet.example.org/projets/refonte-plateforme/comites/2026/novembre/compte-rendu-comite-de-pilotage-version-definitive-relue-et-validee.pdf',
  'Merci à tous pour votre implication.\nThomas',
].join('\n\n');

const curated: DemoEmail[] = [
  {
    id: 'm22',
    threadId: 'comite',
    folder: 'inbox',
    from: thomas,
    to: [me, camille],
    cc: committee,
    subject:
      'Compte rendu du comité de pilotage du 17 novembre — décisions, planning révisé, arbitrages budgétaires et prochaines étapes pour chaque lot',
    body: longReport,
    date: ago(50),
    read: false,
    starred: false,
    labels: ['travail'],
    attachments: [{ name: 'compte-rendu-comite-de-pilotage-17-novembre-version-definitive.pdf', size: 2400000 }],
  },
  {
    // Léa's invitation, also in the demo calendar (mail/demo.ts): answered from here or there.
    id: 'invitation-workshop',
    folder: 'inbox',
    from: lea,
    to: [me],
    subject: 'Invitation : Atelier design system',
    body: 'Bonjour,\n\nJe t’invite à l’atelier design system de jeudi, pour mettre à plat nos composants.\n\nLéa',
    date: ago(3 * DAY),
    read: true,
    starred: false,
    labels: [],
    attachments: [{ name: 'invitation.ics', size: 1200, type: 'text/calendar', blobId: 'invitation:workshop' }],
  },
  {
    // Of Léa's Tuesday committee (mail/demo.ts), one date moved, then another called off.
    id: 'invitation-committee-moved',
    folder: 'inbox',
    from: lea,
    to: [me],
    subject: 'Invitation modifiée : Comité de lecture',
    body: 'Bonjour,\n\nLe comité de mardi prochain passe à 15h, une fois seulement.\n\nLéa',
    date: ago(12 * DAY),
    read: true,
    starred: false,
    labels: [],
    attachments: [{ name: 'invite.ics', size: 1100, type: 'text/calendar', blobId: 'invitation:committee-moved' }],
  },
  {
    // The workshop's first invitation, changed since by the one above.
    id: 'invitation-workshop-first',
    folder: 'inbox',
    from: lea,
    to: [me],
    subject: 'Invitation : Atelier design system (première version)',
    body: 'Bonjour,\n\nUn atelier d’une heure jeudi, pour commencer.\n\nLéa',
    date: ago(4 * DAY),
    read: true,
    starred: false,
    labels: [],
    attachments: [{ name: 'invitation.ics', size: 1100, type: 'text/calendar', blobId: 'invitation:workshop-first' }],
  },
  {
    // Léa's answers to the person's review (mail/demo.ts): declined, then another time proposed.
    id: 'invitation-review-reply',
    folder: 'inbox',
    from: lea,
    to: [me],
    subject: 'Refusé : Revue de la maquette avec Léa',
    body: 'Désolée, je ne suis pas disponible à 14h.\n\nLéa',
    date: ago(14 * DAY),
    read: true,
    starred: false,
    labels: [],
    attachments: [{ name: 'reply.ics', size: 600, type: 'text/calendar', blobId: 'invitation:review-reply' }],
  },
  {
    id: 'invitation-review-counter',
    folder: 'inbox',
    from: lea,
    to: [me],
    subject: 'Nouvel horaire proposé : Revue de la maquette avec Léa',
    body: 'Est-ce que 16h t’irait ?\n\nLéa',
    date: ago(14 * DAY - 10),
    read: true,
    starred: false,
    labels: [],
    attachments: [{ name: 'counter.ics', size: 700, type: 'text/calendar', blobId: 'invitation:review-counter' }],
  },
  {
    // An event sent to be added (METHOD:PUBLISH), in no calendar yet.
    id: 'invitation-concert',
    folder: 'inbox',
    from: camille,
    to: [me],
    subject: 'Concert du conservatoire samedi',
    body: 'Salut,\n\nJe te mets le concert de samedi en pièce jointe, si tu veux l’ajouter à ton agenda.\n\nCamille',
    date: ago(13 * DAY),
    read: true,
    starred: false,
    labels: [],
    attachments: [{ name: 'concert.ics', size: 700, type: 'application/ics', blobId: 'invitation:concert' }],
  },
  {
    id: 'invitation-committee-cancelled',
    folder: 'inbox',
    from: lea,
    to: [me],
    subject: 'Annulé : Comité de lecture',
    body: 'Bonjour,\n\nPas de comité dans deux semaines, on se retrouve la semaine suivante.\n\nLéa',
    date: ago(12 * DAY + 30),
    read: true,
    starred: false,
    labels: [],
    attachments: [{ name: 'invite.ics', size: 900, type: 'text/calendar', blobId: 'invitation:committee-cancelled' }],
  },
  {
    id: 'm1',
    folder: 'inbox',
    from: camille,
    to: [me],
    subject: "Point d'équipe de jeudi",
    body: "Salut,\n\nJe propose qu'on décale le point d'équipe de jeudi à 14h, la matinée est déjà bien chargée pour tout le monde.\n\nOrdre du jour :\n- retour sur les maquettes v2\n- planning du sprint suivant\n- questions ouvertes sur l'API\n\nDis-moi si ça te va.\n\nCamille",
    date: ago(25),
    read: false,
    starred: false,
    labels: ['travail'],
  },
  {
    id: 'm2',
    folder: 'inbox',
    from: { name: 'Banque Horizon', email: 'notifications@banque-horizon.example' },
    to: [me],
    subject: 'Votre relevé de novembre est disponible',
    hasHtml: true,
    body: 'Bonjour,\n\nVotre relevé de compte du mois de novembre est disponible dans votre espace client.\n\nVous le trouverez également en pièce jointe de ce message.\n\nCordialement,\nLe service client',
    date: ago(2 * HOUR),
    read: false,
    starred: false,
    labels: ['factures'],
    attachments: [{ name: 'releve-novembre.pdf', size: 182000 }],
  },
  {
    id: 'm3',
    folder: 'inbox',
    from: hugo,
    to: [me],
    subject: 'Photos du week-end',
    body: "Hello !\n\nVoilà les photos de la rando de samedi. La lumière au sommet était incroyable, je pense qu'on en fera un tirage.\n\nÀ refaire très vite.\n\nHugo",
    date: ago(5 * HOUR),
    read: true,
    starred: true,
    labels: ['perso'],
    attachments: [
      { name: 'sommet.jpg', size: 3200000 },
      { name: 'lac.jpg', size: 2800000 },
      { name: 'groupe.jpg', size: 3900000 },
    ],
  },
  {
    id: 'm4',
    threadId: 'devis',
    folder: 'inbox',
    from: lea,
    to: [me],
    subject: 'Re: Proposition de devis',
    body: "Bonjour,\n\nMerci pour votre retour. J'ai mis à jour le devis en tenant compte de vos remarques : la phase de recherche utilisateur est désormais séparée et optionnelle.\n\nLe nouveau total est de 8 400 € HT. Je reste disponible pour en discuter cette semaine.\n\nBien à vous,\nLéa Martin\n\nLe lundi 16 novembre 2026 à 10:12, Moi a écrit :\n> Bonjour Léa,\n>\n> Merci pour le devis. Pourriez-vous séparer la phase de recherche utilisateur, pour que nous puissions la rendre optionnelle ?\n>\n> Bien cordialement",
    date: ago(DAY + 3 * HOUR),
    read: true,
    starred: false,
    labels: ['travail'],
    attachments: [{ name: 'devis-v2.pdf', size: 96000 }],
  },
  {
    id: 'm5',
    folder: 'inbox',
    from: { name: 'Rail Express', email: 'billets@rail-express.example' },
    to: [me],
    subject: 'Votre billet Paris → Lyon',
    body: 'Bonjour,\n\nVotre réservation est confirmée.\n\nAller : vendredi 28 novembre, départ 08:12, arrivée 10:08\nVoiture 14, place 52\n\nPensez à télécharger votre billet avant le départ.\n\nBon voyage !',
    date: ago(DAY + 6 * HOUR),
    read: false,
    starred: false,
    labels: ['voyages'],
    attachments: [{ name: 'billet.pdf', size: 64000 }],
  },
  {
    id: 'm6',
    folder: 'inbox',
    from: { name: 'La Lettre du Dev', email: 'hebdo@lettre-du-dev.example' },
    to: [me],
    subject: 'Les nouveautés de la semaine',
    body: "Au sommaire cette semaine : les nouveautés des navigateurs, un retour d'expérience sur la migration d'une base de code vers TypeScript strict, et une sélection d'outils pour mieux tester vos interfaces.\n\nBonne lecture !",
    date: ago(2 * DAY),
    read: true,
    starred: false,
    labels: [],
    headers: { listUnsubscribe: true },
  },
  {
    id: 'm17',
    folder: 'inbox',
    from: { name: 'Réseau Pro', email: 'notifications@reseau-pro.example' },
    to: [me],
    subject: 'Camille Laurent a commenté votre publication',
    body: '« Super retour d’expérience, merci pour le partage ! »\n\nRépondez directement depuis l’application.',
    date: ago(3 * HOUR),
    read: false,
    starred: false,
    labels: [],
    headers: { listUnsubscribe: true },
  },
  {
    id: 'm18',
    folder: 'inbox',
    from: { name: 'Photogram', email: 'no-reply@photogram.example' },
    to: [me],
    subject: '3 nouvelles personnes vous suivent',
    body: 'Hugo Bernard et 2 autres personnes ont commencé à vous suivre. Découvrez leurs profils.',
    date: ago(DAY + 2 * HOUR),
    read: true,
    starred: false,
    labels: [],
  },
  {
    id: 'm19',
    folder: 'inbox',
    from: { name: 'Boutique Mode', email: 'offres@boutique-mode.example' },
    to: [me],
    subject: 'Black Friday : -40 % sur tout le site',
    body: 'Le Black Friday commence maintenant ! Profitez de -40 % sur toute la collection hiver jusqu’à dimanche minuit.',
    date: ago(6 * HOUR),
    read: false,
    starred: false,
    labels: [],
    headers: { listUnsubscribe: true },
  },
  {
    id: 'm20',
    folder: 'inbox',
    from: { name: 'Librairie du Coin', email: 'bonjour@librairie-du-coin.example' },
    to: [me],
    subject: 'Une réduction de 10 € sur votre prochain achat',
    body: 'Merci pour votre fidélité ! Bénéficiez de 10 € de réduction dès 40 € d’achat, valable jusqu’à la fin du mois.',
    date: ago(2 * DAY + 5 * HOUR),
    read: true,
    starred: false,
    labels: [],
    headers: { listUnsubscribe: true, precedence: 'bulk' },
  },
  {
    id: 'm21',
    folder: 'inbox',
    from: { name: 'Le Petit Écho', email: 'redaction@petit-echo.example' },
    to: [me],
    subject: 'Le récap de la semaine',
    body: 'Cette semaine : le nouveau plan vélo de la ville, la réouverture du marché couvert et notre sélection de sorties pour le week-end.',
    date: ago(8 * HOUR),
    read: false,
    starred: false,
    labels: [],
    headers: { listUnsubscribe: true },
  },
  {
    id: 'm7',
    threadId: 'diner',
    folder: 'inbox',
    from: sofia,
    to: [me],
    subject: 'Dîner samedi ?',
    body: "Coucou !\n\nOn organise un dîner samedi soir à la maison, vers 20h. Tu es partant ? Pas besoin d'apporter quoi que ce soit, sauf ta bonne humeur.\n\nBises,\nSofia",
    date: ago(3 * DAY),
    read: true,
    starred: false,
    labels: ['perso'],
  },
  {
    id: 'm8',
    folder: 'inbox',
    from: thomas,
    to: [me, camille],
    subject: 'Accès au dépôt',
    body: "Salut,\n\nJe t'ai ajouté au dépôt du projet avec les droits d'écriture. Le README explique comment lancer l'environnement de développement en local.\n\nN'hésite pas si tu bloques.\n\nThomas",
    date: ago(6 * DAY),
    read: true,
    starred: true,
    labels: ['travail'],
  },
  {
    id: 'm9',
    folder: 'inbox',
    from: { name: 'Énergie Verte', email: 'facturation@energie-verte.example' },
    to: [me],
    subject: "Votre facture d'électricité",
    body: "Bonjour,\n\nVotre facture d'un montant de 64,20 € est disponible. Elle sera prélevée le 5 du mois prochain.\n\nMerci de votre confiance.",
    date: ago(12 * DAY),
    read: true,
    starred: false,
    labels: ['factures'],
  },
  {
    id: 'm10',
    folder: 'inbox',
    from: ines,
    to: [me],
    subject: 'Recommandation de livres',
    body: "Comme promis, voici ma liste pour l'hiver : quelques romans, deux essais et un recueil de nouvelles que j'ai adoré.\n\nDis-moi ce que tu en penses quand tu en auras lu un !\n\nInès",
    date: ago(40 * DAY),
    read: true,
    starred: false,
    labels: ['perso'],
  },
  {
    id: 'm11',
    threadId: 'maquettes',
    folder: 'sent',
    from: me,
    to: [camille],
    subject: 'Re: Maquettes v2',
    body: "Merci Camille, les maquettes sont top. Deux petites remarques sur l'écran de paramètres, je te les détaille demain.",
    date: ago(DAY),
    read: true,
    starred: false,
    labels: ['travail'],
  },
  {
    id: 'm12',
    folder: 'sent',
    from: me,
    to: [sofia, hugo],
    subject: 'Week-end à Annecy',
    body: "Salut à tous les deux,\n\nJ'ai trouvé une location sympa au bord du lac pour le week-end du 13. On réserve ?",
    date: ago(8 * DAY),
    read: true,
    starred: false,
    labels: ['voyages'],
  },
  {
    id: 'm13',
    folder: 'drafts',
    from: me,
    to: [thomas],
    subject: 'Notes de réunion',
    body: "Salut Thomas,\n\nVoici mes notes de la réunion d'hier :\n- ",
    date: ago(4 * HOUR),
    read: true,
    starred: false,
    labels: [],
  },
  {
    id: 'm14',
    folder: 'archive',
    from: { name: 'Club de lecture', email: 'contact@club-lecture.example' },
    to: [me],
    subject: "Confirmation d'inscription",
    body: 'Bienvenue au club ! Votre inscription est confirmée. La prochaine rencontre aura lieu le premier mardi du mois.\n\nLe programme est sur www.club-lecture.example/programme. Une question ? Écrivez à contact@club-lecture.example.',
    date: ago(65),
    read: true,
    starred: false,
    labels: [],
  },
  {
    id: 'm-parcel',
    folder: 'archive',
    from: { name: 'Colis Express', email: 'suivi@colis-express.example' },
    to: [me],
    subject: 'Votre colis est en route',
    hasHtml: true,
    body: 'Bonjour,\n\nVotre colis est en route. Suivez-le sur https://colis-express.example/suivi/42 ou écrivez-nous à aide@colis-express.example.\n\nColis Express',
    date: ago(40),
    read: true,
    starred: false,
    labels: [],
  },
  {
    id: 'm-unverified',
    folder: 'archive',
    from: { name: 'Banque Horizon', email: 'securite@banque-horizon.example' },
    to: [me],
    subject: 'Confirmez vos coordonnées bancaires',
    hasHtml: true,
    body: 'Votre compte sera suspendu sous 24 heures si vous ne confirmez pas vos coordonnées.',
    date: ago(50),
    read: true,
    starred: false,
    labels: [],
  },
  {
    id: 'm-quote',
    folder: 'archive',
    from: lea,
    to: [me],
    subject: 'Re: Devis pour le site',
    hasHtml: true,
    body: 'Parfait, je lance la maquette lundi.\n\nLéa',
    date: ago(55),
    read: true,
    starred: false,
    labels: [],
  },
  {
    id: 'm15',
    folder: 'spam',
    from: { name: 'Super Gagnant', email: 'win@promo-incroyable.example' },
    to: [me],
    subject: 'Félicitations, vous avez gagné un smartphone !!!',
    hasHtml: true,
    body: 'Cliquez vite pour récupérer votre lot avant minuit.',
    date: ago(7 * HOUR),
    read: false,
    starred: false,
    labels: [],
  },
  {
    id: 'm16',
    folder: 'trash',
    from: { name: 'Boutique Mode', email: 'offres@boutique-mode.example' },
    to: [me],
    subject: 'Jusqu’à -50 % ce week-end',
    body: 'Profitez de nos offres exceptionnelles sur toute la collection.',
    date: ago(4 * DAY),
    read: true,
    starred: false,
    labels: [],
    headers: { listUnsubscribe: true },
  },
  {
    id: 'm23',
    threadId: 'devis',
    folder: 'sent',
    from: me,
    to: [lea],
    subject: 'Proposition de devis',
    body: 'Bonjour Léa,\n\nMerci pour le devis. Pourriez-vous séparer la phase de recherche utilisateur, pour que nous puissions la rendre optionnelle ?\n\nBien cordialement',
    date: ago(2 * DAY + 9 * HOUR),
    read: true,
    starred: false,
    labels: ['travail'],
  },
  {
    id: 'm24',
    threadId: 'maquettes',
    folder: 'inbox',
    from: camille,
    to: [me],
    subject: 'Maquettes v2',
    body: 'Hello,\n\nLes maquettes v2 sont prêtes, je te mets le lien dans le dossier partagé. J’ai surtout retravaillé l’écran de paramètres et la navigation mobile.\n\nTon avis m’intéresse !\n\nCamille',
    date: ago(DAY + 4 * HOUR),
    read: true,
    starred: false,
    labels: ['travail'],
  },
  {
    id: 'm25',
    threadId: 'diner',
    folder: 'sent',
    from: me,
    to: [sofia],
    subject: 'Re: Dîner samedi ?',
    body: 'Avec plaisir ! J’apporte le dessert.\n\nLe dimanche 15 novembre 2026 à 18:20, Sofia Moreau a écrit :\n> Coucou !\n>\n> On organise un dîner samedi soir à la maison, vers 20h. Tu es partant ?',
    date: ago(3 * DAY - 2 * HOUR),
    read: true,
    starred: false,
    labels: ['perso'],
  },
  {
    id: 'm26',
    threadId: 'diner',
    folder: 'inbox',
    from: sofia,
    to: [me, hugo],
    subject: 'Re: Dîner samedi ?',
    body: 'Génial ! Hugo vient aussi, du coup on sera six.\n\nLe dimanche 15 novembre 2026 à 20:05, Moi a écrit :\n> Avec plaisir ! J’apporte le dessert.',
    date: ago(2 * DAY + 5 * HOUR),
    read: true,
    starred: false,
    labels: ['perso'],
  },
  {
    id: 'm27',
    threadId: 'diner',
    folder: 'inbox',
    from: hugo,
    to: [sofia, me],
    subject: 'Re: Dîner samedi ?',
    body: 'Je m’occupe du vin. Quelqu’un a une préférence ?\n\nLe lundi 16 novembre 2026 à 15:00, Sofia Moreau a écrit :\n> Génial ! Hugo vient aussi, du coup on sera six.',
    date: ago(2 * DAY),
    read: true,
    starred: false,
    labels: ['perso'],
  },
  {
    id: 'm28',
    threadId: 'diner',
    folder: 'inbox',
    from: sofia,
    to: [me, hugo],
    subject: 'Re: Dîner samedi ?',
    body: 'Du rouge, ce sera parfait avec le plat. À samedi !\n\nLe lundi 16 novembre 2026 à 20:10, Hugo Bernard a écrit :\n> Je m’occupe du vin. Quelqu’un a une préférence ?',
    date: ago(5 * HOUR),
    read: false,
    starred: false,
    labels: ['perso'],
  },
  {
    id: 'm29',
    threadId: 'comite',
    folder: 'inbox',
    from: camille,
    to: [thomas],
    cc: [me, ...committee],
    subject:
      'Re: Compte rendu du comité de pilotage du 17 novembre — décisions, planning révisé, arbitrages budgétaires et prochaines étapes pour chaque lot',
    body: 'Merci Thomas pour ce compte rendu très complet. Une précision sur le point 4 : le gel du périmètre concerne aussi les demandes déjà en cours d’estimation.\n\nCamille\n\nLe mercredi 18 novembre 2026 à 19:05, Thomas Petit a écrit :\n> Bonjour à toutes et à tous,\n>\n> Voici le compte rendu complet du comité de pilotage de mardi.',
    date: ago(15),
    read: false,
    starred: false,
    labels: ['travail'],
  },
  {
    id: 'm30',
    folder: 'inbox',
    from: { name: 'Salon des métiers', email: 'annonces@salon-metiers.example' },
    to: [{ name: 'Exposants', email: 'exposants@salon-metiers.example' }],
    subject: 'Inscriptions au salon de printemps',
    body: 'Bonjour,\n\nLes inscriptions des exposants au salon de printemps sont ouvertes jusqu’au 15 janvier.\n\nL’équipe du salon',
    date: ago(20 * DAY),
    read: true,
    starred: false,
    labels: [],
    // Sent to a list: it came through the team's address, which the reply goes out as.
    headers: { deliveredTo: ['equipe@amana.test'] },
  },
];

/** Generated volume, adjustable with `?emails=N` in the URL (0 to disable). */
function generatedCount(): number {
  try {
    const value = new URLSearchParams(window.location.search).get('emails');
    if (value !== null && /^\d+$/.test(value)) return Math.min(Number(value), 100_000);
  } catch {
    // Fall back to the default volume.
  }
  return 10_000;
}

/**
 * A delivery notice: an honest link, one whose text names another site (its "o" is a Cyrillic one,
 * xn--clis-express-4fk), a mailto link.
 */
const parcelHtml = `<!doctype html>
<html><body style="font-family: Helvetica, Arial, sans-serif; color:#28344a;">
  <h1 style="font-size:20px;">Votre colis est en route</h1>
  <p><a href="https://colis-express.example/suivi/42?utm_source=email&amp;utm_campaign=livraison&amp;mc_eid=8f2a">Suivre mon colis</a></p>
  <p>Frais de douane à régler : <a href="https://c\u043elis-express.example/payer">www.colis-express.example/payer</a></p>
  <p><a href="mailto:aide@colis-express.example?subject=Mon%20colis%2042&amp;body=Bonjour%2C">Écrire au service client</a></p>
  <p><a href="#bas">Aller en bas</a></p>
  <p id="bas">Colis Express</p>
</body></html>`;

/** A reply as Gmail writes it: the answer, then the message it answers. */
const replyHtml = `<!doctype html>
<html><body>
  <div dir="ltr"><p>Parfait, je lance la maquette lundi.</p><p>Léa</p></div>
  <div class="gmail_quote">
    <div dir="ltr" class="gmail_attr">Le mar. 3 nov., Moi &lt;moi@amana.test&gt; a écrit :</div>
    <blockquote class="gmail_quote" style="margin:0 0 0 .8ex; border-left:1px #ccc solid; padding-left:1ex">
      <p>Bonjour Léa, le devis nous convient. Quand peux-tu commencer ?</p>
    </blockquote>
  </div>
</body></html>`;

/** Spam, as it comes: a link to follow and a remote image. */
const prizeHtml = `<!doctype html>
<html><body style="font-family: Arial, sans-serif;">
  <h1>Vous avez gagné !</h1>
  <p><img src="https://promo-incroyable.example/smartphone.png" alt="Smartphone" width="200"></p>
  <p><a href="https://promo-incroyable.example/lot">Récupérer mon lot</a></p>
</body></html>`;

/**
 * A message whose sender failed DMARC (demoUnverified): a sign-in page in disguise, with a banner
 * pinned over the reader and a page sized on the frame, which grows with it.
 */
const phishingHtml = `<!doctype html>
<html><head><style>html, body { height: 100%; } body { padding-bottom: 24px; }</style></head>
<body style="font-family: Arial, sans-serif;">
  <div id="banner" style="position: fi\\78 ed; top: 0; left: 0; right: 0; background: #c00; color: #fff;">Session expirée : reconnectez-vous</div>
  <p>Votre compte sera suspendu sous 24 heures si vous ne confirmez pas vos coordonnées.</p>
  <p><a href="https://banque-horizon.example.invalid/connexion">Confirmer mes coordonnées</a></p>
</body></html>`;

/** How the demo's mailing lists say to leave them: in one click, by a message, on a page. */
export const demoUnsubscribe: Record<string, Unsubscribe> = {
  m21: {
    oneClick: 'https://petit-echo.example/desabonnement?u=42',
    web: 'https://petit-echo.example/desabonnement?u=42',
  },
  m19: { mail: 'mailto:desabonnement@boutique-mode.example?subject=D%C3%A9sabonnement' },
  m17: { web: 'https://reseau-pro.example/preferences' },
};

/** Demo messages whose sender failed authentication, as the receiving server would have found. */
export const demoUnverified = new Set(['m-unverified']);

/**
 * HTML versions of demo messages, by id: what a bank's mailing really looks
 * like, remote logo and tracking pixel included. Images are "remote" (served
 * from the app's public folder by absolute URL): hidden until the reader asks.
 */
export function demoHtml(id: string): string | null {
  if (id === 'm-parcel') return parcelHtml;
  if (id === 'm15') return prizeHtml;
  if (id === 'm-quote') return replyHtml;
  if (id === 'm-unverified') return phishingHtml;
  if (id !== 'm2') return null;
  const asset = `${location.origin}/demo/banque-horizon.png`;
  return `<!doctype html>
<html><head><style>
  .card { max-width: 560px; margin: 0 auto; border: 1px solid #e3e7ef; border-radius: 8px; }
  .cta { display: inline-block; padding: 12px 22px; background: #1d3a6e; color: #ffffff; border-radius: 6px; text-decoration: none; font-weight: 600; }
</style></head>
<body style="background:#f4f6fa; padding:24px 12px; font-family: Helvetica, Arial, sans-serif; color:#28344a;">
  <table class="card" role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;">
    <tr><td style="padding:24px 28px; border-bottom:3px solid #f2c14e;">
      <img src="${asset}" width="180" height="40" alt="Banque Horizon">
    </td></tr>
    <tr><td style="padding:28px;">
      <h1 style="margin:0 0 12px; font-size:22px; color:#1d3a6e;">Votre relevé de novembre est disponible</h1>
      <p style="margin:0 0 16px; line-height:1.6;">Bonjour,</p>
      <p style="margin:0 0 16px; line-height:1.6;">Votre relevé de compte du mois de novembre est disponible dans votre espace client. Vous le trouverez également en pièce jointe de ce message.</p>
      <table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 24px; width:100%; border-collapse:collapse; font-size:14px;">
        <tr><td style="padding:8px 0; border-bottom:1px solid #e3e7ef;">Solde au 30 novembre</td><td style="padding:8px 0; border-bottom:1px solid #e3e7ef; text-align:right; font-weight:600;">2 418,36 €</td></tr>
        <tr><td style="padding:8px 0;">Opérations du mois</td><td style="padding:8px 0; text-align:right;">27</td></tr>
      </table>
      <a class="cta" href="https://banque-horizon.example/espace-client">Accéder à mon espace</a>
      <p style="margin:24px 0 0; line-height:1.6;">Cordialement,<br>Le service client</p>
    </td></tr>
    <tr><td style="padding:16px 28px; background:#f4f6fa; font-size:12px; color:#6b7689; border-radius:0 0 8px 8px;">
      Banque Horizon ne vous demandera jamais vos codes par e-mail.
    </td></tr>
  </table>
  <img src="${location.origin}/demo/pixel.gif?m=m2" width="1" height="1" alt="">
</body></html>`;
}

export const initialEmails: DemoEmail[] = [...curated, ...generateEmails(generatedCount(), me)];

/** What the team's shared mailbox holds: mail for the whole team, and what its members sent as it. */
export const teamEmails: DemoEmail[] = [
  {
    id: 't1',
    folder: 'inbox',
    from: { name: 'Nora Chevalier', email: 'nora.chevalier@client.example' },
    to: [team],
    subject: 'Demande de devis pour la refonte du site',
    body: "Bonjour à toute l'équipe,\n\nNous souhaiterions un devis pour la refonte de notre site, avec un espace client. Pouvez-vous nous proposer un rendez-vous la semaine prochaine ?\n\nBien cordialement,\nNora Chevalier",
    date: ago(2 * HOUR),
    read: false,
    starred: false,
    labels: [],
  },
  {
    id: 't2',
    threadId: 'salon',
    folder: 'inbox',
    from: camille,
    to: [team],
    subject: 'Salon du numérique : qui tient le stand ?',
    body: "Salut l'équipe,\n\nLe salon a lieu le 12. Il faut deux personnes le matin et deux l'après-midi. Répondez ici avec vos disponibilités.\n\nCamille",
    date: ago(DAY),
    read: true,
    starred: true,
    labels: [],
  },
  {
    id: 't3',
    threadId: 'salon',
    folder: 'sent',
    from: team,
    to: [camille],
    subject: 'Re: Salon du numérique : qui tient le stand ?',
    body: "Hugo et moi prenons le matin. Il reste l'après-midi à couvrir.",
    date: ago(DAY - 3 * HOUR),
    read: true,
    starred: false,
    labels: [],
  },
];

/** A colleague away, whose mailbox was delegated to the demo person: read and handled, not written from. */
export const absent: Contact = { name: 'Sofia Moreau', email: 'sofia@amana.test' };

export const absentEmails: DemoEmail[] = [
  {
    id: 'd1',
    folder: 'inbox',
    from: { name: 'Bruno Lefèvre', email: 'bruno.lefevre@fournisseur.example' },
    to: [absent],
    subject: 'Facture de novembre à valider',
    body: 'Bonjour Sofia,\n\nVous trouverez la facture de novembre. Pouvez-vous la valider avant vendredi ?\n\nMerci,\nBruno Lefèvre',
    date: ago(3 * HOUR),
    read: false,
    starred: false,
    labels: [],
  },
  {
    id: 'd2',
    folder: 'inbox',
    from: camille,
    to: [absent],
    subject: 'Point budget reporté',
    body: 'Sofia, on décale le point budget à ton retour.\n\nCamille',
    date: ago(2 * DAY),
    read: true,
    starred: false,
    labels: [],
  },
];
