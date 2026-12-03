"""Populate the local Compose stack with five Timu channels and their message histories.

Run from the repository root with python3 scripts/seed-timu.py.
Use ISSUERD_PORT or KEYCLOAK_PORT when the development identity provider uses a different port.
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


def subject(username):
    port = os.environ.get("KEYCLOAK_PORT") or os.environ.get("ISSUERD_PORT", "8080")
    token_url = f"http://127.0.0.1:{port}/realms/amana/protocol/openid-connect/token"
    login = urlencode({
        "grant_type": "password",
        "client_id": "amana-web",
        "username": username,
        "password": "amana-dev",
    }).encode()
    with urlopen(token_url, data=login, timeout=15) as response:
        token = json.load(response)["access_token"]
    request = Request("http://127.0.0.1:8591/timu/me", headers={"Authorization": f"Bearer {token}"})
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
    subprocess.run(
        [
            "docker", "compose", "exec", "-T", "postgres", "psql", "-X", "-U", "timu", "-d", "timu",
            "-v", "ON_ERROR_STOP=1", "-v", "rooms=" + json.dumps(rooms, ensure_ascii=False),
        ],
        input=SEED_SQL,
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


if __name__ == "__main__":
    main()
