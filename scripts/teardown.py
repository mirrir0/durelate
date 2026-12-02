#!/usr/bin/env python3
"""Tear a durelate stack down one request at a time.

`alchemy destroy` issues its deletes as fast as the provider will take them,
which is exactly what a throttled account cannot survive: one 429 fails the
whole run and the resources behind the failed delete are skipped. This script
does the same work in the one shape the API tolerates — one request, then a
pause, then the next — with a backoff on 429 and a `404` treated as done.

It reads the resources from Alchemy's local state (`.alchemy/state/<Stack>/
<stage>/`), so run it against a stage that was deployed with `localState()`.
For a stage that lives in the Cloudflare state store, pass the names explicitly:

    scripts/teardown.py --worker NAME --bucket NAME --d1 UUID --apply

Credentials come from `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`, or from
the Alchemy profile (`~/.alchemy/profiles/<profile>/cloudflare.json`).

Dry run by default: it only *reads*, and prints what it would delete.
"""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import subprocess
import sys
import time

API = "https://api.cloudflare.com/client/v4"
PROFILE = pathlib.Path.home() / ".alchemy" / "profiles"


def credentials(profile: str) -> tuple[str, str]:
    token = os.environ.get("CLOUDFLARE_API_TOKEN")
    account = os.environ.get("CLOUDFLARE_ACCOUNT_ID")
    if token and account:
        return token, account
    path = PROFILE / profile / "cloudflare.json"
    if not path.exists():
        sys.exit(
            "no credentials: set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID, "
            f"or connect a Cloudflare account to the '{profile}' Alchemy profile"
        )
    values = json.loads(path.read_text())["values"]
    # A profile is either a stored API token (`apiToken`) or an OAuth login
    # (`access` + `refresh` + `expires`). The OAuth access token is short-lived;
    # `alchemy profile refresh` renews it from the stored refresh token.
    token = token or values.get("apiToken") or values.get("access")
    if not token:
        sys.exit(f"the '{profile}' profile holds no usable Cloudflare credential")
    expires = values.get("expires")
    if expires and expires < int(time.time() * 1000) and not os.environ.get("CLOUDFLARE_API_TOKEN"):
        sys.exit(
            "the stored OAuth access token has expired — run `alchemy profile refresh` "
            "(or export CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID) and try again"
        )
    return token, account or values["accountId"]


class Client:
    def __init__(self, token: str, account: str, gap: float, tries: int = 6):
        self.token = token
        self.account = account
        self.gap = gap
        self.tries = tries

    def call(self, method: str, path: str, body: dict | None = None) -> tuple[int, dict]:
        """One request, with a pause before it and a backoff on 429.

        `curl` rather than urllib: the system trust store is the one the rest of
        the toolchain uses, and a Python install without a CA bundle should not
        be able to make this script fail with a certificate error.
        """
        url = f"{API}/accounts/{self.account}{path}"
        for attempt in range(1, self.tries + 1):
            time.sleep(self.gap)
            command = [
                "curl", "-sS", "-X", method, url,
                "-H", f"authorization: Bearer {self.token}",
                "-H", "content-type: application/json",
                "-w", "\n%{http_code}",
            ]
            if body is not None:
                command += ["--data", json.dumps(body)]
            # Bytes, not text: a worker script's body is binary, and only the
            # trailing status line is text.
            result = subprocess.run(command, capture_output=True)
            payload, _, status = result.stdout.rpartition(b"\n")
            try:
                code = int(status.strip() or 0)
            except ValueError:
                code = 0
            try:
                parsed = json.loads(payload or b"{}")
            except (json.JSONDecodeError, UnicodeDecodeError):
                parsed = {"raw": payload[:200].decode("utf-8", errors="replace")}
            if code == 429:
                wait = self.gap * (2**attempt)
                print(f"    429 — waiting {wait:.0f}s (attempt {attempt}/{self.tries})", flush=True)
                time.sleep(wait)
                continue
            if code in (401, 403) or (parsed.get("errors") or [{}])[0].get("code") in (1000, 9109, 10000):
                raise SystemExit(
                    "the stored Cloudflare credential was rejected "
                    f"({code} {parsed.get('errors')}).\n"
                    "Re-authenticate with `alchemy profile edit` (browser flow), or export "
                    "CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID and run again."
                )
            return code, parsed
        return 429, {"errors": [{"message": "rate limited"}]}


def state_resources(stage: str) -> dict[str, str]:
    directory = pathlib.Path(".alchemy") / "state" / "Durelate" / stage
    found: dict[str, str] = {}
    for name, keys in {
        "Api": ("workerName",),
        "Bucket": ("bucketName",),
        "Registry": ("databaseId",),
    }.items():
        path = directory / f"{name}.json"
        if not path.exists():
            continue
        record = json.loads(path.read_text())
        attrs = record.get("attr") or {}
        for key in keys:
            if attrs.get(key):
                found[name.lower() if name != "Registry" else "d1"] = attrs[key]
    return found


def objects(client: Client, bucket: str) -> list[str]:
    keys: list[str] = []
    cursor = ""
    while True:
        suffix = f"?per_page=100&cursor={cursor}" if cursor else "?per_page=100"
        code, body = client.call("GET", f"/r2/buckets/{bucket}/objects{suffix}")
        if code != 200:
            return keys
        result = body.get("result") or []
        keys.extend(item.get("key", "") for item in result)
        cursor = body.get("result_info", {}).get("cursor") or ""
        if not result or not cursor:
            return keys


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--stage", default=f"live_{os.environ.get('USER', 'orchid')}")
    parser.add_argument("--worker")
    parser.add_argument("--bucket")
    parser.add_argument("--d1")
    parser.add_argument("--profile", default="default")
    parser.add_argument("--gap", type=float, default=8.0, help="seconds between requests (default 8)")
    parser.add_argument("--apply", action="store_true", help="actually delete (default: dry run)")
    args = parser.parse_args()

    token, account = credentials(args.profile)
    client = Client(token, account, args.gap)

    resources = state_resources(args.stage)
    worker = args.worker or resources.get("api")
    bucket = args.bucket or resources.get("bucket")
    database = args.d1 or resources.get("d1")
    if not any((worker, bucket, database)):
        sys.exit(f"nothing to tear down: no resources in .alchemy/state/Durelate/{args.stage}")

    print(f"stage {args.stage}  gap {args.gap:.0f}s  mode {'APPLY' if args.apply else 'dry run'}")
    failures = 0

    def step(label: str, method: str, path: str, body: dict | None = None) -> bool:
        nonlocal failures
        code, payload = client.call(method, path)
        ok = code < 300 or code == 404
        note = "already gone" if code == 404 else ("ok" if code < 300 else f"failed {code}: {payload.get('errors')}")
        print(f"  {label}: {note}", flush=True)
        if not ok:
            failures += 1
        return ok

    # 1. the Worker, which is what the provider's bulk delete tripped on
    if worker:
        print(f"\nworker {worker}")
        if args.apply:
            step("delete script", "DELETE", f"/workers/scripts/{worker}")
            code, body = client.call("GET", "/workers/durable_objects/namespaces")
            for namespace in (body.get("result") or []) if code == 200 else []:
                if namespace.get("script_name") == worker:
                    step(
                        f"delete DO namespace {namespace.get('id')} ({namespace.get('class')})",
                        "DELETE",
                        f"/workers/durable_objects/namespaces/{namespace.get('id')}",
                    )
        else:
            step("read script", "GET", f"/workers/scripts/{worker}")

    # 2. the bucket: objects first, one request each, then the bucket
    if bucket:
        print(f"\nbucket {bucket}")
        keys = objects(client, bucket) if args.apply else []
        if args.apply:
            print(f"  {len(keys)} object(s)")
            for key in keys:
                step(f"delete object {key}", "DELETE", f"/r2/buckets/{bucket}/objects/{key}")
            step("delete bucket", "DELETE", f"/r2/buckets/{bucket}")
        else:
            step("read bucket", "GET", f"/r2/buckets/{bucket}")
            print(f"  {len(objects(client, bucket))} object(s) would be deleted")

    # 3. the database
    if database:
        print(f"\ndatabase {database}")
        step("delete database" if args.apply else "read database", "DELETE" if args.apply else "GET", f"/d1/database/{database}")

    if failures:
        print(f"\n{failures} step(s) failed; re-run to resume — every step is idempotent")
        return 1
    print("\ndone" if args.apply else "\ndry run: nothing deleted (pass --apply)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
