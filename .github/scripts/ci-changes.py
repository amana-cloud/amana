"""Select CI jobs from paths changed by a pull request or a push to main."""

import json
import os
import subprocess
import sys
from fnmatch import fnmatchcase

# Playwright's stack suite exercises the client against the development services.
# The SQL model has its own check and needs only PostgreSQL.
rust_workspace = ("Cargo.toml", "Cargo.lock", "rustfmt.toml", ".cargo/*", "rust-toolchain*")
paths = {
    "client": ("client/*",),
    "mobile": ("mobile/*",),
    # The desktop client is a crate of its own, outside the services' workspace,
    # styled with the web client's token files, encrypting with the crate it shares
    # with the mobile app. Its job also checks the mobile app's bindings to that crate.
    "desktop": (
        "desktop/*", "client/src/styles/*", "rustfmt.toml",
        "crates/client-crypto/*", "crates/client-crypto-ffi/*",
    ),
    "stack": (
        "client/*", "compose.yaml", "docker-compose.ci.yml", ".dockerignore",
        "config/issuerd/*", "config/postgres/*", "config/stalwart/*", "config/livekit/*",
        "script/generate-certs.sh", "script/setup-*.sh", "script/seed-mail.ts",
        "sync/Dockerfile", "crates/*", "timu/*",
    ),
    "sync": ("sync/*", "crates/*", *rust_workspace),
    "timu": ("timu/*.rs", "timu/Cargo.toml", "timu/Dockerfile", *rust_workspace),
    "model": ("timu/migrations/*", "timu/tests/*.sql"),
}
workflow = {".github/workflows/ci.yml", ".github/scripts/ci-changes.py"}
# Paths a pattern above takes in, but a job does not use: the native clients' crate is no service's.
native = ("crates/client-crypto/*", "crates/client-crypto-ffi/*")
unused = {"sync": native, "stack": native}


def selected_jobs(files):
    jobs = set()
    for path in files:
        if path in workflow:
            return set(paths)
        if path.endswith(".md"):
            continue
        for job, patterns in paths.items():
            if any(fnmatchcase(path, pattern) for pattern in patterns) and not any(
                fnmatchcase(path, pattern) for pattern in unused.get(job, ())
            ):
                jobs.add(job)
    return jobs


def main():
    before, after = sys.argv[1:]
    # A PR uses its merge base. A push compares the old and new tips of main.
    separator = "..." if os.environ["GITHUB_EVENT_NAME"] == "pull_request" else ".."
    diff = subprocess.run(
        ["git", "diff", "--name-only", "--no-renames", "-z", before + separator + after, "--"],
        stdout=subprocess.PIPE,
    )
    # A first push or a rewritten branch may not have a reachable previous tip.
    jobs = selected_jobs(map(os.fsdecode, diff.stdout.split(b"\0"))) if diff.returncode == 0 else set(paths)
    services = [service for service in ("sync", "timu") if service in jobs]
    with open(os.environ["GITHUB_OUTPUT"], "a") as output:
        print("rust=" + json.dumps(services), file=output)
        for job in ("client", "mobile", "desktop", "stack", "model"):
            print(f"{job}={str(job in jobs).lower()}", file=output)


if __name__ == "__main__":
    main()
