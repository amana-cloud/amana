"""Populate the local Compose stack with Timu channels, direct conversations and their histories.

Five channels; direct conversations between moi, camille and hugo, and one of the three; a long
history in général over several days (pages, day separators); a thread, reactions and a quoted
message; and, for moi and camille, unread messages and a mention. Run again to set the unread back.

Run from the repository root with python3 script/seed-timu.py.
Use ISSUERD_PORT or KEYCLOAK_PORT when the development identity provider uses a different port,
and TIMU_URL when Timu answers elsewhere than http://127.0.0.1:8591 (another instance: see
script/instance.sh).
"""

import json
import os
import subprocess
from urllib.parse import urlencode
from urllib.request import Request, urlopen

ROOMS = [
    (
        "atelier-public", "public", "camille", ["hugo"],
        [
            (1510, "camille", "Pour l’atelier de vendredi, je propose de commencer par les retours du support."),
            (1495, "hugo", "Je prépare trois cas concrets. Le plus fréquent concerne le changement de boîte mail."),
            (122, "camille", "On garde vingt minutes pour parcourir les trois cas, puis chacun essaie le parcours sur mobile."),
            (92, "hugo", "J’apporte le téléphone de test. Qui veut prendre les notes ?"),
            (67, "camille", "Je m’en occupe. Vous pouvez nous rejoindre ici avant l’atelier."),
        ],
    ),
    (
        "atelier-privé", "private", "moi", ["hugo"],
        [
            (1478, "hugo", "Pour la répétition de l’atelier, on garde les deux variantes de navigation ?"),
            (1463, "moi", "Oui. On fera essayer la première sans consigne, puis la seconde avec le même exercice."),
            (74, "hugo", "J’ai préparé les tâches et la grille de prise de notes."),
            (65, "moi", "Je garde la grille ici jusqu’à la fin de la répétition."),
        ],
    ),
    (
        "prépa-lancement", "private", "camille", ["hugo"],
        [
            (1460, "camille", "On prépare ici le déroulé avant de le présenter à l’équipe."),
            (115, "hugo", "La démo tient en six minutes. Il reste à caler le passage entre les deux écrans."),
            (95, "camille", "Je prends la première partie, tu enchaînes sur les questions du support."),
        ],
    ),
    (
        "revue-design", "private", "moi", ["camille"],
        [
            (1530, "camille", "J’ai resserré la liste des discussions pour que les noms longs restent lisibles."),
            (1505, "moi", "Sur téléphone, je préfère voir le nom du canal et garder les membres derrière un bouton."),
            (106, "camille", "Ça marche. Je garde aussi le cadenas devant le nom des canaux privés."),
            (86, "moi", "On regarde le contraste en thème sombre cet après-midi ?"),
            (70, "camille", "Oui, je prépare les deux thèmes côte à côte."),
        ],
    ),
    (
        "général", "public", "moi", ["camille", "hugo"],
        [
            (1560, "camille", "Pour la revue de demain, je propose de partir du parcours d’une personne qui arrive dans l’équipe."),
            (1542, "hugo", "Bonne idée. Je vais noter les endroits où on hésite entre un canal et un message direct."),
            (1534, "moi", "Gardons aussi quelques minutes pour le parcours sur téléphone."),
            (173, "hugo", "J’ai repris les retours du support ce matin. Deux personnes cherchaient les canaux depuis la liste des discussions."),
            (148, "camille", "Je vais leur faire essayer « Parcourir les canaux » pendant l’atelier."),
            (141, "moi", "On peut utiliser atelier-public pour ça. L’historique est déjà là quand on rejoint la discussion."),
            (95, "hugo", "Je prendrai les notes sur mobile. Est-ce qu’on regarde aussi les invitations ?"),
            (90, "moi", "Oui, juste après. On garde la préparation du design dans son canal privé."),
            (73, "camille", "Parfait. Je vous retrouve ici après la revue pour partager ce qu’on a appris."),
        ],
    ),
]


DIRECTS = [
    (
        ["moi", "camille"],
        [
            (2900, "camille", "Tu as eu le temps de regarder la nouvelle liste des discussions ?"),
            (2890, "moi", "Pas encore, je regarde ça demain matin."),
            (1440, "moi", "C’est beaucoup plus lisible avec les noms en gras pour les non-lus."),
            (1438, "camille", "Super ! Je mets la même règle sur le mobile."),
            (30, "camille", "Tu peux relire ma proposition de planning avant ce soir ?"),
            (12, "camille", "Je l’ai mise dans le dossier partagé, la deuxième page surtout."),
            (4, "camille", "Et dis-moi si le créneau de jeudi te va 🙂"),
        ],
    ),
    (
        ["moi", "hugo"],
        [
            (4300, "hugo", "Salut ! Tu as les accès au téléphone de test ?"),
            (4290, "moi", "Oui, je te les envoie."),
            (300, "moi", "Le téléphone est sur mon bureau si tu en as besoin cet après-midi."),
            (290, "hugo", "Merci, je passe le prendre vers 15 h."),
        ],
    ),
    (
        ["camille", "hugo"],
        [
            (500, "hugo", "Tu as la liste des participants de l’atelier ?"),
            (20, "hugo", "Je n’arrive pas à ouvrir le tableau, tu peux me le renvoyer ?"),
        ],
    ),
    (
        ["moi", "camille", "hugo"],
        [
            (1600, "hugo", "On se fait un déjeuner tous les trois vendredi ?"),
            (1590, "camille", "Avec plaisir ! Le nouveau restaurant en bas ?"),
            (1585, "moi", "Parfait pour moi."),
            (45, "hugo", "Je réserve pour 12 h 30 alors."),
            (8, "camille", "Top, à vendredi 👍"),
        ],
    ),
]

# A long history in général, before the rest: authors in turn, every three quarters of an hour.
CHATTER = [
    "Bonjour à tous !",
    "Quelqu’un a le lien vers la maquette de la page d’accueil ?",
    "Je l’ai mis dans le canal revue-design.",
    "Merci !",
    "La mise en production de cet après-midi est décalée à demain.",
    "Bien noté.",
    "Est-ce que la salle Atlas est libre à 14 h ?",
    "Oui, je viens de vérifier.",
    "Petit rappel : la revue de sprint est jeudi à 16 h.",
    "Je ne pourrai pas y être, je vous envoie mes notes avant.",
    "Les retours du support sont dans le tableau partagé.",
    "Super, je regarde ça.",
    "Le nouveau formulaire d’inscription est en ligne sur l’environnement de test.",
    "J’ai trouvé un petit souci sur le bouton de validation, je vous envoie une capture.",
    "Corrigé, merci pour le signalement !",
    "Qui s’occupe du compte rendu de la réunion de ce matin ?",
    "Je m’en charge.",
    "On commande des cafés pour l’atelier ?",
    "Bonne idée, je m’en occupe.",
    "Bon week-end à tous !",
]


def subject(username):
    port = os.environ.get("KEYCLOAK_PORT") or os.environ.get("ISSUERD_PORT", "8592")
    token_url = f"http://127.0.0.1:{port}/realms/amana/protocol/openid-connect/token"
    login = urlencode({
        "grant_type": "password",
        "client_id": "amana-web",
        "username": username,
        "password": "amana-dev",
    }).encode()
    with urlopen(token_url, data=login, timeout=15) as response:
        token = json.load(response)["access_token"]
    timu = os.environ.get("TIMU_URL", "http://127.0.0.1:8591")
    request = Request(f"{timu}/timu/me", headers={"Authorization": f"Bearer {token}"})
    with urlopen(request, timeout=15) as response:
        return json.load(response)["id"]


def main():
    subjects = {name: subject(name) for name in ("moi", "camille", "hugo")}
    rooms = [
        {
            "name": name,
            "visibility": visibility,
            "owner": subjects[owner],
            "members": [subjects[person] for person in [owner, *guests]],
            "history": [
                {"minutes": minutes, "author": subjects[author], "body": body}
                for minutes, author, body in messages
            ],
        }
        for name, visibility, owner, guests, messages in ROOMS
    ]
    directs = [
        {
            "members": [subjects[person] for person in members],
            "history": [
                {"minutes": minutes, "author": subjects[author], "body": body}
                for minutes, author, body in messages
            ],
        }
        for members, messages in DIRECTS
    ]
    authors = [subjects["camille"], subjects["hugo"], subjects["moi"]]
    chatter = [
        {"minutes": 4400 - i * 45, "author": authors[i % 3], "body": body}
        for i, body in enumerate(CHATTER * 3)
    ]
    subprocess.run(
        [
            "docker", "compose", "exec", "-T", "postgres", "psql", "-X", "-U", "timu", "-d", "timu",
            "-v", "ON_ERROR_STOP=1", "-v", "rooms=" + json.dumps(rooms, ensure_ascii=False),
            "-v", "directs=" + json.dumps(directs, ensure_ascii=False),
            "-v", "chatter=" + json.dumps(chatter, ensure_ascii=False),
            "-v", "moi=" + subjects["moi"], "-v", "camille=" + subjects["camille"], "-v", "hugo=" + subjects["hugo"],
        ],
        input=SEED_SQL + EXTRA_SQL,
        text=True,
        check=True,
    )


SEED_SQL = """
BEGIN;
SELECT pg_advisory_xact_lock(72463014);
CREATE TEMP TABLE examples ON COMMIT DROP AS
SELECT * FROM jsonb_to_recordset(:'rooms'::jsonb)
    AS x(name text, visibility text, owner text, members text[], history jsonb);

-- Resolve by creator and name so a fresh stack gets its own UUIDv7s.
ALTER TABLE examples ADD COLUMN room uuid;
UPDATE examples x SET room = (
    SELECT c.id FROM conversation c WHERE c.name = x.name AND c.owner_subject = x.owner
);
UPDATE examples SET room = uuidv7() WHERE room IS NULL;
INSERT INTO conversation (id, kind, name, visibility, owner_subject)
SELECT room, 'channel', name, visibility, owner FROM examples
ON CONFLICT (id) DO NOTHING;
-- A channel changed since (a test, someone) gets its visibility back.
UPDATE conversation c SET visibility = x.visibility FROM examples x WHERE c.id = x.room;
INSERT INTO conversation_member (conversation_id, subject)
SELECT room, unnest(members) FROM examples ON CONFLICT DO NOTHING;

INSERT INTO message (id, conversation_id, author_subject, created_at, body)
SELECT uuidv7(-make_interval(mins => m.minutes)), x.room, m.author,
       now() - make_interval(mins => m.minutes), convert_to(m.body, 'UTF8')
FROM examples x
CROSS JOIN LATERAL jsonb_to_recordset(x.history) AS m(minutes int, author text, body text)
WHERE NOT EXISTS (
    SELECT FROM message WHERE conversation_id=x.room AND author_subject=m.author AND body=convert_to(m.body,'UTF8')
);
COMMIT;
"""

EXTRA_SQL = """
BEGIN;
SELECT pg_advisory_xact_lock(72463015);

-- Direct conversations, found again by their members.
CREATE TEMP TABLE directs ON COMMIT DROP AS
SELECT * FROM jsonb_to_recordset(:'directs'::jsonb) AS x(members text[], history jsonb);
ALTER TABLE directs ADD COLUMN room uuid;
UPDATE directs d SET room = (
    SELECT c.id FROM conversation c
    WHERE c.kind = 'direct'
      AND (SELECT array_agg(subject ORDER BY subject) FROM conversation_member WHERE conversation_id = c.id)
        = (SELECT array_agg(s ORDER BY s) FROM unnest(d.members) s)
    LIMIT 1
);
UPDATE directs SET room = uuidv7() WHERE room IS NULL;
INSERT INTO conversation (id, kind) SELECT room, 'direct' FROM directs ON CONFLICT (id) DO NOTHING;
INSERT INTO conversation_member (conversation_id, subject)
SELECT room, unnest(members) FROM directs ON CONFLICT DO NOTHING;
INSERT INTO message (id, conversation_id, author_subject, created_at, body)
SELECT uuidv7(-make_interval(mins => m.minutes)), d.room, m.author,
       now() - make_interval(mins => m.minutes), convert_to(m.body, 'UTF8')
FROM directs d
CROSS JOIN LATERAL jsonb_to_recordset(d.history) AS m(minutes int, author text, body text)
WHERE NOT EXISTS (
    SELECT FROM message WHERE conversation_id=d.room AND author_subject=m.author AND body=convert_to(m.body,'UTF8')
);

-- général: a long history before the rest, once.
CREATE TEMP TABLE general ON COMMIT DROP AS
SELECT id FROM conversation WHERE kind = 'channel' AND name = 'général' AND owner_subject = :'moi';
INSERT INTO message (id, conversation_id, author_subject, created_at, body)
SELECT uuidv7(-make_interval(mins => m.minutes)), g.id, m.author,
       now() - make_interval(mins => m.minutes), convert_to(m.body, 'UTF8')
FROM general g
CROSS JOIN LATERAL jsonb_to_recordset(:'chatter'::jsonb) AS m(minutes int, author text, body text)
WHERE (SELECT count(*) FROM message WHERE conversation_id = g.id) < 40;

-- A thread under Hugo's message on the support's feedback, once.
CREATE TEMP TABLE support ON COMMIT DROP AS
SELECT m.id, m.conversation_id FROM message m JOIN general g ON g.id = m.conversation_id
WHERE m.body = convert_to('J’ai repris les retours du support ce matin. Deux personnes cherchaient les canaux depuis la liste des discussions.', 'UTF8');
INSERT INTO message (id, conversation_id, author_subject, created_at, body, parent_id)
SELECT uuidv7(-make_interval(mins => r.minutes)), s.conversation_id, r.author,
       now() - make_interval(mins => r.minutes), convert_to(r.body, 'UTF8'), s.id
FROM support s
CROSS JOIN (VALUES
    (170, :'camille', 'Ils passaient par la recherche ?'),
    (165, :'hugo', 'Non, ils faisaient défiler la liste. Le bouton « Parcourir » ne se voyait pas.'),
    (160, :'moi', 'On peut le remonter en haut de la liste, je fais une proposition.')
) AS r(minutes, author, body)
WHERE NOT EXISTS (SELECT FROM message WHERE parent_id = s.id);

-- Reactions on a few messages of général.
INSERT INTO reaction (message_id, subject, emoji)
SELECT m.id, who, emoji
FROM message m JOIN general g ON g.id = m.conversation_id
CROSS JOIN (VALUES (:'camille', '👍'), (:'hugo', '👍'), (:'moi', '🎉')) AS r(who, emoji)
WHERE m.parent_id IS NULL AND m.body IN (
    convert_to('Parfait. Je vous retrouve ici après la revue pour partager ce qu’on a appris.', 'UTF8'),
    convert_to('Corrigé, merci pour le signalement !', 'UTF8')
)
ON CONFLICT DO NOTHING;

-- Hugo names moi in général, after a message quoted from Camille.
INSERT INTO message (id, conversation_id, author_subject, created_at, body, reply_to_id)
SELECT uuidv7(-interval '6 minutes'), g.id, :'hugo', now() - interval '6 minutes',
       convert_to('@Moi tu peux valider le planning de l’atelier avant midi ?', 'UTF8'),
       (SELECT id FROM message WHERE conversation_id = g.id AND parent_id IS NULL
          AND body = convert_to('Parfait. Je vous retrouve ici après la revue pour partager ce qu’on a appris.', 'UTF8'))
FROM general g
WHERE NOT EXISTS (
    SELECT FROM message WHERE conversation_id = g.id
      AND body = convert_to('@Moi tu peux valider le planning de l’atelier avant midi ?', 'UTF8')
);
INSERT INTO notification (recipient, kind, conversation_id, message_id)
SELECT :'moi', 'mention', m.conversation_id, m.id FROM message m JOIN general g ON g.id = m.conversation_id
WHERE m.body = convert_to('@Moi tu peux valider le planning de l’atelier avant midi ?', 'UTF8')
ON CONFLICT DO NOTHING;

-- Unread, as each run leaves it: in each conversation, what came in the last 80 minutes is new to moi
-- and camille.
UPDATE conversation_member cm SET last_read = (
    SELECT m.id FROM message m
    WHERE m.conversation_id = cm.conversation_id AND m.parent_id IS NULL
      AND m.created_at < now() - interval '80 minutes'
    ORDER BY m.id DESC LIMIT 1
)
WHERE cm.subject IN (:'moi', :'camille');
COMMIT;
"""


if __name__ == "__main__":
    main()
