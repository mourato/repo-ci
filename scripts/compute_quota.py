"""Estimate compute usage without exposing account data to workflow logs."""
import argparse
import datetime
import json
import os
import subprocess
import sys
import time
from decimal import Decimal
from pathlib import Path

# Standard runner SKUs in the billing report (display names or identifiers).
STANDARD = {"actions_linux", "actions_linux_arm", "actions_linux_slim",
            "actions_windows", "actions_windows_arm", "actions_macos"}


def api(endpoint, *flags):
    raw = subprocess.check_output(["gh", "api", endpoint, *flags], stderr=subprocess.DEVNULL)
    return json.loads(raw, parse_float=Decimal)


def amounts(report):
    rows = report["usageItems"]
    if not isinstance(rows, list) or not rows:
        raise ValueError("empty report")
    for row in rows:
        value = row["grossAmount"]
        if type(value) not in (Decimal, int) or value < 0:
            raise ValueError("invalid amount")
        yield row, Decimal(value)


def estimate(report, public, owner, summary=None):
    gross = exempt = Decimal(0)
    for row, amount in amounts(report):
        gross += amount
        repo = (row.get("repositoryName") or "").lower()
        if "/" not in repo:
            repo = owner + "/" + repo
        sku = (row.get("sku") or "").lower().replace(" ", "_")
        # A discount alone cannot distinguish included from separately free use.
        if ((row.get("product") or "").lower() == "actions"
                and (row.get("unitType") or "").lower() == "minutes"
                and sku in STANDARD and repo in public and repo.startswith(owner + "/")
                and row.get("netAmount") == 0 and row.get("discountAmount") == amount):
            exempt += amount
    if summary is not None:
        # Keep any spend not yet attributed in the detailed report.
        gross = max(gross, sum(value for _, value in amounts(summary)))
    return gross - exempt


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--fixture", type=Path)
    args = parser.parse_args()
    included = Decimal(os.environ["INCLUDED_QUOTA_USD"])
    if not included.is_finite() or included <= 0:
        raise ValueError("invalid quota")
    now = int(os.environ.get("NOW_EPOCH", time.time()))
    if args.fixture:
        report = json.loads(sys.stdin.read() if str(args.fixture) == "-" else args.fixture.read_text(), parse_float=Decimal)
        used = estimate(report, set(report.get("publicRepos", [])), "example", report.get("summary"))
    else:
        owner = os.environ["OWNER"].lower()
        month = datetime.datetime.fromtimestamp(now, datetime.timezone.utc)
        kind = "organizations" if os.getenv("BILLING_ACCOUNT_TYPE") == "org" else "users"
        base = f"{kind}/{owner}/settings/billing/usage"
        period = f"?year={month.year}&month={month.month}"
        report = api(base + period)
        summary = api(base + "/summary" + period)
        pages = api(f"users/{owner}/repos?type=owner&per_page=100", "--paginate", "--slurp")
        public = {r["full_name"].lower() for page in pages for r in page
                  if r.get("visibility") == "public" and r.get("private") is False}
        used = estimate(report, public, owner, summary)
    age = max(0, (now - int(report.get("fetched_at_epoch", now))) // 60)
    print(f"{used * 100 / included:.2f} {age}")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, TypeError, ArithmeticError, AttributeError,
            OSError, subprocess.CalledProcessError):
        sys.exit("read-quota: billing or repository data unavailable")
