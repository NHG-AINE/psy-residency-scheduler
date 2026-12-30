"""Validate whole-block changes against the same model used to generate drafts."""
from copy import deepcopy
from datetime import date
from collections import Counter
from itertools import groupby

if __package__:
    from .cluster_coverage import CLUSTERS
    from .manual_schedule import review_manual_move
    from .request_preferences import reduced_request_credit_message, request_outcome_credit
    from .rules import r1_rules, r4_rules, r5_rules
    from .rules.r5_rules import R5_CORES, R5_TRAINING_MONTHS, r5_credit_progress, r5_runs
    from .scheduler_inputs import prepare_scheduler_inputs
    from .scheduler import draft_schedule, draft_source_key
    from .workbook_import import recorded_years
else:
    from cluster_coverage import CLUSTERS
    from manual_schedule import review_manual_move
    from request_preferences import reduced_request_credit_message, request_outcome_credit
    from rules import r1_rules, r4_rules, r5_rules
    from rules.r5_rules import R5_CORES, R5_TRAINING_MONTHS, r5_credit_progress, r5_runs
    from scheduler_inputs import prepare_scheduler_inputs
    from scheduler import draft_schedule, draft_source_key
    from workbook_import import recorded_years


def _month(value):
    return date.fromisoformat(value + "-01").strftime("%B")


def _amount(n, noun):
    return f"{n} {noun}{'' if n == 1 else 's'}"


def _capacity_key(row):
    return row["month"], row["requirement_id"], row["institution"], row["label"]


def _periods(rows, identity):
    """Coalesce adjacent months only when the warning applies to the same people."""
    for _, group in groupby(sorted(rows, key=lambda r: (identity(r), r["month"])), identity):
        last = None
        run = []
        for row in group:
            year, month = map(int, row["month"].split("-"))
            index = year * 12 + month
            if run and index != last + 1:
                yield run
                run = []
            run.append(row)
            last = index
        if run:
            yield run


def _period(run):
    first = _month(run[0]["month"])
    return first if len(run) == 1 else f"{first} to {_month(run[-1]['month'])}"


def _month_targets(person):
    return [m["target"]["source"] if m.get("target") else None for m in person["months"]]


def _block_continuation(person, block):
    """Resolve an older draft only when a future row can be linked safely."""
    first = block[0]
    start, target = first["block_start"], first["target"]
    future = person["carryforward"]
    explicit = [row for row in future if row.get("block_start") == start]
    if explicit:
        return (explicit[0], False) if len(explicit) == 1 else (None, True)
    if any(month["status"] == "posting" and month["month"] > block[-1]["month"] for month in person["months"]):
        return None, False
    key, site = target["requirement_id"], target["institution"]
    matches = [row for row in future if "block_start" not in row and row["requirement_id"] == key
               and row["institution"] == site and row.get("label", first["label"]) == first["label"]]
    if not matches:
        return None, False
    if key == "r1.general_medicine":
        # The old R1 aggregate listed future runs in chronological order.
        seen_r1 = next((row for row in future if row["requirement_id"].startswith("r1.")), None)
        if matches[0] is not seen_r1:
            return None, False
        if len(block) == 1 and matches[0]["months"] > 1 and any(
                row["requirement_id"] == "r1.neurology" for row in future):
            return None, True
    if key.startswith("r5."):
        if key == r5_rules.COMBINED["id"] and len(matches) == 1 and len(block) + matches[0]["months"] <= 6:
            return matches[0], False
        partial = [row for row in matches if row["months"] not in {3, 6} and len(block) + row["months"] <= 6]
        if len(partial) == 1:
            return partial[0], False
        # Separate R5 blocks at the same offering can have identical labels.
        if not partial and all(len(block) + row["months"] > 6 for row in matches):
            return None, False
        return None, True
    return (matches[0], False) if len(matches) == 1 else (None, True)


class DraftWarningBaselineRequired(ValueError):
    pass


def _warning_diagnostics(draft):
    return {key: draft[key] for key in ("preference_scores", "capacity_overflows", "soft_results")}


def _has_warning_diagnostics(draft, scores, months):
    try:
        soft = draft["soft_results"]
        ratios = soft["monthly_ratios"]
        return (scores <= draft["preference_scores"].keys()
                and set(r1_rules.ROUTES) <= soft["route_counts"].keys()
                and {(row["month"], row["route"]) for row in ratios}
                == {(month, route) for month in months for route in r1_rules.PAIRED_ROUTES}
                and all("deviation" in row for row in ratios)
                and isinstance(soft["site_allocations"], list)
                and all({"requirement_id", "posting"} <= row.keys() and row["targets"].keys() <= row["counts"].keys()
                        for row in soft["site_allocations"])
                and isinstance(draft["capacity_overflows"], list)
                and all({"month", "requirement_id", "institution", "label", "assigned"} <= row.keys()
                        for row in draft["capacity_overflows"]))
    except (AttributeError, KeyError, TypeError):
        return False


def _recover_warning_diagnostics(workbook, prepared, residents, reason):
    try:
        fixed = {draft_source_key(person["source"]): person for person in residents}
        if len(fixed) != len(residents):
            raise ValueError(reason)
        recovered = draft_schedule(workbook, max_seconds=10, fixed=fixed, prepared=prepared)
    except (AttributeError, IndexError, KeyError, TypeError, ValueError) as exc:
        raise ValueError(reason) from exc
    if recovered["status"] != "feasible":
        raise ValueError(reason)
    return _warning_diagnostics(recovered)


def _matches_original_baseline(baseline, residents):
    try:
        return {draft_source_key(row["source"]): (row["route"], row["months"]) for row in baseline["residents"]} == {
            draft_source_key(row["source"]): (row["route"], _month_targets(row)) for row in residents
        }
    except (KeyError, TypeError):
        return False


def _check_warning_sources(prepared, residents, people):
    offerings = {draft_source_key(option["source"]) for option in prepared["catalogue_options"] if option["valid"]}
    for person in residents:
        for month in person["months"]:
            target = month.get("target") or {}
            source = target.get("source")
            if month["status"] == "posting" and (not isinstance(source, dict) or draft_source_key(source) not in offerings):
                name = people[draft_source_key(person["source"])].get("name") or "this resident"
                raise ValueError(f"Warnings could not be recovered for {name} in {_month(month['month'])}. "
                                 "The saved posting could not be matched to the workbook’s Postings tab.")


def _comparison(draft):
    # Only keep the information needed to clear resolved warnings after subsequent edits.
    return {**_warning_diagnostics(draft),
            "residents": [{
                "source": person["source"], "route": person["route"], "cluster_coverage": person["cluster_coverage"],
                "months": _month_targets(person),
                "requests": [{key: r[key] for key in ("status", "fulfilled_months", "fulfilment_duration") if key in r}
                             for r in person["requests"]]
            } for person in draft["residents"]]}


def _soft_issues(before, after):
    old_capacity = {_capacity_key(row): row["assigned"] for row in before.get("capacity_overflows", [])}
    issues = []
    def warn(code, affected, message):
        if affected:
            issues.append({"severity": "soft", "code": code, "affected": affected, "message": message})

    increased = [r for r in after["capacity_overflows"] if r["assigned"] > old_capacity.get(_capacity_key(r), r["max"])]
    def same_overflow(row):
        occupants = tuple(str(draft_source_key(p["source"])) for p in row["residents"])
        return _capacity_key(row)[1:], row["assigned"], row["max"], occupants

    for run in _periods(increased, same_overflow):
        row = run[0]
        institution = row["institution"]
        posting = row["label"].removeprefix(institution + " ")
        affected = [{"source": resident["source"], "month": part["month"]} for part in run for resident in part["residents"]]
        warn("capacity_overflow", affected, f"{_period(run)} at {institution} would have {_amount(row['assigned'], 'resident')} in {posting}. The max is {row['max']}.")
    def worsened(key):
        return after["preference_scores"].get(key, 0) > before["preference_scores"].get(key, 0)
    old_people = {draft_source_key(p["source"]): p for p in before["residents"]}
    changed = []
    for person in after["residents"]:
        old = old_people[draft_source_key(person["source"])]
        changes = [m for old_source, m in zip(old["months"], person["months"])
                   if m.get("target") and old_source != m["target"]["source"]]
        interrupted = [m for old_source, m in zip(old["months"], person["months"])
                       if old_source and m.get("interrupted")]
        anchors = [{"month": m["month"], "source": person["source"]} for m in changes + interrupted]
        changed.extend(anchors)
        if not anchors:
            continue
        for previous, request in zip(old["requests"], person["requests"]):
            if "duplicate_of" not in request and request_outcome_credit(request) < request_outcome_credit(previous):
                warn("resident_requests", anchors, reduced_request_credit_message(request))
        coverage = person["cluster_coverage"]["projected"]["visited"]
        for cluster in old["cluster_coverage"]["projected"]["visited"]:
            if cluster not in coverage:
                warn("missing_clusters", anchors, f"This would remove the resident’s planned {cluster} exposure. They still need all three clusters by the end of R4.")
        if worsened("inpatient_destination"):
            sites = r1_rules.PREFERRED_INPATIENT_CLUSTERS.get(person["route"], ())
            for m in changes:
                t = m["target"]
                if t["requirement_id"] == "r1.inpatient_psychiatry" and sites and not any(t["institution"] in CLUSTERS[s] for s in sites):
                    warn("inpatient_destination", anchors, f"After the {person['route']} route, {' or '.join(sites)} is preferred for inpatient training. This block is at {t['institution']}.")
                    break
        if worsened("posting_balance"):
            for m in changes:
                t = m["target"]
                if t["residency_year"] in {"R2", "R4", "R5"}:
                    count = sum(n["month"] == m["month"] and n["target"]["requirement_id"] == t["requirement_id"]
                                for p in after["residents"] for n in p["months"] if n.get("target"))
                    posting = t["label"].removeprefix(t["institution"] + " ")
                    requirement = "electives" if t["category"] == "elective" else posting
                    warn("posting_balance", anchors, f"The monthly spread would be less even. In {_month(m['month'])}, {_amount(count, 'resident')} would be assigned to {t['residency_year']} {requirement}.")
                    break
    if worsened("inpatient_allocation"):
        old_groups = {(group["requirement_id"], group["posting"]): group for group in before["soft_results"]["site_allocations"]}
        for group in after["soft_results"]["site_allocations"]:
            old = old_groups.get((group["requirement_id"], group["posting"]))
            if not old or old == group:
                continue
            counts, targets = group["counts"], group["targets"]
            for site, n in counts.items():
                if site in targets:
                    if abs(n - targets[site]) <= abs(old["counts"].get(site, 0) - old["targets"].get(site, 0)):
                        continue
                    message = f"{site} would have {_amount(n, 'resident')} in {group['posting']}. The target is {targets[site]}."
                else:
                    if max(counts.values()) - min(counts.values()) <= max(old["counts"].values()) - min(old["counts"].values()):
                        continue
                    high, low = max(counts, key=counts.get), min(counts, key=counts.get)
                    message = f"{group['posting']} would have {_amount(counts[high], 'resident')} at {high} and {counts[low]} at {low}. The programme aims for an even spread."
                warn("inpatient_allocation", changed, message)
                break
    for key in ("r3_missing_clusters", "missing_clusters"):
        if worsened(key) and not any(i["code"] == "missing_clusters" for i in issues):
            warn(key, changed, "The resident would have fewer opportunities to train in a new cluster during R3." if key.startswith("r3") else "The resident would have fewer opportunities to train in a new cluster during R1 and R2.")
    previous = before["soft_results"]
    current = after["soft_results"]
    for route, n in current["route_counts"].items():
        target = after["soft_targets"]["routes"][route]
        if abs(n - target) > abs(previous["route_counts"][route] - target):
            warn("incoming_route_distribution", changed, f"The {route} route would have {_amount(n, 'resident')}. The target for this intake is {target}.")
    previous_ratios = {(row["month"], row["route"]): row["deviation"] for row in previous["monthly_ratios"]}
    for row in current["monthly_ratios"]:
        if row["deviation"] > previous_ratios[(row["month"], row["route"])]:
            anchors = [a for a in changed if a["month"] == row["month"]]
            warn("monthly_medicine_neurology_ratio", anchors, f"In {_month(row['month'])}, the {row['route']} route would have {row['medicine']} in Medicine and {row['neurology']} in Neurology. The usual split is 2 to 1.")
    order = after["soft_priority"]
    issues.sort(key=lambda issue: order.index(issue["code"]) if issue["code"] in order else len(order))
    return issues


def _explain_conflict(prepared, person, original, moved):
    """Describe evidence for a rejected placement. Only the scheduler decides feasibility."""
    progress = next(p for p in prepared["residents"] if draft_source_key(p["source"]) == draft_source_key(person["source"]))
    options = {draft_source_key(o["source"]): o for o in prepared["catalogue_options"]}
    requirements = {r["requirement_id"]: r for r in progress["requirements"]}
    planned = [m["target"] for m in person["months"] if m["status"] == "posting"]
    history = [m for m in progress["months"] if m["status"] == "expected"]
    for block in moved:
        target = block[0]["target"]
        option = options[draft_source_key(target["source"])]
        key = option["requirement_id"]
        if key == "r4.inpatient_psychiatry" and option["institution"] == "IMH":
            imh = sum(t["requirement_id"] == "r1.inpatient_psychiatry" and t["institution"] == "IMH" for t in planned)
            if r4_rules.completed_r1_inpatient_at_imh(progress, imh):
                return "Choose another institution for R4 Inpatient Psychiatry. This resident already has six months of R1 Inpatient Psychiatry at IMH in their history or draft."
        req = requirements[key]
        past = [m for m in history if m.get("requirement_id") == key]
        if (option["residency_year"] in {"R2", "R3", "R4"} or key == "r1.inpatient_psychiatry") and (
                req["remaining_months"] and past and all(m["institution"] != option["institution"] for m in past)):
            return f"Continue {req['posting']} at {past[-1]['institution']}. This resident has completed {req['expected_months']} of {req['required_months']} months there."
        if option["residency_year"] == "R5" and option["category"] == "elective" and r5_rules.elective_durations(option) == (6,) and len(block) < 6 and block[-1]["month"] != person["months"][-1]["month"]:
            return f"{option['label']} needs six training months at the same institution. This block has {_amount(len(block), 'month')}."
    years = [target["residency_year"] for target in planned]
    if years != sorted(years):
        for i, year in enumerate(years):
            earlier = next((y for y in years[i + 1:] if y < year), None)
            if earlier:
                return f"Complete {earlier} before starting {year}. This change would leave {earlier} postings after the start of {year}."
    future = original["carryforward"]
    if any(t["requirement_id"].startswith("r1.") for t in (b[0]["target"] for b in moved)):
        evidence = [*history, *planned]
        gm = {t["institution"] for t in evidence if t.get("requirement_id") == "r1.general_medicine"}
        neuro = {t["institution"] for t in evidence if t.get("requirement_id") == "r1.neurology"}
        if ("TTSH" in gm and "SGH" in neuro) or ("SGH" in gm and "NNI" in neuro):
            return "Pair TTSH General Medicine with NNI Neurology, or keep both postings at SGH."
        return "The R1 plan needs Medicine and Neurology in the first six training months and Inpatient Psychiatry in the next six. Keep the paired institutions and permitted block lengths."
    for cluster in original["cluster_coverage"]["projected"]["visited"]:
        if cluster not in original["cluster_coverage"]["historical"]["visited"] and not any(t["institution"] in CLUSTERS[cluster] and t["residency_year"] != "R5" for t in planned):
            return f"This removes the resident’s only planned {cluster} posting. All three clusters are required by the end of R4."
    counts = Counter(t["requirement_id"] for t in planned)
    for block in moved:
        original_target = next(m["target"] for m in original["months"] if m["month"] == block[0]["month"])
        req = requirements[original_target["requirement_id"]]
        if req["requirement_year"] in {"R2", "R3", "R4"} and block[0]["target"]["requirement_id"] != req["requirement_id"] and counts[req["requirement_id"]] < req["remaining_months"]:
            missing = req["remaining_months"] - counts[req["requirement_id"]]
            return f"This would leave {_amount(missing, 'month')} of {req['requirement_year']} {req['posting']} unfinished."
    if "R5" in years:
        projected = []
        for month in person["months"]:
            option = options.get(draft_source_key(month["target"]["source"])) if month["status"] == "posting" else None
            projected.append({**option, "month": month["month"], "status": "expected", "target": option} if option else month)
        runs = r5_runs(progress["months"] + projected)
        if sum(run["count"] for run in runs) == R5_TRAINING_MONTHS:
            credits = r5_credit_progress(runs)
            missing = [f"{_amount(3 - credits[key], 'month')} of R5 {requirements[key]['posting']}"
                       for key in R5_CORES if credits[key] < 3]
            if missing:
                name = person["name"] or "This resident"
                return f"{name} would still need {' and '.join(missing)}."
    if future:
        return "This placement cannot fit with the other blocks and future assignments in place. Check the resident’s remaining requirements and postings planned beyond this year."
    if "R5" in years:
        return "These dates leave no valid R5 plan with the other blocks in place. Check the remaining Child, Geriatric and elective months, including any credit earned by a six-month block."
    return "This placement cannot fit the resident’s remaining training with the other blocks in place. Check their posting history, block length and training order."


def validate_draft_change(workbook, draft, change, baseline_residents=None):
    if draft.get("status") not in {"feasible", "optimal", "edited"} or draft["cutoff"] != f"{workbook['target_year']}-06":
        raise ValueError("Generate a draft for this planning year before editing postings.")
    if not draft.get("edit_options"):
        raise ValueError("Generate a new draft to edit its posting blocks.")
    fixed = {draft_source_key(person["source"]): person for person in deepcopy(draft["residents"])}
    if len(fixed) != len(draft["residents"]):
        raise ValueError("The draft contains duplicate resident rows. Generate a new draft.")
    source = draft_source_key(change["resident"])
    person = fixed.get(source)
    if person is None:
        raise ValueError("Choose a generated posting block in the draft.")
    original = next(p for p in draft["residents"] if draft_source_key(p["source"]) == source)
    start = change["start"]
    end = change.get("destination")

    def blocked(code, message):
        return {"draft": None, "issues": [{"severity": "hard", "code": code, "message": message,
                                          "affected": [{"source": person["source"], "month": month}
                                                       for month in (start, end) if month]}]}

    # Validate the complete underlying plan, including the original placements
    # interrupted by manual leave. Recorded workbook leave stays unavailable.
    # The fixed model validates every row together, so any manually edited
    # row can make that whole model infeasible even when another row is moved.
    manual_move = draft.get("manual_edits") and change["kind"] in {"swap", "insert"}
    if not manual_move:
        for row in fixed.values():
            for month in row["months"]:
                if month["status"] == "loa" and month.get("interrupted"):
                    month.update(status="posting", target=month["interrupted"], label=month["interrupted"]["label"])
    first = [m for m in person["months"] if m["status"] == "posting" and m.get("block_start") == start]
    if not first:
        return blocked("not_generated", "Only generated posting blocks can be changed.")
    kind = change["kind"]
    leave_change = kind in {"loa", "restore"}
    if leave_change:
        begin, finish = change["from_month"], change["through"]
        selected = [m for m in person["months"] if begin <= m["month"] <= finish]
        if (not selected or selected[0]["month"] != begin or selected[-1]["month"] != finish
                or any(m not in first or bool(m.get("interrupted")) != (kind == "restore") for m in selected)):
            return blocked("invalid_range", "Choose consecutive months within this block.")
        for month in selected:
            if kind == "restore":
                del month["interrupted"]
            else:
                month["interrupted"] = month["target"]
    span = first
    order = [] if leave_change else [(start, first)]
    if kind in {"swap", "insert"}:
        second = [m for m in person["months"] if m["status"] == "posting" and m.get("block_start") == end]
        if any(m["month"] == end and m["status"] == "loa" for m in person["months"]):
            return blocked("leave", f"{_month(end)} is recorded as leave. Choose a block outside the leave period.")
        if not second or end == start:
            return blocked("invalid_destination", "Choose another generated posting block in the same resident’s row.")
        low = min(start, end)
        high = max(first[-1]["month"], second[-1]["month"])
        span = [m for m in person["months"] if low <= m["month"] <= high]
        if any(m["status"] not in {"posting", "loa"} for m in span):
            return blocked("outside_draft", "Choose a destination within the same generated training period.")
        order = [(key, list(months)) for key, months in groupby(
            (m for m in span if m["status"] == "posting"), key=lambda m: m["block_start"])]
    blocks = []
    continuation = None
    if not leave_change and any(m.get("interrupted") for m in span):
        return blocked("leave", "This block includes an interrupted posting. Undo the leave edit before moving or changing the block.")
    for key, months in order:
        if not months[0].get("target"):
            return blocked("catalogue_offering", "Choose a catalogue posting block to move.")
        tail, ambiguous = _block_continuation(person, months)
        if ambiguous:
            return blocked("ambiguous_continuation", "This saved draft does not identify which future months continue the block. Generate a new draft to change this block.")
        if tail:
            continuation = tail
        blocks.append((key, months[0]["target"], len(months) + (tail["months"] if tail else 0)))
    if kind in {"swap", "insert"}:
        index = next(i for i, (key, _, _) in enumerate(blocks) if key == start)
        destination = next(i for i, (key, _, _) in enumerate(blocks) if key == end)
        if kind == "swap":
            a, b = blocks[index], blocks[destination]
            if a[2] != b[2]:
                return blocked("unequal_length", f"Only equal-length blocks can swap. These blocks span {a[2]} and {b[2]} training months.")
            if draft_source_key(a[1]["source"]) == draft_source_key(b[1]["source"]):
                return blocked("no_change", "Choose a different posting or institution.")
            blocks[index], blocks[destination] = b, a
        else:
            picked = blocks.pop(index)
            position = destination - (index < destination) + (change["side"] == "after")
            if position == index:
                return blocked("no_change", "Choose an insertion point that changes the block order.")
            blocks.insert(position, picked)
    prepared = prepare_scheduler_inputs(workbook)
    warning_scores = {"posting_balance", *r1_rules.SOFT_PRIORITIES, *draft.get("soft_priority", [])}
    warning_scores.discard("singleton_months")  # Older drafts include this retired priority.
    warning_months = [month["month"] for month in prepared["planning_months"]]
    baseline = draft.get("edit_baseline")
    recover_current = not manual_move and not _has_warning_diagnostics(draft, warning_scores, warning_months)
    recover_baseline = not manual_move and baseline is not None and not _has_warning_diagnostics(baseline, warning_scores, warning_months)
    if recover_baseline and baseline_residents is None:
        raise DraftWarningBaselineRequired("The original placements are needed to recover this draft’s warning data. Reopen it with its Undo history.")
    if recover_baseline and not _matches_original_baseline(baseline, baseline_residents):
        raise ValueError("The original placements do not match the saved draft’s warning baseline.")
    if recover_current:
        _check_warning_sources(prepared, draft["residents"], fixed)
    if recover_baseline:
        _check_warning_sources(prepared, baseline_residents, fixed)
    if kind == "edit":
        years = recorded_years(person["projected_year"]) | recorded_years(person["recorded_year"])
        options = [option for option in prepared["catalogue_options"] if option["valid"] and recorded_years(option["residency_year"]) & years
                   and option["posting"] == change["posting"] and option["institution"] == change["institution"]
                   and (not change.get("offering") or option["source"] == change["offering"])]
        if not options:
            return blocked("catalogue_offering", "Choose a posting and institution offered for this resident’s training years.")
        if len(options) > 1:
            return blocked("ambiguous_offering", "The workbook lists more than one matching offering for this posting and institution.")
        key, previous, length = blocks[0]
        option = options[0]
        if draft_source_key(previous["source"]) == draft_source_key(option["source"]):
            return blocked("no_change", "Choose a different posting or institution.")
        blocks[0] = key, option, length

    # Repack full blocks, including the virtual tail, while leaving LOA in place.
    training = [m for m in span if m["status"] == "posting"]
    moved, offset = [], 0
    if continuation:
        person["carryforward"].remove(continuation)
    for _, option, length in blocks:
        block = training[offset:offset + length]
        block_start = block[0]["month"] if block else None
        for month in block:
            month.update(label=option["label"], target=option, block_start=block_start)
        if block:
            moved.append(block)
        if length > len(block):
            row = {"requirement_id": option["requirement_id"], "institution": option["institution"],
                   "months": length - len(block), "block_start": block_start}
            if not row["requirement_id"].startswith("r1."):
                row["label"] = option["label"]
            if not block:
                row["training_start"] = sum(m["status"] == "posting" and m["month"] < span[0]["month"]
                                            for m in person["months"]) + offset
            person["carryforward"].append(row)
        offset += length

    if manual_move:
        if r1_rules.inpatient_before_medicine(person["months"]) and not r1_rules.inpatient_before_medicine(original["months"]):
            return blocked("hard_constraint", "Complete R1 Medicine and Neurology before Inpatient Psychiatry.")
        # A manual override on another row must not disable progression checks.
        if "route" in person:
            roster = [p for p in prepared["residents"] if draft_source_key(p["source"]) == source]

            def feasible(row):
                plan = deepcopy(row)
                for month in plan["months"]:
                    if month.get("interrupted"):
                        month.update(status="posting", target=month["interrupted"])
                    if month["status"] == "posting" and not month.get("target"):
                        return False
                check = draft_schedule(workbook, max_seconds=10, fixed={source: plan},
                                       prepared={**prepared, "residents": roster})
                if check["status"] not in {"feasible", "infeasible"}:
                    raise ValueError("The change could not be validated. Check the workbook and try again.")
                return check["status"] == "feasible"

            # Keep manually incomplete plans editable through the warning path.
            if not feasible(person) and feasible(original):
                return blocked("hard_constraint", _explain_conflict(prepared, person, original, moved))
        return review_manual_move(workbook, draft, original, person, prepared)
    result = draft_schedule(workbook, max_seconds=10, fixed=fixed, prepared=prepared)
    if result["status"] == "infeasible":
        return blocked("hard_constraint", _explain_conflict(prepared, person, original, moved))
    if result["status"] != "feasible":
        raise ValueError("The change could not be validated. Check the workbook and try again.")
    for updated in result["residents"]:
        prior = fixed[draft_source_key(updated["source"])]["carryforward"]
        if any("block_start" not in row for row in prior):
            updated["carryforward"] = prior
    if recover_current:
        reason = "Warnings could not be recovered from this draft’s saved placements. Generate a new draft to make changes."
        draft = {**draft, **_recover_warning_diagnostics(workbook, prepared, draft["residents"], reason)}
    if recover_baseline:
        reason = "Warnings could not be recovered from this draft’s original placements. Generate a new draft to make changes."
        baseline = {**baseline, **_recover_warning_diagnostics(workbook, prepared, baseline_residents, reason)}
    comparison = _comparison(draft)
    issues = _soft_issues(comparison, result)
    if baseline is None:
        baseline = comparison
    edit_warnings = issues if baseline is comparison else _soft_issues(baseline, result)
    for row in result["residents"]:
        interrupted = [m for m in row["months"] if m.get("interrupted")]
        for key, group in groupby(interrupted, key=lambda m: m["block_start"]):
            leave = list(group)
            label = leave[0]["interrupted"]["label"]
            planned = sum(item["months"] for item in row["carryforward"] if item.get("block_start") == key)
            message = f"{label} · {_amount(len(leave) + planned, 'month')} outstanding."
            if planned:
                message += f" This includes {_amount(planned, 'month')} already planned for next year."
            warning = {"severity": "soft", "code": "incomplete_training",
                       "message": message,
                       "affected": [{"source": row["source"], "month": m["month"]} for m in leave]}
            edit_warnings.append(warning)
            if issues is not edit_warnings and leave_change and row["source"] == person["source"] and key == start:
                issues.append(warning)
    # Restoring the generated placements can bring back preferences the original draft missed.
    if issues and not edit_warnings and [
        (p["source"], p["months"]) for p in baseline["residents"]
    ] == [(p["source"], _month_targets(p)) for p in result["residents"]]:
        issues = []
    result.update(status="edited", edit_baseline=baseline, edit_warnings=edit_warnings)
    result.pop("optimisation_stages", None)
    return {"draft": result, "issues": issues}
