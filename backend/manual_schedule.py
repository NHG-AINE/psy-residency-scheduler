"""Manual placement review. The solver remains responsible for automatic schedules."""
from collections import Counter, defaultdict
from copy import deepcopy
from datetime import date
from itertools import groupby

if __package__:
    from .cluster_coverage import CLUSTERS, cluster_coverage
    from .request_preferences import (copy_duplicate_request_outcomes, grouped_request_outcomes, interrupted_request_months,
                                      record_request_outcome, reduced_request_credit_message,
                                      request_outcome_credit, request_placement_details, resolve_requests)
    from .requirement_ledger import _allocation, _summaries, source_key
    from .history_review import evaluate_review
    from .rules.r1_rules import inpatient_before_medicine, medicine_routes
    from .rules.r4_rules import completed_r1_inpatient_at_imh
    from .rules.r5_rules import COMBINED, R5_ELECTIVE, elective_durations, r5_runs, shared_credit_blocks
    from .scheduler import capacity_overflow_total
    from .scheduler_inputs import prepare_scheduler_inputs
    from .workbook_import import match_posting, month_number, normalized_posting_label
else:
    from cluster_coverage import CLUSTERS, cluster_coverage
    from request_preferences import (copy_duplicate_request_outcomes, grouped_request_outcomes, interrupted_request_months,
                                     record_request_outcome, reduced_request_credit_message,
                                     request_outcome_credit, request_placement_details, resolve_requests)
    from requirement_ledger import _allocation, _summaries, source_key
    from history_review import evaluate_review
    from rules.r1_rules import inpatient_before_medicine, medicine_routes
    from rules.r4_rules import completed_r1_inpatient_at_imh
    from rules.r5_rules import COMBINED, R5_ELECTIVE, elective_durations, r5_runs, shared_credit_blocks
    from scheduler import capacity_overflow_total
    from scheduler_inputs import prepare_scheduler_inputs
    from workbook_import import match_posting, month_number, normalized_posting_label


def _offering(source, options):
    if source:
        return options.get(source_key(source))


def _resident_key(source):
    return (source["kind"], source["slot_id"]) if source.get("kind") else source_key(source)


def _uploaded_months(resident, options, resolved=None):
    catalogue = list(options.values())
    months = []
    for posting in resident["postings"]:
        status = posting["status"]
        value = posting["value"]
        target = _offering(posting.get("manual_offering"), options)
        if status == "posting" and not target and not posting.get("manual_custom"):
            if resolved is not None:
                target = resolved.get((posting["month"], source_key(posting["source"])))
            else:
                match = match_posting(posting, resident.get("residency_year"), catalogue)
                target = _offering((match.get("selected_candidate") or {}).get("source"), options)
        months.append({"month": posting["month"], "status": status, "label": value, "target": target})
    return months


def _training_issues(person, before, after, selected, options, carryforward):
    def progress(months):
        evidence = list(person["months"])
        for month in months:
            target = _offering((month.get("target") or {}).get("source"), options)
            if month["status"] == "posting" and target and target["valid"]:
                evidence.append({**target, "month": month["month"], "status": "expected", "target": target,
                                 "requirement_year": target["residency_year"]})
            else:
                evidence.append({"month": month["month"], "status": month["status"]})
        date = month_number(months[-1]["month"]) + 1
        for block in carryforward:
            candidates = [option for option in options.values() if option["valid"] and
                          (option["requirement_id"], option["institution"]) == (block["requirement_id"], block["institution"])
                          and block.get("label", option["label"]) == option["label"]]
            for _ in range(block["months"]):
                if len(candidates) == 1:
                    target = candidates[0]
                    evidence.append({**target, "month": f"{date // 12:04d}-{date % 12 + 1:02d}", "status": "expected",
                                     "target": target, "requirement_year": target["residency_year"]})
                date += 1
        runs = r5_runs(evidence)
        requirements = {req["requirement_id"]: req for req in _summaries(evidence, runs)[0]}
        return requirements, cluster_coverage(evidence)["visited"], evidence, runs

    old, old_clusters, _, _ = progress(before)
    current, new_clusters, evidence, runs = progress(after)
    affected = [{"source": person["source"], "month": month} for month in selected]

    def warning(message):
        return {"severity": "soft", "code": "incomplete_training", "message": message, "affected": affected}

    def selected_requirement_ids(months):
        return {month["target"]["requirement_id"] for month in months
                if month["month"] in selected and month.get("target") and month["status"] == "posting"}

    touched = selected_requirement_ids(after)
    edited = selected_requirement_ids(before) | touched
    combined = [run for run in shared_credit_blocks(runs) if run["requirement_id"] == COMBINED["id"]] if COMBINED["id"] in edited else []
    combined_progress = None
    if not any(run["count"] >= COMBINED["months"] for run in combined):
        combined_progress = max(combined, key=lambda run: run["count"], default=None)
    # Explain the unfinished shared block in months of training. Component credit
    # still comes from the ledger only after the full block is complete.
    suppressed_component_ids = set(COMBINED["credits"]) - edited if combined_progress else set()
    issues = [warning(f"{req['requirement_year']} {req['posting']}: "
                      f"{req['remaining_months']} {'month' if req['remaining_months'] == 1 else 'months'} left.")
              for key, req in current.items() if key not in suppressed_component_ids and not req.get("alternative") and req["remaining_months"] and
              (req["remaining_months"] > old[key]["remaining_months"] or key in touched)]
    if combined_progress:
        remaining = COMBINED["months"] - combined_progress["count"]
        message = f"{combined_progress['target']['label']}: {remaining} {'month' if remaining == 1 else 'months'} left."
        if len({run["identity"][1] for run in combined}) > 1:
            message += " All 6 months must be at one institution."
        issues.append(warning(message))
    recognised = [m for m in evidence if m["status"] == "expected"]
    if any(key.startswith("r1.") for key in touched):
        if len(medicine_routes(recognised)) > 1:
            issues.append(warning("Keep R1 Medicine and Neurology together at TTSH/NNI, SGH or NUH."))
        if inpatient_before_medicine(after):
            issues.append(warning("Complete R1 Medicine and Neurology before Inpatient Psychiatry."))
    if "r4.inpatient_psychiatry" in touched and completed_r1_inpatient_at_imh(person) and any(
            m["month"] in selected and m["requirement_id"] == "r4.inpatient_psychiatry" and
            m["institution"] == "IMH" for m in recognised):
        issues.append(warning("R1 Inpatient Psychiatry was at IMH. Choose another institution for R4."))
    if R5_ELECTIVE in touched:
        for run in runs:
            if run["requirement_id"] != R5_ELECTIVE or run["end_month"] < after[0]["month"]:
                continue
            if run["count"] not in elective_durations(run["target"]):
                issues.append(warning(f"{run['target']['label']}: check the required elective block length."))
                break
    completed_r4 = all(not req["remaining_months"] for req in current.values() if req["requirement_year"] == "R4")
    for cluster in (CLUSTERS if selected and completed_r4 else old_clusters):
        if cluster not in new_clusters:
            issues.append(warning(f"{cluster} exposure is outstanding. All three clusters are required by the end of R4."))
    return issues + _placement_warnings(person, after, selected, options)


def _requests(person, months, carryforward, prepared, options):
    def placement(key, items):
        option = options[key[0]]
        indexes = [index for index, _ in items]
        remaining = sum(future["months"] for future in carryforward
                        if future.get("block_start") == key[1] and key[1] is not None)
        if not remaining and key[1] and not any(m["status"] == "posting" for m in months[indexes[-1] + 1:]):
            legacy = [future["months"] for future in carryforward if "block_start" not in future and
                      (future["requirement_id"], future["institution"]) == (option["requirement_id"], option["institution"])]
            if len(legacy) == 1:
                remaining = legacy[0]
        first = items[0][1]
        duration = (first.get("interrupted") or first["target"]).get("block_duration")
        return {"option": option, "months": indexes, "remaining": remaining,
                "block_duration": duration or len(indexes) + remaining, "inferred_duration": duration is None}

    def key(item):
        month = item[1]
        target = month.get("interrupted") or month.get("target")
        source = target and source_key(target["source"])
        return (source, month.get("block_start")) if source in options else None

    original = [placement(k, list(group)) for k, group in groupby(enumerate(months), key=key) if k]
    leave = {index for index, month in enumerate(months) if month["status"] == "loa"}
    chosen = [{**p, "months": [index for index in p["months"] if index not in leave]} for p in original]
    chosen = [p for p in chosen if p["months"]]
    rows = resolve_requests(person, prepared["requests"], list(options.values()), prepared["planning_months"])
    dates = [m["month"] for m in prepared["planning_months"]]
    for row in rows:
        if "duplicate_of" not in row and row["status"] in {"evaluable", "not_met"}:
            if row["status"] == "evaluable":
                record_request_outcome(row, chosen)
                if row["status"] == "not_met":
                    row["reason_code"] = "not_selected"
                    row["reason"] = "The edited schedule has no matching training months for this request."
            row.update(request_placement_details(row, chosen, dates))
            if row["status"] in {"not_met", "partially_met"}:
                interrupted = interrupted_request_months(row, original, leave)
                if interrupted:
                    row["replacement_months"] = sorted(set(row["replacement_months"]).union(dates[i] for i in interrupted))
                    row["reason_code"] = "manual_leave"
                    row["reason"] = "LOA interrupts the requested posting."
                elif row["status"] == "not_met" and row.get("exact_period") and not row["replacement_months"]:
                    row["replacement_months"] = [dates[i] for i in row["period_months"]]
    copy_duplicate_request_outcomes(rows)
    return rows


def _capacity_key(month):
    target = month.get("target")
    if month["status"] == "posting" and target:
        return (month["month"], target["requirement_id"], target["institution"], target["label"])


def _capacity_warnings(overflows, increases):
    runs = []
    scope = ("requirement_id", "institution", "label", "assigned", "max")
    for item in overflows:
        if increases[(item["month"], item["requirement_id"], item["institution"], item["label"])] <= 0:
            continue
        previous = runs[-1][-1] if runs else None
        if (previous and all(previous[field] == item[field] for field in scope)
                and month_number(item["month"]) == month_number(previous["month"]) + 1):
            runs[-1].append(item)
        else:
            runs.append([item])
    issues = []
    for items in runs:
        first, last = items[0], items[-1]
        start, end = (date.fromisoformat(item["month"] + "-01") for item in (first, last))
        period = end.strftime("%b %Y")
        if first is not last:
            period = f"{start.strftime('%b' if start.year == end.year else '%b %Y')}–{period}"
        issues.append({"code": "capacity_overflow", "severity": "soft",
                       "message": f"{first['label']}, {period}: {first['assigned']} residents (max {first['max']}).",
                       "affected": [{"source": r["source"], "month": item["month"]} for item in items for r in item["residents"]]})
    return issues


def _capacity_summary(result, workbook, options, person, row, prepared, before):
    fields = ("requirement_id", "institution", "label", "source", "residency_year", "category")
    groups = defaultdict(list)
    draft_rows = {_resident_key(r["source"]): r for r in result["residents"]}
    dates = [date["month"] for date in prepared["planning_months"]]
    latest_delta, manual_delta = Counter(), Counter()

    def key(month, original):
        if not month.get("manual") and month["status"] == "outside_draft_scope":
            month = original
        return _capacity_key(month)

    for resident in workbook["residents"]:
        identity = _resident_key(resident["source"])
        recorded = _uploaded_months(resident, options)
        changed = draft_rows.get(identity)
        planned = changed["months"] if changed else recorded
        for index, (month, original) in enumerate(zip(planned, recorded)):
            after = key(month, original)
            if after:
                groups[after].append({field: resident[field] for field in ("name", "mcr", "source")})
            if changed is row:
                latest_delta[after] += 1
                latest_delta[key(before[index], original)] -= 1
            if changed and changed.get("manual_baseline"):
                manual_delta[after] += 1
                manual_delta[key(changed["manual_baseline"][index], original)] -= 1

    def capacities(month, option):
        key = (month, option["requirement_id"], option["institution"], option["label"])
        residents = groups.get(key, [])
        return {"month": month, **{field: option[field] for field in fields}, "max": option["capacity"],
                "assigned": len(residents), "residents": residents}

    by_key = {(o["requirement_id"], o["institution"], o["label"]): o for o in options.values() if o["capacity"] is not None}
    result["capacity_overflows"] = [capacities(month, by_key[(requirement, institution, label)])
                                    for (month, requirement, institution, label), residents in sorted(groups.items(), key=lambda entry: (*entry[0][1:], entry[0][0]))
                                    if (requirement, institution, label) in by_key and
                                    len(residents) > by_key[(requirement, institution, label)]["capacity"]]
    overflow = capacity_overflow_total(result["capacity_overflows"])
    for key in ("preference_scores", "soft_results"):
        scores = result.get(key)
        if isinstance(scores, dict):
            scores["capacity_overflow"] = overflow

    def attach_capacity(outcome):
        if outcome.get("alternatives"):
            options = [attach_capacity(option) for option in outcome["alternatives"]]
            return grouped_request_outcomes(options)[0]
        if outcome["status"] == "not_met" and "duplicate_of" not in outcome:
            outcome["capacity"] = [capacities(dates[index], by_key[tuple(key)])
                                   for key in outcome.get("option_keys", []) if tuple(key) in by_key
                                   for index in outcome["period_months"]]
        return outcome

    row["requests"] = grouped_request_outcomes([attach_capacity(o) for o in _requests(person, row["months"], row["carryforward"], prepared, options)])
    for other in result["residents"]:
        if other is not row:
            other["requests"] = [attach_capacity(o) for o in other.get("requests", [])]
    return (_capacity_warnings(result["capacity_overflows"], latest_delta),
            _capacity_warnings(result["capacity_overflows"], manual_delta))



def _normalise_blocks(months):
    """Keep old boundaries, except where an edit split a block into two."""
    seen = set()
    for _, items in groupby(months, key=lambda m: (
            m.get("block_start"), (m.get("interrupted") or {}).get("label", m.get("label")))):
        block = list(items)
        if not block[0].get("block_start"):
            continue
        start = block[0]["block_start"]
        if start in seen or block[0]["month"] != start:
            for month in block:
                month["block_start"] = block[0]["month"]
        seen.add(start)


def _options(prepared):
    return {source_key(o["source"]): o for o in prepared["catalogue_options"]
            if o["posting"] and o["institution"] and o["requirement_id"]}


def _swap_uploaded(row, change, dates):
    first = (change["start"], change["through"])
    second = (change.get("other_start"), change.get("other_through"))
    if any(month not in dates for month in second) or second[0] > second[1]:
        raise ValueError("Choose a destination block in the same schedule.")
    move_first = first < second
    first, second = sorted((first, second))
    if first[1] >= second[0]:
        raise ValueError("Choose two blocks that do not overlap.")
    first_start, first_end, second_start, second_end = [dates.index(month) for month in (*first, *second)]
    months = row["months"]
    if any(month["status"] != "posting" for month in months[first_start:first_end + 1] + months[second_start:second_end + 1]):
        raise ValueError("Choose two posting blocks. Leave stays on its recorded dates.")
    active = [i for i in range(first_start, second_end + 1) if months[i]["status"] != "loa"]
    earlier = list(range(first_start, first_end + 1))
    later = list(range(second_start, second_end + 1))
    between = [i for i in active if first_end < i < second_start]
    side = change.get("side")
    if side is None:
        order = later + between + earlier
    elif move_first:
        order = between + (earlier + later if side == "before" else later + earlier)
    else:
        order = (later + earlier if side == "before" else earlier + later) + between
    positions = dates.copy()
    old = deepcopy(months)
    middle_starts = {}
    for _, group in groupby(range(first_end + 1, second_start), key=lambda i: (
            old[i]["status"], old[i]["label"], (old[i].get("target") or {}).get("requirement_id"), old[i].get("block_start"))):
        indices = list(group)
        for i in indices:
            middle_starts[i] = dates[indices[0]]
    starts = {}
    for new, prior in zip(active, order):
        positions[new] = dates[prior]
        month = {**old[prior], "month": dates[new], "manual": True}
        if month["status"] == "posting":
            start = first[0] if prior <= first_end else second[0] if prior >= second_start else middle_starts[prior]
            starts.setdefault(start, dates[new])
            month["block_start"] = starts[start]
            if month.get("target"):
                month["label"] = month["target"]["label"]
        months[new] = month
    return positions, [dates[i] for i in active if positions[i] != dates[i]]


def _correction(month):
    target = month.get("target")
    return {"value": month["label"], "offering": target["source"] if target else None,
            "custom": bool(month["status"] == "posting" and not target)}


def review_manual_change(workbook, draft, change):
    prepared = prepare_scheduler_inputs(workbook)
    options = _options(prepared)
    dates = [entry["month"] for entry in workbook["months"]]
    if change is None:
        people = {_resident_key(person["source"]): person for person in prepared["residents"]}
        rows = {_resident_key(row["source"]): row for row in (draft or {}).get("residents", []) if "manual_baseline" in row}
        issues = [issue for issue in (draft or {}).get("edit_warnings", []) if issue["code"] == "incomplete_training"
                  and not any(_resident_key(cell["source"]) in rows for cell in issue["affected"])]
        for key, row in rows.items():
            issues.extend(_saved_training_issues(people[key], row, options))
        return {"draft": None, "issues": issues, "options": list(options.values())}
    first, last = change["start"], change["through"]
    if first not in dates or last not in dates or first > last:
        raise ValueError("Choose consecutive months in this schedule.")
    selected = dates[dates.index(first):dates.index(last) + 1]
    clear_months = change.get("clear_months")
    if clear_months is not None:
        if change["action"] != "clear" or not clear_months or not set(clear_months).issubset(selected):
            raise ValueError("Choose months to clear within the selected range.")
        selected = [month for month in selected if month in clear_months]
    identity = _resident_key(change["resident"])
    pair = next(((raw, person) for raw, person in zip(workbook["residents"], prepared["residents"])
                 if _resident_key(raw["source"]) == identity), None)
    if not pair:
        raise ValueError("Choose a resident in this schedule.")
    raw, person = pair
    result = deepcopy(draft) if draft else {"cutoff": prepared["cutoff"], "residents": [], "blockers": [], "edit_options": list(options.values())}
    row = next((r for r in result["residents"] if _resident_key(r["source"]) == identity), None)
    if row is None:
        resolved = {}
        for entry in evaluate_review(workbook, scope="schedule")["entries"]:
            allocation = _allocation(entry, workbook)
            if allocation["status"] == "expected":
                target = _offering(allocation["target"]["source"], options)
                for month, source in zip(entry["months"], entry["sources"]):
                    resolved[(month["month"], source_key(source))] = target
        row = {"source": raw["source"], "name": raw["name"], "mcr": raw["mcr"], "recorded_year": raw.get("residency_year"),
               "months": _uploaded_months(raw, options, resolved), "carryforward": [], "manual_only": True}
        row["requests"] = grouped_request_outcomes(_requests(person, row["months"], [], prepared, options))
        result["residents"].append(row)
    before = deepcopy(row["months"])
    action = change["action"]
    if action == "swap":
        if draft and draft["cutoff"] != prepared["cutoff"]:
            raise ValueError("Use generated block moving to swap this draft.")
        positions, selected = _swap_uploaded(row, change, dates)
        issues = _refresh_review(result, workbook, person, row, before, selected, prepared, options)
        return {"draft": result, "issues": issues, "options": list(options.values()), "positions": positions,
                "changes": {m["month"]: _correction(m) for m in row["months"] if m["month"] in selected}}
    option = _offering(change.get("offering"), options)
    if action == "posting" and not option:
        raise ValueError("Choose a posting and institution from the workbook catalogue.")
    label = option["label"] if option else change.get("custom")
    if action == "custom":
        label = change.get("custom")
        if not isinstance(label, str) or not label.strip() or label.strip().lower() == "loa":
            raise ValueError("Enter a posting label or choose LOA.")
        label = label.strip()
        if any(normalized_posting_label(label) == normalized_posting_label(o["label"]) for o in options.values()):
            raise ValueError("This label is in the catalogue. Choose its posting and institution.")
    changes = {}
    for month in row["months"]:
        date = month["month"]
        if date not in selected:
            continue
        if action == "restore":
            interrupted = month.get("interrupted")
            if not interrupted:
                continue
            month.update(status="posting", label=interrupted["label"], target=interrupted, manual=True)
            month.pop("interrupted", None)
        else:
            interrupted = month.get("interrupted") or month.get("target")
            month.update(status="loa" if action == "loa" else "blank" if action == "clear" else "posting",
                         label="LOA" if action == "loa" else None if action == "clear" else label,
                         target=option if action == "posting" else None, manual=True)
            month.pop("interrupted", None)
            if action in {"posting", "custom"}:
                month["block_start"] = first
            elif action == "loa" and interrupted:
                month["interrupted"] = interrupted
            else:
                month.pop("block_start", None)
        changes[date] = _correction(month)
    _normalise_blocks(row["months"])
    for future in row["carryforward"]:
        start = future.get("block_start")
        if not start:
            continue
        old = next((month for month in reversed(before) if month.get("block_start") == start), None)
        if old is None:
            continue
        updated = next(month for month in row["months"] if month["month"] == old["month"])
        if updated.get("interrupted") and not updated.get("block_start"):
            updated["block_start"] = start
        future["block_start"] = updated.get("block_start") if updated.get("label") == old.get("label") or updated.get("interrupted") else None
        if not future["block_start"]:
            future["training_start"] = sum(m["status"] == "posting" for m in row["months"])
    issues = _refresh_review(result, workbook, person, row, before, selected, prepared, options)
    return {"draft": result, "issues": issues, "options": list(options.values()), "changes": changes}


def _placement_warnings(person, months, selected, options):
    def warning(message, month):
        return {"severity": "soft", "code": "incomplete_training", "message": message,
                "affected": [{"source": person["source"], "month": month}]}

    issues = []
    for month in months:
        if month["month"] not in selected or not month.get("manual") or month["status"] != "posting":
            continue
        target = _offering((month.get("target") or {}).get("source"), options)
        if not target or not target["valid"]:
            issues.append(warning(f"{month['label']} has no confirmed training credit.", month["month"]))
    unique = {issue["message"]: issue for issue in issues}
    return list(unique.values())


def _saved_training_issues(person, row, options):
    original = row["manual_baseline"]
    changed_dates = [m["month"] for m, old in zip(row["months"], original)
                     if (m["status"], m["label"], m.get("target")) != (old["status"], old["label"], old.get("target"))]
    return _training_issues(person, original, row["months"], changed_dates, options, row["carryforward"])


def _refresh_review(result, workbook, person, row, before, selected, prepared, options):
    identity = _resident_key(person["source"])
    row.setdefault("manual_baseline", before)
    issues = _training_issues(person, before, row["months"], selected, options, row["carryforward"])
    old_warnings = [issue for issue in result.get("edit_warnings", [])
                    if issue["code"] != "incomplete_training" or
                    not any(_resident_key(cell["source"]) == identity for cell in issue["affected"])]
    row_warnings = _saved_training_issues(person, row, options)
    result.update(status="edited", edit_warnings=[*old_warnings, *row_warnings], manual_edits=True)
    def request_key(outcome):
        return tuple((source_key(row["request"].get("source") or {}), row["request"]["posting_request"], row["request"].get("period"))
                     for row in outcome.get("alternatives", [outcome]))

    previous_requests = {request_key(r): request_outcome_credit(r) for r in row.get("requests", [])}
    capacity, saved_capacity = _capacity_summary(result, workbook, options, person, row, prepared, before)
    result["edit_warnings"] = [issue for issue in result["edit_warnings"] if issue["code"] != "capacity_overflow"] + saved_capacity
    issues.extend(capacity)
    for request in row["requests"]:
        if "duplicate_of" not in request and request_outcome_credit(request) < previous_requests.get(request_key(request), 0):
            issues.append({"code": "resident_requests", "severity": "soft",
                           "message": reduced_request_credit_message(request),
                           "affected": [{"source": person["source"], "month": month} for month in selected]})
    return issues


def review_manual_move(workbook, draft, original, moved, prepared):
    """Recheck a swap after a range edit using the existing block layout."""
    result = deepcopy(draft)
    identity = _resident_key(original["source"])
    person = next(p for p in prepared["residents"] if _resident_key(p["source"]) == identity)
    index = next(i for i, row in enumerate(result["residents"]) if _resident_key(row["source"]) == identity)
    result["residents"][index] = moved
    selected = []
    for month, prior in zip(moved["months"], original["months"]):
        if month != prior:
            month["manual"] = True
            selected.append(month["month"])
    issues = _refresh_review(result, workbook, person, moved, original["months"], selected, prepared, _options(prepared))
    return {"draft": result, "issues": issues}
