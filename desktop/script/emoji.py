#!/usr/bin/env python3
"""Writes assets/emoji/{en,fr}.json, the emojis the desktop client's picker offers, from
emojibase-data, the package the web client reads (MIT license, https://emojibase.dev):

    python3 script/emoji.py ../client/node_modules/emojibase-data

Each file holds the groups in their order, each with its name and its emojis in theirs: the emoji,
its name, and the words it is found by. The skin tone components are left out, as on the web.
"""

import json
import sys
from pathlib import Path

COMPONENTS = 2


def main(source: Path) -> None:
    version = json.loads((source / "package.json").read_text())["version"]
    out = Path(__file__).resolve().parent.parent / "assets" / "emoji"
    out.mkdir(parents=True, exist_ok=True)
    for lang in ("en", "fr"):
        emojis = json.loads((source / lang / "compact.json").read_text())
        messages = json.loads((source / lang / "messages.json").read_text())
        groups = []
        for group in sorted(messages["groups"], key=lambda g: g["order"]):
            if group["order"] == COMPONENTS:
                continue
            members = sorted(
                (e for e in emojis if e.get("group") == group["order"]), key=lambda e: e.get("order", 0)
            )
            groups.append(
                {
                    "name": group["message"],
                    "emojis": [[e["unicode"], e["label"], e.get("tags", [])] for e in members],
                }
            )
        data = {"source": f"emojibase-data {version}, MIT license", "groups": groups}
        (out / f"{lang}.json").write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
