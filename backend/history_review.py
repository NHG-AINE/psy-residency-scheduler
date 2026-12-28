"""Automatic matching of recorded workbook postings."""
from collections import defaultdict
from datetime import date
import json
from typing import Literal

if __package__:
    from .workbook_import import match_posting, normalized_label, normalized_posting_label, posting_catalogue
else:
    from workbook_import import match_posting, normalized_label, normalized_posting_label, posting_catalogue

def content_key(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def mcr_key(value):
    return " ".join((value or "").split()).upper()


def catalogue_entries(postings):
    catalogue = posting_catalogue(postings)
    rows = [r for r in postings.get("core", []) if r.get("posting")] + postings.get("electives", [])
    for candidate, row in zip(catalogue, rows):
        candidate["key"] = content_key([candidate["category"], normalized_label(candidate["residency_year"]),
                                        normalized_label(candidate["label"])])
        remarks = row.get("remarks")
        if isinstance(remarks, list):
            remarks = [r["text"] for r in remarks]
        signature = [candidate["key"], row.get("duration_months"), row.get("max"), remarks]
        if "allowed_block_lengths" in row:
            signature.extend([sorted(row["allowed_block_lengths"]),
                              sorted(normalized_posting_label(name) for name in row["fulfils_requirements"]),
                              normalized_posting_label(row["additional_requirement"]),
                              row["additional_credit_months"]])
        candidate["signature"] = content_key(signature)
    return catalogue


def consecutive(left, right):
    year, month = map(int, left.split("-"))
    return right == f"{year + month // 12:04d}-{month % 12 + 1:02d}"


def posting_entries(workbook, scope: Literal["history", "schedule"] = "history"):
    """Only safe identities may join across sheets; separated runs stay separate."""
    blocked = set()
    for issue in workbook.get("issues", []):
        if issue["code"] in {"missing_mcr", "missing_name", "duplicate_mcr", "conflicting_identity"}:
            blocked.update((r["source"]["sheet"], r["source"]["row"]) for r in issue.get("records", []))
    groups = defaultdict(list)
    annual = [{"residents": workbook["residents"]}] if scope == "schedule" else workbook.get("annual_sheets", workbook["histories"])
    for history in annual:
        for resident in history["residents"]:
            if resident["source"].get("kind") == "intake_placeholder":
                continue
            ref = resident["source"]
            safe = bool(mcr_key(resident.get("mcr")) and normalized_label(resident.get("name"))
                        and ("annual_sheets" in workbook or resident.get("match_status") != "ambiguous")
                        and (ref["sheet"], ref["row"]) not in blocked)
            identity = [mcr_key(resident.get("mcr")), normalized_label(resident.get("name")),
                        normalized_label(resident.get("residency_year"))]
            group = content_key(identity if safe else identity + [ref])
            for posting in resident["postings"]:
                # Validate dates at this API boundary before sorting/grouping them.
                date.fromisoformat(posting["month"] + "-01")
                groups[group].append((resident, posting, safe))
    entries = []
    for monthly in groups.values():
        previous = None
        for resident, posting, safe in sorted(monthly, key=lambda row: row[1]["month"]):
            if posting["status"] != "posting":
                previous = None
                continue
            if (previous and consecutive(previous["months"][-1]["month"], posting["month"])
                    and previous["months"][-1]["value"] == posting["value"]):
                previous["months"].append({"month": posting["month"], "value": posting["value"]})
                previous["sources"].append(posting["source"])
                continue
            previous = {"name": resident.get("name"), "mcr": resident.get("mcr"),
                        "recorded_year": resident.get("residency_year"), "identity_safe": safe,
                        "months": [{"month": posting["month"], "value": posting["value"]}],
                        "sources": [posting["source"]]}
            entries.append(previous)
    for index, entry in enumerate(entries):
        entry["id"] = content_key([entry["sources"], index])
    return entries


def evaluate_review(workbook, scope: Literal["history", "schedule"] = "history"):
    catalogue = catalogue_entries(workbook["postings"])
    entries = posting_entries(workbook, scope)
    for entry in entries:
        posting = {"value": entry["months"][0]["value"], "status": "posting"}
        match = match_posting(posting, entry["recorded_year"], catalogue)
        entry["match"] = match
        matched = match["status"] == "matched"
        remediation = "remediation_credit_review" in match["reasons"]
        status = ("credit_review_required" if remediation else "automatic_match") if matched else "unreviewed"
        entry["review"] = {"status": status, "target": match["selected_candidate"] if matched else None,
                           "requirement_year": None, "reasons": ["remediation_credit_review"] if remediation else []}
    return {"entries": entries, "catalogue": catalogue}
