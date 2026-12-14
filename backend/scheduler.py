"""Shared draft model and optimisation for R1-R5."""
from collections import Counter, defaultdict
from copy import deepcopy
from dataclasses import dataclass, field
from math import isfinite, gcd, floor
from time import perf_counter as monotonic
from threading import Event, Thread

from ortools.sat.python import cp_model

if __package__:
    from .request_preferences import resolve_requests, add_request_objective, unmet_request_reason, placement_fulfils_request, requests_need_r5_split, grouped_request_outcomes
    from .cluster_coverage import CLUSTERS, cluster_coverage
    from .rules import r1_rules, r2_rules, r3_rules, r4_rules, r5_rules
    from .history_review import evaluate_review
    from .programme_requirements import PROGRAMME_REQUIREMENTS
    from .requirement_ledger import programme_requirements_completed, source_key
    from .scheduler_inputs import prepare_scheduler_inputs
    from .workbook_import import normalized_label, recorded_years
else:
    from request_preferences import resolve_requests, add_request_objective, unmet_request_reason, placement_fulfils_request, requests_need_r5_split, grouped_request_outcomes
    from cluster_coverage import CLUSTERS, cluster_coverage
    from rules import r1_rules, r2_rules, r3_rules, r4_rules, r5_rules
    from history_review import evaluate_review
    from programme_requirements import PROGRAMME_REQUIREMENTS
    from requirement_ledger import programme_requirements_completed, source_key
    from scheduler_inputs import prepare_scheduler_inputs
    from workbook_import import normalized_label, recorded_years


IMH_ALLOCATION_SHARES = 2

DEFAULT_SOLVE_SECONDS = 120
R1_RATIO_BOUND_SECONDS = 10
POSTING_BALANCE_BOUND_SECONDS = 10
ROUTE_BALANCE_BOUND_SECONDS = 25
ALLOCATION_BOUND_SECONDS = 40
DESTINATION_BOUND_SECONDS = 3
DESTINATION_COUNT_SECONDS = 0.5
# Zero lets OR-Tools choose workers from the available CPUs.
SOLVER_WORKERS = 0
SOLVER_RANDOM_SEED = 0
CANCEL_POLL_SECONDS = 0.05


def _allocation_targets(size, sites):
    """IMH receives two shares and the rounding remainder; other sites one."""
    if "IMH" not in sites:
        return {}  # This preference only applies when IMH is eligible.
    baseline = size // (len(sites) - 1 + IMH_ALLOCATION_SHARES)
    return {site: size - (len(sites) - 1) * baseline if site == "IMH" else baseline
            for site in sites}


def _institution_balance(model, counts, maximum, name):
    """Prefer even site counts without choosing which site gets the remainder."""
    if model is None:
        return [abs(left - right) for i, left in enumerate(counts) for right in counts[i + 1:]]
    deviations = []
    for left in range(len(counts)):
        for right in range(left + 1, len(counts)):
            deviation = model.new_int_var(0, maximum, f"allocation_{name}_{left}_{right}")
            model.add_abs_equality(deviation, counts[left] - counts[right])
            deviations.append(deviation)
    return deviations


def _allocation_penalties(model, counts, total, maximum, name):
    if "IMH" not in counts:
        return _institution_balance(model, list(counts.values()), maximum, name)
    # R1 has a fixed cohort. Other cohorts can depend on the chosen blocks.
    if model is None or isinstance(total, int):
        targets = _allocation_targets(total, counts)
    else:
        baseline = model.new_int_var(0, maximum, f"baseline_{name}")
        model.add_division_equality(baseline, total, len(counts) - 1 + IMH_ALLOCATION_SHARES)
        targets = {site: total - (len(counts) - 1) * baseline if site == "IMH" else baseline for site in counts}
    if model is None:
        return [abs(counts[site] - target) for site, target in targets.items()]
    deviations = []
    for site, target in targets.items():
        deviation = model.new_int_var(0, maximum, f"allocation_{name}_{site}")
        model.add_abs_equality(deviation, counts[site] - target)
        deviations.append(deviation)
    return deviations


def _posting_count(model, expression, maximum, name):
    if model is None:
        return expression
    count = model.new_int_var(0, maximum, f"posting_count_{name}")
    model.add(count == expression)
    return count


def _inpatient_visits(candidates, variables):
    visits = defaultdict(list)
    for paths, choices in zip(candidates, variables):
        for choice, variable in zip(paths, choices):
            for site in r1_rules.inpatient_sites(choice):
                visits[site].append(variable)
    return visits


def _minimum_pairwise_difference(total, groups):
    # In an even split, only pairs with one larger and one smaller group differ.
    remainder = total % groups
    return remainder * (groups - remainder)


def _allocation_group(option):
    return option["requirement_id"], normalized_label(option["posting"])


def _site_allocation(model, placements, options, value, *, tighten=False):
    """Use the same groups, eligible sites and penalties for scoring and proof."""
    groups, sites, penalties = defaultdict(list), defaultdict(set), defaultdict(list)
    details = []
    for option in options:
        if option["residency_year"] in {"R2", "R3"}:
            sites[_allocation_group(option)].add(option["institution"])
    for i, ps in enumerate(placements):
        for placement in ps:
            if placement["months"]:
                option = placement["option"]
                group = _allocation_group(option)
                groups[group].append((i, placement))
                if option["residency_year"] in {"R4", "R5"}:
                    sites[group].add(option["institution"])
    for group, choices in groups.items():
        eligible = sorted(sites[group])
        if len(eligible) < 2:
            continue
        year = choices[0][1]["option"]["residency_year"]
        elective = group[0] == "r5.elective"
        by_site = defaultdict(list)
        if elective:
            visits = defaultdict(list)
            for i, p in choices:
                visits[p["option"]["institution"], i].append(value(p["variable"]))
            for (site, i), values in visits.items():
                if model is None:
                    visit = max(values)
                elif len(values) == 1:
                    visit = values[0]
                else:
                    visit = model.new_bool_var(f"elective_visit_{i}_{group}_{site}")
                    model.add_max_equality(visit, values)
                by_site[site].append(visit)
        else:
            for _, p in choices:
                by_site[p["option"]["institution"]].append(value(p["variable"]))
        counts = {site: sum(by_site[site]) for site in eligible}
        maximum = len(placements) * (2 if elective else 1)
        total = sum(counts.values())
        minimum = 0
        if tighten and year in {"R2", "R4"}:
            # These years choose one placement per requirement. Residents
            # may have other labels for that requirement or finish it later.
            possible = {i for i, _ in choices}
            required = sum(all(p["months"] and _allocation_group(p["option"]) == group
                               for p in placements[i] if p["option"]["requirement_id"] == group[0])
                           for i in possible)
            maximum = len(possible)
            counts = {site: _posting_count(model, count, maximum, f"allocation_{group}_{site}")
                      for site, count in counts.items()}
            cohort = model.new_int_var(required, maximum, f"allocation_{group}_cohort")
            model.add(cohort == total)
            model.add(sum(counts.values()) == cohort)
            total = cohort
            if "IMH" not in counts:
                k = len(counts)
                minimum = min(_minimum_pairwise_difference(n, k) for n in range(required, maximum + 1))
        terms = _allocation_penalties(model, counts, total, maximum, group)
        if minimum:
            model.add(sum(terms) >= minimum)
        elif tighten and year in {"R2", "R4"} and "IMH" in counts:
            # Targets and actual counts have the same sum, so deviations
            # above target equal deviations below target.
            excess = model.new_int_var(0, maximum, f"allocation_{group}_excess")
            model.add(sum(terms) == 2 * excess)
        penalties[year].extend(terms)
        if model is None:
            details.append({"requirement_id": group[0], "posting": choices[0][1]["option"]["posting"],
                            "counts": counts, "targets": _allocation_targets(total, eligible)})
    return penalties, details


def _posting_balance(model, counts, total, month):
    """Pairwise imbalance with a valid lower bound, not an equal-split quota."""
    if model is None:
        return [abs(left - right) for i, left in enumerate(counts) for right in counts[i + 1:]]
    model.add(sum(counts) == total)
    deviations = []
    for i, left in enumerate(counts):
        for right in counts[i + 1:]:
            deviation = model.new_int_var(0, total, f"balance_{month}_{len(deviations)}")
            model.add_abs_equality(deviation, left - right)
            deviations.append(deviation)
    if counts:
        model.add(sum(deviations) >= _minimum_pairwise_difference(total, len(counts)))
    return deviations


def _weighted_posting_balance(model, counts, weights, maximum, name):
    if model is None:
        return [abs(counts[a] * weights[b] - counts[b] * weights[a])
                for i, a in enumerate(weights) for b in list(weights)[i + 1:]]
    deviations = []
    for left, a in enumerate(weights):
        for b in list(weights)[left + 1:]:
            d = model.new_int_var(0, maximum * max(weights[a], weights[b]), f"{name}_{a}_{b}")
            model.add_abs_equality(d, counts[a] * weights[b] - counts[b] * weights[a])
            deviations.append(d)
    return deviations


def _posting_balance_relaxation(year_totals, r5_totals, weights):
    """Project full timetables to monthly counts, omitting all coupling rules.

    Each full timetable has these fixed active-month totals. Omitting block,
    request and institution rules can only lower its optimum. Repeated totals
    use the cheapest monthly distribution, which can only lower their sum.
    Only the certified objective bound is used; assignments are discarded.
    """
    model = cp_model.CpModel()
    objective = sum(_minimum_pairwise_difference(total, kinds)
                    for kinds, totals in year_totals if kinds for total in totals)
    variables = []
    for total, frequency in Counter(r5_totals).items():
        counts = {key: model.new_int_var(0, total, f"posting_count_{total}_{key}") for key in weights}
        variables.extend(counts.values())
        model.add(sum(counts.values()) == total)
        objective += frequency * sum(_weighted_posting_balance(model, counts, weights, total, f"posting_bound_{total}"))
    return model, objective, variables


def _posting_block_relaxation(block_data, year_totals, r5_bound, request_score):
    """Retain valid block starts/progression and requests, omit site coupling.

    Full schedules project to these choices. Institution variants are merged
    only when every request recognises them identically. R5's independent
    count bound replaces its weighted placement objective, avoiding that search.
    """
    people, candidates, block_years, outcomes = block_data
    model = cp_model.CpModel()
    placements = []
    for i, person in enumerate(people):
        start = next(iter({r1_rules.R1_REQUIRED_MONTHS - c["credited_r1_months"] for c in candidates[i]}), 0)
        rows = [row for row in outcomes[i] if row["status"] == "evaluable" and "duplicate_of" not in row]
        ps = []
        for year in block_years:
            reduced = []
            for requirement, options, partial in year[i]:
                unique = {}
                for option in options:
                    identity = (option["requirement_id"], option["institution"], option["label"])
                    signature = tuple(identity in row["option_keys"] for row in rows)
                    unique[signature] = option
                reduced.append((requirement, list(unique.values()), partial))
            ps.extend(r2_rules.add_blocks(model, person, reduced, start, i))
            start += sum(r["remaining_months"] for r, _, _ in reduced)
        placements.append(ps)
    if request_score is not None:
        model.add(add_request_objective(model, outcomes, placements) == request_score)
    objective = r5_bound
    for year, (_, totals) in zip((block_years[0], block_years[2]), year_totals):
        ids = sorted({r["requirement_id"] for blocks in year for r, _, _ in blocks})
        for month, total in enumerate(totals):
            counts = [sum(p["variable"] for ps in placements for p in ps
                          if month in p["months"] and p["option"]["requirement_id"] == key) for key in ids]
            objective += sum(_posting_balance(model, counts, total, f"block_bound_{ids}_{month}"))
    return model, objective, [p["variable"] for ps in placements for p in ps]


def _r5_route_balance(model, terms, totals, weights, scale, target=None):
    """Try a compact table near the monthly count minimum for three weights."""
    counts_by_month = [{key: _posting_count(model, sum(terms[month, key]), total * scale,
                                           f"route_balance_{month}_{key}") for key in weights}
                       for month, total in enumerate(totals)]
    def weighted_score():
        return sum(sum(_weighted_posting_balance(model, counts, weights, total * scale, f"route_balance_{month}"))
                   for month, (counts, total) in enumerate(zip(counts_by_month, totals)))

    if len(weights) != 3 or max(totals, default=0) * scale > 100 or any(key not in weights for _, key in terms):
        return weighted_score()

    tables = {}
    for total in set(totals):
        size = total * scale
        rows = []
        for a in range(size + 1):
            for b in range(size + 1 - a):
                values = (a, b, size - a - b)
                cost = sum(_weighted_posting_balance(None, dict(zip(weights, values)), weights, size, ""))
                rows.append((*values, cost))
        tables[total] = rows, min(row[-1] for row in rows)
    minimum = sum(tables[total][1] for total in totals)
    # Limit the trial to low-cost rows. Once a feasible score is inside the
    # cap, every better score is inside it too. Discard unsuccessful trials.
    cap = 3 * minimum if target is None else target
    if cap < minimum or (target is None and cap == 0):
        return weighted_score()
    costs = []
    for month, (counts, total) in enumerate(zip(counts_by_month, totals)):
        rows, low = tables[total]
        high = cap - minimum + low
        cost = model.new_int_var(low, high, f"route_balance_cost_{month}")
        model.add_allowed_assignments([*counts.values(), cost], [row for row in rows if row[-1] <= high])
        costs.append(cost)
    model.add(sum(costs) <= cap)
    return sum(costs)


def _requested_keys(outcomes):
    return {key for row in outcomes if row["status"] == "evaluable" for key in row["option_keys"]}


def _option_key(option):
    return option["requirement_id"], option["institution"], option["label"]


def _balance_routes(routes, outcomes):
    """Merge only unlimited, unrequested R5 options with identical credit."""
    requested = _requested_keys(outcomes)
    reduced = []
    for route in routes:
        blocks = []
        for requirement, options, partial in route:
            unique = {}
            for option in options:
                key = _option_key(option)
                if option["capacity"] is None and key not in requested:
                    key = r5_rules.balance_components(option)
                unique[key] = option
            blocks.append((requirement, list(unique.values()), partial))
        reduced.append(blocks)
    return reduced


def _allocation_routes(routes, outcomes, placements):
    """Drop only elective options with an allocation-neutral replacement."""
    sites = defaultdict(set)
    for ps in placements:
        for p in ps:
            if p["months"] and p["option"]["requirement_id"] == "r5.elective":
                sites[_allocation_group(p["option"])].add(p["option"]["institution"])
    requested = [_requested_keys(rows) for rows in outcomes]
    all_requested = set().union(*requested)
    blocks = [options for person_routes in routes for route in person_routes
              for r, options, _ in route if r["requirement_id"] == "r5.elective"]
    requested_groups = {_allocation_group(o) for options in blocks for o in options if _option_key(o) in all_requested}

    def neutral(o):
        return len(sites[_allocation_group(o)]) <= 1 and _option_key(o) not in all_requested

    # An unrequested multi-site group can disappear entirely: its previous
    # penalty was nonnegative. This is safe only when every block can use a
    # one-site option with the same credit and no capacity or request impact.
    if any(any(o["capacity"] is not None for o in options)
           or len({r5_rules.balance_components(o) for o in options}) != 1
           or not any(map(neutral, options)) for options in blocks):
        return routes
    reduced = []
    for person_routes, own in zip(routes, requested):
        result = []
        for route in person_routes:
            replacement = []
            for r, options, partial in route:
                if r["requirement_id"] == "r5.elective":
                    substitute = next(o for o in options if neutral(o))
                    options = [o for o in options if o is substitute or _option_key(o) in own
                               or (_allocation_group(o) in requested_groups and len(sites[_allocation_group(o)]) > 1)]
                replacement.append((r, options, partial))
            result.append(replacement)
        reduced.append(result)
    return reduced


@dataclass
class _YearProjection:
    model: cp_model.CpModel
    placements: list
    capacity: cp_model.LinearExpr | int
    requests: cp_model.LinearExpr | int


@dataclass
class _PostingProjections:
    years: dict
    posting_balance_minima: dict
    r1_choices: list
    rebuild_r5: object


def _route_balance_terms(placements, year, scale):
    terms = defaultdict(list)
    for ps in placements:
        for placement in ps:
            option = placement["option"]
            components = r5_rules.balance_components(option) if year == "r5" else (option["requirement_id"],)
            for key in components:
                for month in placement["months"]:
                    terms[month, key].append(placement["variable"] * (scale // len(components) if year == "r5" else 1))
    return terms


def _route_balance_relaxation(capacity_score, request_score, deadline, *, people, candidates, block_years,
                              routes, outcomes, placements, by_key, fixed_occupancy, totals, ids, weights,
                              scale, cancel, search):
    """Prove additive year bounds only when the earlier scores decompose exactly."""
    # Retained postings can have a capacity without a recognised requirement.
    # Only the full model can account for those without assigning them a year.
    training_years = ("r1", "r2", "r3", "r4", "r5")
    fixed_by_year = defaultdict(dict)
    for key, residents in fixed_occupancy.items():
        year = (key[1] or "").partition(".")[0]
        if year not in training_years:
            return None, [], None
        fixed_by_year[year][key] = residents

    def time_left(until=deadline):
        if cancel and cancel.is_set():
            raise DraftCancelled()
        return 0 if search and search.observe_finish() else max(0, until - monotonic())

    def solve(model, objective, limit):
        budget = min(time_left(), limit)
        if not budget:
            return None, cp_model.UNKNOWN
        model.minimize(objective)
        solver = _search_solver(budget)
        status = _solve_model(solver, model, None, cancel, search)
        return solver, status

    years, capacity_mins, request_mins = {}, {}, {}
    r1_choices = []
    starts = [next(iter({r1_rules.R1_REQUIRED_MONTHS - c["credited_r1_months"] for c in choices}), 0)
              for choices in candidates]

    def make_year(year, blocks=None, r5_routes=None, until=deadline):
        model = cp_model.CpModel()
        occupancy = defaultdict(list)
        local = [[] for _ in people]
        fixed = fixed_by_year[year]
        if year == "r1":
            for choices in candidates:
                variables = [model.new_bool_var("route_balance_r1") for _ in choices]
                r1_choices.append(variables)
                model.add_exactly_one(variables)
                for choice, variable in zip(choices, variables):
                    for month, option in enumerate(choice["schedule"]):
                        if option and option["capacity"] is not None:
                            occupancy[month, option["requirement_id"], option["institution"], option["label"]].append(variable)
        else:
            for i, person in enumerate(people):
                if not time_left(until):
                    return None
                if year == "r5":
                    local[i] = r5_rules.add_routes(model, person, r5_routes[i], starts[i], i)
                else:
                    local[i] = r2_rules.add_blocks(model, person, blocks[i], starts[i], i)
                    starts[i] += sum(requirement["remaining_months"] for requirement, _, _ in blocks[i])
                for placement in local[i]:
                    option = placement["option"]
                    if option["capacity"] is not None:
                        for month in placement["months"]:
                            occupancy[month, option["requirement_id"], option["institution"], option["label"]].append(placement["variable"])
        overflow = []
        for key in occupancy.keys() | fixed.keys():
            maximum = by_key[key[1:]]["capacity"]
            if maximum is None:
                continue
            values, occupied = occupancy.get(key, []), len(fixed.get(key, []))
            if len(values) + occupied <= maximum:
                continue
            excess = model.new_int_var(0, len(values) + occupied - maximum, "route_balance_overflow")
            model.add(excess >= sum(values) + occupied - maximum)
            overflow.append(excess)
        return _YearProjection(model, local, sum(overflow), add_request_objective(model, outcomes, local, year=year))

    def rebuild_r5(target, until):
        year = make_year("r5", r5_routes=_allocation_routes(routes, outcomes, placements), until=until)
        if year is None or not time_left(until):
            return None
        year.model.add(year.capacity == capacity_mins["r5"])
        year.model.add(year.requests == request_mins["r5"])
        score = _r5_route_balance(year.model, _route_balance_terms(year.placements, "r5", scale),
                                  totals["r5"], weights, scale, target)
        year.model.add(score == target)
        return year

    for year, blocks in zip(training_years, (None, *block_years, None)):
        if not time_left():
            return None, [], None
        reduced = [_balance_routes(person_routes, rows) for person_routes, rows in zip(routes, outcomes)] if year == "r5" else None
        years[year] = make_year(year, blocks, reduced)
        if years[year] is None:
            return None, [], None
        capacity_mins[year] = _capacity_overflow_lower_bound(
            candidates if year == "r1" else [], placements, blocks or [], by_key.values(),
            fixed_by_year[year], len(totals["r5"]))

    # Only absolute lower bounds whose sum reaches the full optimum can lock
    # individual years. The full model may need additional overflow otherwise.
    for year, projection in years.items():
        if sum(capacity_mins.values()) == capacity_score:
            break
        solver, status = solve(projection.model, projection.capacity, 5)
        if status != cp_model.OPTIMAL:
            return None, [], None
        capacity_mins[year] = solver.value(projection.capacity)
    if sum(capacity_mins.values()) != capacity_score:
        return None, [], None

    for year, projection in years.items():
        projection.model.add(projection.capacity == capacity_mins[year])
        if request_score == 0:
            request_mins[year] = 0
        else:
            solver, status = solve(projection.model, projection.requests, 5)
            if status != cp_model.OPTIMAL:
                return None, [], None
            request_mins[year] = solver.value(projection.requests)
        projection.model.add(projection.requests == request_mins[year])
    if sum(request_mins.values()) != request_score:
        return None, [], None

    minima = {}
    active_r5 = []
    all_optimal = True
    for year in ("r2", "r4", "r5"):
        projection = years[year]
        model = projection.model
        terms = _route_balance_terms(projection.placements, year, scale)
        if year == "r5":
            score = _r5_route_balance(model, terms, totals[year], weights, scale)
        else:
            score = scale * sum(sum(_posting_balance(model, [sum(terms[month, key]) for key in ids[year]], total,
                                                      f"route_balance_{year}_{month}"))
                                for month, total in enumerate(totals[year]))
        solver, status = solve(model, score, time_left())
        if status not in {cp_model.OPTIMAL, cp_model.FEASIBLE}:
            return None, [], None
        minima[year] = floor(solver.best_objective_bound)
        if status == cp_model.OPTIMAL:
            if year == "r5":
                active_r5 = [{_route_placement_key(p) for p in ps if solver.value(p["variable"])}
                             for ps in projection.placements]
            else:
                model.add(score == minima[year])
        else:
            # A certified lower bound can contribute to posting balance. Year
            # models can be reused only when each one attained its minimum.
            all_optimal = False

    excluded_r5 = [p["variable"] for ps, active in zip(placements, active_r5)
                   for p in ps if p["option"]["residency_year"] == "R5" and _route_placement_key(p) not in active]
    projections = _PostingProjections(years, minima, r1_choices, rebuild_r5) if all_optimal else None
    return sum(minima.values()), excluded_r5, projections


def _route_placement_key(placement):
    option = placement["option"]
    return (placement.get("block_id"), placement["start"], placement["block_duration"], tuple(placement["months"]),
            placement["remaining"], option["requirement_id"], option["institution"], option["label"])


def _allocation_relaxation(projections, scores, deadline, *, candidates, active_intake, planning_months,
                           placements, options, sites, inpatient_size, r2_ids, r2_totals, scale, cancel, search):
    """Bound allocation in each training year and propose choices for a full check."""
    if sum(projections.posting_balance_minima.values()) != scores["posting_balance"]:
        return None, []
    # Leave time to check the proposed choices on the full timetable.
    solve_until = deadline - 2
    bound, pins = 0, []
    for year, projection in projections.years.items():
        if cancel and cancel.is_set():
            raise DraftCancelled()
        if (search and search.observe_finish()) or monotonic() >= solve_until:
            return bound, []
        if year == "r5":
            projection = projections.rebuild_r5(projections.posting_balance_minima[year], solve_until)
            if projection is None or monotonic() >= solve_until:
                return bound, []
        model, local = projection.model, projection.placements
        if year == "r1":
            choices = projections.r1_choices
            for priority, score_key in (("incoming_route_distribution", "distribution"),
                                        ("monthly_medicine_neurology_ratio", "ratio")):
                prefs = r1_rules.add_preferences(model, candidates, choices, active_intake, planning_months,
                                                 priority=priority)
                model.add(prefs[score_key] == scores[priority])
            visits = _inpatient_visits(candidates, choices)
            counts = {site: sum(visits[site]) for site in sites}
            objective = sum(_allocation_penalties(model, counts, inpatient_size, len(candidates), "r1"))
        else:
            k = len(r2_ids)
            if year == "r2" and k and projections.posting_balance_minima[year] == scale * sum(
                    _minimum_pairwise_difference(total, k) for total in r2_totals):
                terms = _route_balance_terms(local, year, scale)
                for month, total in enumerate(r2_totals):
                    for key in r2_ids:
                        model.add_linear_constraint(sum(terms[month, key]), total // k, (total + k - 1) // k)
            penalties, _ = _site_allocation(model, local, options, lambda v: v, tighten=True)
            objective = sum(penalties[year.upper()])
        model.minimize(objective)
        budget = max(0, solve_until - monotonic())
        if not budget:
            return bound, []
        solver = _search_solver(budget if year == "r5" else min(6, budget))
        status = _solve_model(solver, model, None, cancel, search)
        if status not in {cp_model.FEASIBLE, cp_model.OPTIMAL}:
            return bound, []
        bound += max(0, floor(solver.best_objective_bound))
        if status != cp_model.OPTIMAL:
            return bound, []
        if year != "r1":
            for full, reduced in zip(placements, local):
                selected = {(p.get("route_index"), _route_placement_key(p)) for p in reduced if solver.value(p["variable"])}
                if not selected:
                    continue
                matches = [p["variable"] for p in full if p["option"]["residency_year"] == year.upper()
                           and (p.get("route_index"), _route_placement_key(p)) in selected]
                if len(matches) != len(selected):
                    return bound, []
                pins.extend(matches)
    return bound, pins


def _destination_relaxation(candidates, variables, active_intake, sites, inpatient_size, scores, allocation_cap,
                            cluster_visits, places, occupancy):
    """Group R1 routes and inpatient sites, optionally retaining R1-only exposure gains."""
    gains = Counter()
    gaps = 0
    if cluster_visits is not None:
        paths = {v.index for row in variables for v in row}
        for visits in cluster_visits:
            # Drop gaps R2 could fill. Empty terms remain unavoidable gaps.
            if all(v.index in paths for v in visits):
                gaps += 1
                gains.update(v.index for v in visits)

    limited = defaultdict(list)
    for key in places:
        for variable in occupancy.get(key, ()):
            limited[variable.index].append(key)

    groups = {}
    for choices, row, incoming in zip(candidates, variables, active_intake):
        projected = {}
        for choice, variable in zip(choices, row):
            destinations = frozenset(r1_rules.inpatient_sites(choice))
            gain = gains[variable.index]
            occupied = tuple(limited.get(variable.index, ()))
            signature = choice["route"], destinations, gain, occupied
            projected[signature] = dict(choice, gain=gain, occupied=occupied)
        if incoming or any(destinations or gain for _, destinations, gain, _ in projected):
            key = (incoming, frozenset(projected))
            if key not in groups:
                groups[key] = [list(projected.values()), 0]
            groups[key][1] += 1
    model = cp_model.CpModel()
    reduced, counts_by_group, preferences = r1_rules.grouped_preferences(model, groups, scores["incoming_route_distribution"])
    visits = _inpatient_visits(reduced, counts_by_group)
    counts = {site: sum(visits[site]) for site in sites}
    model.add(sum(_allocation_penalties(model, counts, inpatient_size, len(candidates), "r1")) <= allocation_cap)
    if cluster_visits is None:
        model.minimize(preferences["destination"])
    else:
        model.add(preferences["destination"] == scores["inpatient_destination"])
        assigned = defaultdict(list)
        # Each resident selects exactly one path, so its gain counts each gap once.
        for choices, row in zip(reduced, counts_by_group):
            for choice, count in zip(choices, row):
                gaps -= choice["gain"] * count
                for key in choice["occupied"]:
                    assigned[key].append(count)
        for key, values in assigned.items():
            model.add(sum(values) <= places[key])
        model.minimize(gaps)
    return model


def _r1_verification_pins(best, candidates, variables, placements, signature, allow_r2_sites=False):
    """Keep later placements and the specified part of each R1 choice on the verification copy."""
    pinned = []
    for person in placements:
        for p in person:
            if not best.value(p["variable"]):
                continue
            if allow_r2_sites and p["option"]["residency_year"] == "R2":
                pinned.extend(other["variable"].Not() for other in person
                              if other["option"]["requirement_id"] == p["option"]["requirement_id"]
                              and other["start"] != p["start"])
            else:
                pinned.append(p["variable"])
    for choices, path_variables in zip(candidates, variables):
        chosen = next(signature(choice) for choice, variable in zip(choices, path_variables) if best.value(variable))
        pinned.extend(variable.Not() for choice, variable in zip(choices, path_variables) if signature(choice) != chosen)
    return sum(pinned) == len(pinned)


def _destination_pins(best, candidates, variables, placements, allow_r2_sites=False):
    """Keep the R1 route and timing while allowing inpatient sites to change."""
    inpatient_id = r1_rules.R1["Inpatient Psychiatry"]["id"]

    def signature(choice):
        def posting(option):
            requirement = option["requirement_id"]
            return requirement, None if requirement == inpatient_id else option["institution"]

        return (choice["route"], tuple(posting(o) if o else None for o in choice["schedule"]),
                tuple((posting(o), o["months"], o["block_start"], o.get("training_start")) for o in choice["future"]))

    return _r1_verification_pins(best, candidates, variables, placements, signature, allow_r2_sites)


class _BestScoreTime(cp_model.CpSolverSolutionCallback):
    """Record the first observation of the best score, including presolve time."""
    def __init__(self):
        super().__init__()
        self.best_score = None
        self.best_time = None

    def on_solution_callback(self):
        score = self.objective_value
        if self.best_score is None or score < self.best_score:
            self.best_score = score
            self.best_time = self.wall_time


class DraftCancelled(Exception):
    pass


@dataclass
class DraftSearch:
    ready: Event = field(default_factory=Event)
    finish: Event = field(default_factory=Event)
    finished_early: bool = False
    priority: str | None = None
    has_requests: bool = False

    def observe_finish(self):
        if self.finish.is_set():
            self.finished_early = True
            return True
        return False


def _search_solver(seconds):
    solver = cp_model.CpSolver()
    solver.parameters.max_time_in_seconds = max(0, seconds)
    solver.parameters.num_search_workers = SOLVER_WORKERS
    solver.parameters.random_seed = SOLVER_RANDOM_SEED
    return solver


def _solve_model(solver, model, callback, cancel, search=None):
    """Stop the active solver while preserving any result on graceful finish."""
    if cancel and cancel.is_set():
        raise DraftCancelled()
    if search and search.observe_finish():
        return cp_model.UNKNOWN
    finished = Event()
    def watch_for_stop():
        while not finished.wait(CANCEL_POLL_SECONDS):
            if (cancel and cancel.is_set()) or (search and search.observe_finish()):
                solver.stop_search()
    monitor = Thread(target=watch_for_stop, daemon=True) if cancel or search else None
    if monitor:
        monitor.start()
    try:
        status = solver.solve(model, callback)
    finally:
        finished.set()
        if monitor:
            monitor.join()
    if cancel and cancel.is_set():
        raise DraftCancelled()
    return status


def _hint_solution(model, variables, solver):
    model.clear_hints()
    for variable in variables:
        model.add_hint(variable, solver.value(variable))


def _verify_bound(model, objective, bound, pinned, deadline, cancel, search):
    """Check a suggested timetable with all hard rules and earlier scores."""
    repair = model.clone()
    repair.clear_hints()
    repair.clear_objective()
    repair.add(objective == bound)
    repair.add(pinned)
    solver = _search_solver(deadline - monotonic())
    status = _solve_model(solver, repair, None, cancel, search)
    return solver if status in {cp_model.OPTIMAL, cp_model.FEASIBLE} else None


def _solve_priorities(model, objectives, variables, max_seconds, cancel=None, r1_ratio_data=None, posting_balance_data=None, posting_block_data=None, initial_feasibility=False, score_values=None, *, search=None, singleton_search=None, r1_ratio_capacity=None, r1_ratio_pins=None, posting_route_bound=None, allocation_bound=None, destination_bound=None):
    """Find a fallback, then lock only proven preference scores within one budget."""
    started = monotonic()
    deadline = started + max_seconds
    best, best_scores = None, None
    stages = []
    status = cp_model.UNKNOWN
    completed = 0
    posting_projections = None
    allocation_lower_bound = None
    variables = list({variable.index: variable for variable in variables}.values())

    def proven_scores():
        return {stage["priority"]: stage["score"] for stage in stages if stage["status"] == "optimal"}

    def stopping():
        if cancel and cancel.is_set():
            raise DraftCancelled()
        return search and search.observe_finish()

    if stopping():
        return None, "unknown", stages, monotonic() - started
    if initial_feasibility and deadline > monotonic():
        if search:
            search.priority = "initial_feasibility"
        stage_started = monotonic()
        model.clear_objective()
        solver = _search_solver(deadline - monotonic())
        solver.parameters.stop_after_first_solution = True
        callback = _BestScoreTime()
        feasibility_status = _solve_model(solver, model, callback, cancel, search)
        valid = feasibility_status in {cp_model.OPTIMAL, cp_model.FEASIBLE}
        stages.append({"priority": "initial_feasibility",
                       "status": "feasible" if valid else solver.status_name(feasibility_status).lower()})
        if valid:
            best = solver
            best_scores = score_values(solver) if score_values else tuple(solver.value(objective) for _, objective in objectives)
            if search:
                search.ready.set()
            _hint_solution(model, variables, solver)
            if callback.best_time is not None:
                stages[-1]["first_solution_time_seconds"] = callback.best_time
        stages[-1]["wall_time_seconds"] = monotonic() - stage_started
        if not valid:
            stopping()
            return None, solver.status_name(feasibility_status).lower(), stages, monotonic() - started
    pending_stage = None
    for objective_index, (name, objective) in enumerate(objectives):
        if stopping():
            break
        remaining = deadline - monotonic()
        if remaining <= 0:
            break
        if search and initial_feasibility:
            search.priority = name
        stage_started = monotonic()
        pending_stage = name
        if callable(objective):
            objective = objective()
            objectives[objective_index] = (name, objective)
            if stopping():
                break
            remaining = deadline - monotonic()
            if remaining <= 0:
                break
        if name == "singleton_months" and singleton_search and remaining >= 2:
            model.minimize(objective)
            best, status, stage = singleton_search(best, best_scores, variables, stage_started, deadline)
            stages.append(stage)
            pending_stage = None
            stopping()
            if status == cp_model.OPTIMAL:
                completed += 1
            break
        relaxation = None
        verified = None
        verified_score = None
        if name == "posting_balance" and posting_balance_data and remaining > POSTING_BALANCE_BOUND_SECONDS:
            bound_started = monotonic()
            small_model, small_objective, small_variables = _posting_balance_relaxation(*posting_balance_data)
            bound_budget = max(0, min(deadline, bound_started + POSTING_BALANCE_BOUND_SECONDS) - monotonic())
            bound_solver, bound_status, bound_stages, _ = _solve_priorities(
                small_model, [("posting_bound", small_objective)], small_variables, bound_budget, cancel, search=search)
            if stopping():
                break
            bound = floor(bound_stages[-1]["best_objective_bound"]) if bound_solver is not None else None
            count_bound = bound
            block_bound = None
            if (bound is not None and posting_block_data
                    and monotonic() < min(deadline, bound_started + POSTING_BALANCE_BOUND_SECONDS)):
                year_totals = posting_balance_data[0]
                remainder_bound = sum(_minimum_pairwise_difference(total, kinds)
                                      for kinds, totals in year_totals if kinds for total in totals)
                request_score = next((stage["score"] for stage in stages
                                      if stage["priority"] == "resident_requests" and stage["status"] == "optimal"), None)
                small_model, small_objective, small_variables = _posting_block_relaxation(
                    posting_block_data, year_totals, max(0, bound - remainder_bound), request_score)
                bound_budget = max(0, min(deadline, bound_started + POSTING_BALANCE_BOUND_SECONDS) - monotonic())
                bound_solver, bound_status, bound_stages, _ = _solve_priorities(
                    small_model, [("posting_block_bound", small_objective)], small_variables, bound_budget, cancel, search=search)
                if stopping():
                    break
                if bound_solver is not None:
                    block_bound = floor(bound_stages[-1]["best_objective_bound"])
                    bound = max(bound, block_bound)
            if posting_route_bound:
                scores = proven_scores()
                route_deadline = bound_started + min(remaining / 2, max(ROUTE_BALANCE_BOUND_SECONDS, remaining / 4))
                block_bound, excluded_r5, posting_projections = posting_route_bound(
                    scores["capacity_overflow"], scores.get("resident_requests", 0), route_deadline)
                if stopping():
                    break
                if block_bound is not None:
                    bound = max(bound or 0, block_bound)
                    if excluded_r5 and best_scores[objective_index] > bound and monotonic() < route_deadline:
                        verified = _verify_bound(model, objective, bound, sum(excluded_r5) == 0,
                                                 route_deadline, cancel, search)
                        verified_score = bound
                        if verified is None and stopping():
                            break
            if bound is not None:
                model.add(objective >= bound)
            relaxation = {"status": bound_status, "lower_bound": bound,
                          "count_lower_bound": count_bound, "block_lower_bound": block_bound,
                          "wall_time_seconds": monotonic() - bound_started}
            remaining = deadline - monotonic()
            if remaining <= 0 and verified is None:
                break
        use_ratio_bound = (name == "monthly_medicine_neurology_ratio" and r1_ratio_data
                           and stages and stages[-1]["priority"] == "incoming_route_distribution"
                           and stages[-1]["status"] == "optimal" and remaining > R1_RATIO_BOUND_SECONDS)
        use_allocation_bound = name == "inpatient_allocation" and allocation_bound and posting_projections and remaining > 5
        if use_ratio_bound or use_allocation_bound or (name in {"inpatient_destination", "missing_clusters"} and destination_bound):
            bound_started = monotonic()
            scores = proven_scores()
            incumbent_score = best_scores[objective_index]
            if use_ratio_bound:
                bound_deadline = min(deadline, bound_started + R1_RATIO_BOUND_SECONDS)
                capacity = (r1_ratio_capacity(scores["capacity_overflow"])
                            if r1_ratio_capacity and "capacity_overflow" in scores else None)
                small_model, small_objective, small_variables = r1_rules.ratio_relaxation(
                    *r1_ratio_data, scores["incoming_route_distribution"], capacity=capacity)
                bound_solver, bound_status, bound_stages, _ = _solve_priorities(
                    small_model, [("ratio_bound", small_objective)], small_variables,
                    max(0, bound_deadline - monotonic()), cancel, search=search)
                bound = floor(bound_stages[-1]["best_objective_bound"]) if bound_solver is not None else None
                pinned = (r1_ratio_pins(best) if r1_ratio_pins and bound is not None
                          and bound < incumbent_score and monotonic() < bound_deadline else None)
            elif use_allocation_bound:
                bound_deadline = bound_started + min(ALLOCATION_BOUND_SECONDS, 0.8 * remaining)
                bound, pins = allocation_bound(posting_projections, scores, bound_deadline)
                allocation_lower_bound = bound
                pinned = sum(pins) == len(pins) if pins else None
            else:
                bound_deadline = bound_started + min(DESTINATION_BOUND_SECONDS, remaining / 2)
                bound, pinned = (0, None) if incumbent_score == 0 else destination_bound(
                    name, scores, best, allocation_lower_bound, bound_deadline)
            if stopping():
                break
            if bound is not None:
                model.add(objective >= bound)
                if incumbent_score == bound:
                    verified, verified_score = best, bound
                elif pinned is not None and monotonic() < bound_deadline:
                    verified = _verify_bound(model, objective, bound, pinned, bound_deadline, cancel, search)
                    verified_score = bound
                    if verified is None and stopping():
                        break
            relaxation = {"lower_bound": bound, "verified": verified is not None,
                          "wall_time_seconds": monotonic() - bound_started}
            if use_ratio_bound:
                relaxation["status"] = bound_status
            remaining = deadline - monotonic()
            if remaining <= 0 and verified is None:
                break
        if verified is not None:
            solver, status = verified, cp_model.OPTIMAL
            best_time = relaxation["wall_time_seconds"]
        else:
            model.minimize(objective)
            solver = _search_solver(remaining)
            callback = _BestScoreTime()
            status = _solve_model(solver, model, callback, cancel, search)
            best_time = callback.best_time
            if best_time is not None and relaxation:
                best_time += relaxation["wall_time_seconds"]
        stages.append({"priority": name, "status": solver.status_name(status).lower(),
                       "wall_time_seconds": monotonic() - stage_started})
        pending_stage = None
        if relaxation is not None:
            metadata = {"posting_balance": "posting_relaxation", "inpatient_allocation": "allocation_relaxation",
                        "monthly_medicine_neurology_ratio": "ratio_relaxation",
                        "inpatient_destination": "destination_relaxation", "missing_clusters": "cluster_relaxation"}
            stages[-1][metadata[name]] = relaxation
        if status not in {cp_model.OPTIMAL, cp_model.FEASIBLE}:
            break
        candidate_scores = score_values(solver) if score_values else tuple(solver.value(item) for _, item in objectives)
        if best is None or candidate_scores <= best_scores:
            best, best_scores = solver, candidate_scores
        else:
            stages[-1]["retained_previous_solution"] = True
            stages[-1]["retained_score"] = best_scores[objective_index]
        score = verified_score if verified is not None else solver.value(objective)
        stages[-1]["score"] = score
        stages[-1]["best_objective_bound"] = score if verified is not None else solver.best_objective_bound
        if best_time is not None:
            stages[-1]["best_score_time_seconds"] = best_time
        if status != cp_model.OPTIMAL:
            break  # Never freeze an unproven score and optimise a lower priority.
        model.add(objective == score)
        _hint_solution(model, variables, best)
        completed += 1
    if pending_stage is not None:
        stages.append({"priority": pending_stage, "status": "unknown", "wall_time_seconds": monotonic() - stage_started})
    complete = completed == len(objectives) and status == cp_model.OPTIMAL
    if complete and initial_feasibility and search:
        search.finished_early = False
    final_status = "optimal" if complete else "feasible" if best is not None else cp_model.CpSolver().status_name(status).lower()
    return best, final_status, stages, monotonic() - started


def _capacity_overflow_lower_bound(candidates, placements, mandatory_blocks, options, fixed_occupancy, month_count):
    """Relaxation over one full-horizon window per disjoint requirement.

    Minima include future-only choices (zero months), LOA and partial blocks.
    All sites supply capacity even when not eligible for a particular resident.
    Unlimited sites and R5 alternative routes are deliberately omitted. No
    overlapping windows or optional choices are summed as mandatory demand.
    """
    demand = defaultdict(int)
    for choices in candidates:
        requirements = {o["requirement_id"] for c in choices for o in c["schedule"] if o}
        for requirement in requirements:
            demand[requirement] += min(sum(o is not None and o["requirement_id"] == requirement
                                           for o in c["schedule"]) for c in choices)
    for person_placements, blocks in zip(placements, mandatory_blocks):
        for requirement, _, _ in blocks:
            identity = requirement.get("block_id", requirement["requirement_id"])
            choices = [p for p in person_placements
                       if p.get("block_id", p["option"]["requirement_id"]) == identity]
            demand[requirement["requirement_id"]] += min((len(p["months"]) for p in choices), default=0)
    for (_, requirement, _, _), residents in fixed_occupancy.items():
        demand[requirement] += len(residents)
    bound = 0
    for requirement, months in demand.items():
        supply = [o["capacity"] for o in options if o["requirement_id"] == requirement]
        if supply and all(capacity is not None for capacity in supply):
            bound += max(0, months - month_count * sum(supply))
    return bound


def _add_catalogue_blockers(option, seen, blockers):
    key = (option["requirement_id"], option["institution"], normalized_label(option["label"]))
    if key in seen:
        year = option["residency_year"].lower()
        blockers.append({"code": f"duplicate_{year}_catalogue_option", "source": option["source"]})
    seen.add(key)
    blockers.extend({"code": code, "source": option["source"]} for code in option["reasons"])



def _schedule_through(person, r1_remaining):
    """Keep recorded obligations and include later blocks that can start in this draft."""
    through = max(int(year[1:]) for year in person["recorded_years"])
    if r1_remaining is None:
        return through  # An infeasible R1 path cannot unlock later years.
    available = sum(month["available"] for month in person["availability"])
    remaining = r1_remaining
    for year in range(2, 6):
        if remaining >= available:
            break
        through = max(through, year)
        remaining += sum(r["remaining_months"] for r in person["requirements"]
                         if r["requirement_year"] == f"R{year}" and not r.get("alternative"))
    return through


def _r1_blocks(schedule):
    blocks = []
    for month, option in enumerate(schedule):
        if option is None:
            continue  # LOA pauses a posting.
        key = source_key(option["source"])
        if blocks and blocks[-1][0] == key:
            blocks[-1][1].append(month)
        else:
            blocks.append((key, [month]))
    return blocks


def draft_source_key(source):
    return (source["kind"], source["slot_id"]) if source.get("kind") == "intake_placeholder" else source_key(source)


def _placement_future(placement, person):
    option = placement["option"]
    months = placement["months"]
    return {"requirement_id": option["requirement_id"], "institution": option["institution"],
            "label": option["label"], "months": placement["remaining"],
            "block_start": person["availability"][months[0]]["month"] if months else None,
            **({"training_start": placement["start"]} if not months else {})}


def _add_fixed_draft(model, selected, candidates, variables, placements, fixed):
    """Constrain all visible blocks, planned routes and carryforward blocks."""
    for i, person in enumerate(selected):
        key = draft_source_key(person["source"])
        planned = fixed.get(key)
        if planned is None or [m["month"] for m in planned["months"]] != [m["month"] for m in person["availability"]]:
            raise ValueError("The draft no longer matches the planning roster. Generate a new draft.")
        by_start = defaultdict(list)
        expected_r1 = {}
        for month, item in enumerate(planned["months"]):
            if item["status"] != "posting":
                continue
            target = item["target"]
            option_key = source_key(target["source"])
            if target["requirement_id"].startswith("r1."):
                expected_r1[month] = option_key
            else:
                by_start[item["block_start"]].append((option_key, month))
        expected = {(items[0][0], tuple(month for _, month in items)) for items in by_start.values()}
        if any(len({key for key, _ in items}) != 1 for items in by_start.values()):
            raise ValueError("A generated block must have the same posting and institution throughout.")
        available = defaultdict(list)
        future = []
        for choice, variable in zip(candidates[i], variables[i]):
            assigned_r1 = {month: source_key(option["source"]) for month, option in enumerate(choice["schedule"]) if option}
            if assigned_r1 != expected_r1 or choice["route"] != planned["route"]:
                model.add(variable == 0)
                continue
            future.extend((row, variable) for row in choice["future"])
        for placement in placements[i]:
            option = placement["option"]
            variable = placement["variable"]
            if placement["months"]:
                block = (source_key(option["source"]), tuple(placement["months"]))
                if block not in expected:
                    model.add(variable == 0)
                    continue
                available[block].append(variable)
            if placement["remaining"]:
                future.append((_placement_future(placement, person), variable))
        if expected - available.keys():
            return False
        for block in expected:
            model.add_exactly_one(available[block])
        _fix_carryforward(model, planned["carryforward"], future)
    return True


def _fix_carryforward(model, planned, future):
    def identity(row):
        return row["requirement_id"], row["institution"], row.get("label")

    def explicit_key(row):
        return *identity(row), row["months"], row["block_start"], row.get("training_start")

    def aggregate_key(row):
        # Older R1 drafts counted by requirement/site, even across split Medicine runs.
        return *identity(row), None if row["requirement_id"].startswith("r1.") else row["months"]

    def weight(row):
        return row["months"] if row["requirement_id"].startswith("r1.") else 1

    explicit = Counter(explicit_key(row) for row in planned if "block_start" in row)
    options = defaultdict(list)
    if len(planned) == sum(explicit.values()):
        for row, variable in future:
            options[explicit_key(row)].append(variable)
        for key in options.keys() | explicit.keys():
            model.add(sum(options[key]) == explicit[key])
        return

    totals = Counter()
    for row in planned:
        totals[aggregate_key(row)] += weight(row)
    linked = defaultdict(list)
    for row, variable in future:
        options[aggregate_key(row)].append(weight(row) * variable)
        linked[explicit_key(row)].append(variable)
    for key in options.keys() | totals.keys():
        model.add(sum(options[key]) == totals[key])
    for key, count in explicit.items():
        model.add(sum(linked[key]) == count)


def draft_schedule(workbook, reviewstore, max_seconds=DEFAULT_SOLVE_SECONDS, cancel=None, *, fixed=None, prepared=None, search=None):
    """Schedule remaining R1 through R5 work in progression order.

    All years share capacity,
    soft priorities and one solve budget. Historical credit is preserved, LOA
    pauses blocks, and unfinished requirements carry beyond the planning year.
    """
    if isinstance(max_seconds, bool) or not isinstance(max_seconds, (int, float)) or not isfinite(max_seconds) or max_seconds < 0:
        raise ValueError("max_seconds must be a finite nonnegative number")
    if cancel and cancel.is_set():
        raise DraftCancelled()
    if prepared is None:
        prepared = prepare_scheduler_inputs(workbook, reviewstore)
    if cancel and cancel.is_set():
        raise DraftCancelled()
    years = {"r1", "r2", "r3", "r4", "r5"}
    selected = [p for p in prepared["residents"] if years & set(p["recorded_years"])]
    skipped = [deepcopy({**{key: p[key] for key in ("name", "mcr", "source", "recorded_year")},
                         "reasons": p["blockers"]}) for p in selected if p["blockers"]]
    selected = [p for p in selected if not p["blockers"]]
    excluded = [deepcopy({key: p[key] for key in ("name", "mcr", "source", "recorded_year")})
                for p in prepared["residents"] if not years & set(p["recorded_years"])]
    result = {"scope": "r1_r2_r3_r4_r5", "status": "blocked", "residents": [], "excluded_residents": excluded, "skipped_residents": skipped,
              "selected_sources": [deepcopy(p["source"]) for p in selected], "blockers": [],
              "planning_months": deepcopy(prepared["planning_months"]), "cutoff": prepared["cutoff"], "basis": prepared["basis"],
              "limitations": ["R5 electives with unsupported remarks are excluded", "Future posting availability and capacity are unknown",
                              "Unresolved occupied postings are reported separately from known capacity counts"],
              "soft_priority": list(r1_rules.SOFT_PRIORITIES)}
    blockers = result["blockers"]
    if not selected:
        blockers.extend(reason for person in skipped for reason in person["reasons"])
        if not skipped:
            blockers.append({"code": "no_schedulable_residents"})
    options = [o for o in prepared["catalogue_options"] if "r1" in recorded_years(o["residency_year"])]
    by_key, candidates, active_intake = r1_rules.prepare_candidates(
        selected, options, prepared["planning_start"], blockers)
    r1_remaining = [next((r1_rules.R1_REQUIRED_MONTHS - c["credited_r1_months"] for c in choices), None)
                    for choices in candidates]
    for person, remaining in zip(selected, r1_remaining):
        person["schedule_through"] = _schedule_through(person, remaining)
    has_r2 = any(p["schedule_through"] >= 2 for p in selected)
    r2_options = [o for o in prepared["catalogue_options"] if o["residency_year"] == "R2"] if has_r2 else []
    local_blockers = [[] for _ in selected]
    blocks = [[] for _ in selected]
    if has_r2:
        seen_r2 = set()
        for o in r2_options:
            _add_catalogue_blockers(o, seen_r2, blockers)
            remarks = o["remarks"]
            if remarks and not (isinstance(remarks, list) and all(r["text"].strip().lower() == "(3 months duration)" for r in remarks)):
                blockers.append({"code": "unsupported_r2_remarks", "source": o["source"]})
        for summary in prepared["catalogue_summaries"]:
            if summary.get("residency_year") == "R2" and summary.get("remarks"):
                blockers.append({"code": "unsupported_r2_remarks", "source": summary["source"]})
        for i, person in enumerate(selected):
            if person["schedule_through"] >= 2:
                blocks[i] = r2_rules.prepare_blocks(person, r2_options, local_blockers[i])
        options += r2_options
    has_r3 = any(p["schedule_through"] >= 3 for p in selected)
    r3_options = [o for o in prepared["catalogue_options"] if o["residency_year"] == "R3"] if has_r3 else []
    r3_blocks = [[] for _ in selected]
    seen_r3 = set()
    for o in r3_options:
        _add_catalogue_blockers(o, seen_r3, blockers)
        if o["remarks"]:
            blockers.append({"code": "unsupported_r3_remarks", "source": o["source"]})
    for i, person in enumerate(selected):
        if person["schedule_through"] >= 3:
            r3_blocks[i] = r3_rules.prepare_block(person, r3_options, local_blockers[i])
    options += r3_options
    r4_options = [o for o in prepared["catalogue_options"] if o["residency_year"] == "R4"] if any(p["schedule_through"] >= 4 for p in selected) else []
    seen_r4 = set()
    for o in r4_options:
        _add_catalogue_blockers(o, seen_r4, blockers)
        if o["remarks"]:
            blockers.append({"code": "unsupported_r4_remarks", "source": o["source"]})
    r4_blocks = [r4_rules.prepare_blocks(person, r4_options, local_blockers[i])
                 if person["schedule_through"] >= 4 else [] for i, person in enumerate(selected)]
    options += r4_options
    r5_options = [o for o in prepared["catalogue_options"] if o["residency_year"] == "R5"] if any(p["schedule_through"] >= 5 for p in selected) else []
    r5_options = [o for o in r5_options if r5_rules.supported_option(o)]
    seen_r5 = set()
    for o in r5_options:
        _add_catalogue_blockers(o, seen_r5, blockers)
    options += r5_options
    request_outcomes = [resolve_requests(person, prepared["requests"], options, prepared["planning_months"])
                        for person in selected]
    r5_routes = [r5_rules.prepare_routes(person, r5_options, local_blockers[i],
                     requests_need_r5_split(request_outcomes[i]), request_outcomes[i],
                     fixed=fixed.get(draft_source_key(person["source"])) if fixed is not None else None)
                 if person["schedule_through"] >= 5 else [[]] for i, person in enumerate(selected)]
    keep = [i for i, reasons in enumerate(local_blockers) if not reasons]
    for i, reasons in enumerate(local_blockers):
        if reasons:
            skipped.append({**{key: deepcopy(selected[i][key]) for key in ("name", "mcr", "source", "recorded_year")}, "reasons": reasons})
    if not keep and selected:
        blockers.extend(reason for reasons in local_blockers for reason in reasons)
    selected = [selected[i] for i in keep]
    candidates = [candidates[i] for i in keep]
    active_intake = [active_intake[i] for i in keep]
    blocks = [blocks[i] for i in keep]
    r3_blocks = [r3_blocks[i] for i in keep]
    r4_blocks = [r4_blocks[i] for i in keep]
    r5_routes = [r5_routes[i] for i in keep]
    request_outcomes = [request_outcomes[i] for i in keep]
    r5_blocks = [routes[0] for routes in r5_routes]
    shared_r5 = any(len(r5_rules.balance_components(eligible[0])) > 1
                    for routes in r5_routes for route in routes for _, eligible, _ in route)
    # Longer and overlap routes can occupy a different number of months.
    variable_r5_totals = any(len({sum(r["remaining_months"] for r, _, _ in route) for route in routes}) > 1
                             for routes in r5_routes)
    flexible_r5_blocks = any(len(routes) > 1 or any(
        sum(r["requirement_id"] == "r5.elective" for r, _, _ in route) > 1 for route in routes)
        for routes in r5_routes)
    result["selected_sources"] = [deepcopy(p["source"]) for p in selected]
    by_key = {(o["requirement_id"], o["institution"], o["label"]): o for o in options}
    # Known occupied places outside the solved cohort remain part of Max review.
    fixed_occupancy = defaultdict(list)
    result["capacity_coverage_notes"] = []
    retained_entries = []
    retained_potential = {}
    for entry in evaluate_review(workbook, reviewstore, scope="timetable")["entries"]:
        source = entry["sources"][0]
        person = next((p for p in workbook["residents"] if all(p["source"].get(k) == source.get(k) for k in ("sheet", "row"))), None)
        if person is None:
            continue
        selected_index = next((i for i, p in enumerate(selected) if person["source"] == p["source"]), None)
        if selected_index is not None:
            retained_entries.append((selected_index, person, entry))
            continue
        target = entry["review"].get("target") if entry["review"]["status"] in {"automatic_match", "reviewed", "label_confirmed", "credit_review_required"} else None
        option = next((o for o in prepared["catalogue_options"] if target and o["source"] == target["source"]), None)
        if option is None or len({(src.get("sheet"), src.get("row")) for src in entry["sources"]}) != 1:
            result["capacity_coverage_notes"].append({"code": "unresolved_occupied_posting", "source": source})
            continue
        for posting in entry["months"]:
            if sum(p["month"] == posting["month"] for p in person["postings"]) != 1:
                result["capacity_coverage_notes"].append({"code": "conflicting_occupied_posting", "source": source})
                continue
            month = next((i for i, m in enumerate(prepared["planning_months"]) if m["month"] == posting["month"]), None)
            if month is not None:
                key = (month, option["requirement_id"], option["institution"], option["label"])
                fixed_occupancy[key].append({key: deepcopy(person.get(key)) for key in ("name", "mcr", "source")})
                by_key[key[1:]] = option
    if blockers:
        return result

    model = cp_model.CpModel()
    variables = [[model.new_bool_var(f"resident_{i}_path_{j}") for j in range(len(choices))]
                 for i, choices in enumerate(candidates)]
    for choices in variables:
        model.add_exactly_one(choices)  # Empty candidates correctly produce INFEASIBLE.
    occupancy = defaultdict(list)
    inpatient_counts = _inpatient_visits(candidates, variables)
    inpatient_id = r1_rules.R1["Inpatient Psychiatry"]["id"]
    for i, choices in enumerate(candidates):
        for j, choice in enumerate(choices):
            variable = variables[i][j]
            for month, option in enumerate(choice["schedule"]):
                if option is None:
                    continue
                occupancy[(month, option["requirement_id"], option["institution"], option["label"])].append(variable)
    placements = []
    r2_monthly_totals = [0] * len(prepared["planning_months"])
    r4_monthly_totals = [0] * len(prepared["planning_months"])
    r5_demand = defaultdict(int)
    r5_monthly_totals = [0] * len(prepared["planning_months"])
    for i, person in enumerate(selected):
        if cancel and cancel.is_set():
            raise DraftCancelled()
        remaining = {r1_rules.R1_REQUIRED_MONTHS - c["credited_r1_months"] for c in candidates[i]}
        assert len(remaining) <= 1, "R1 candidates must have equal remaining duration"
        r1_months = next(iter(remaining), 0)
        placements.append(r2_rules.add_blocks(model, person, blocks[i], r1_months, i))
        # Every available training month is filled until remaining work ends.
        # Thus R2 occupancy is fixed even though block order/site are choices.
        active = [month for month, availability in enumerate(person["availability"]) if availability["available"]]
        r2_months = sum(r["remaining_months"] for r, _, _ in blocks[i])
        placements[-1] += r2_rules.add_blocks(model, person, r3_blocks[i], r1_months + r2_months, i)
        r3_months = sum(r["remaining_months"] for r, _, _ in r3_blocks[i])
        r4_placements = r2_rules.add_blocks(model, person, r4_blocks[i], r1_months + r2_months + r3_months, i)
        placements[-1] += r4_placements
        imh_inpatient = [p for p in r4_placements if p["option"]["requirement_id"] == "r4.inpatient_psychiatry"
                         and p["option"]["institution"] == "IMH"]
        if imh_inpatient and r1_months:
            imh_choices = [variable for choice, variable in zip(candidates[i], variables[i])
                           if r4_rules.completed_r1_inpatient_at_imh(person,
                               sum(o is not None and o["requirement_id"] == inpatient_id and o["institution"] == "IMH"
                                   for o in choice["schedule"]) + choice["carryforward"][(inpatient_id, "IMH")])]
            if imh_choices:
                for placement in imh_inpatient:
                    model.add(placement["variable"] + sum(imh_choices) <= 1)
        for month in active[r1_months:r1_months + r2_months]:
            r2_monthly_totals[month] += 1
        r4_months = sum(r["remaining_months"] for r, _, _ in r4_blocks[i])
        for month in active[r1_months + r2_months + r3_months:r1_months + r2_months + r3_months + r4_months]:
            r4_monthly_totals[month] += 1
        r5_start = r1_months + r2_months + r3_months + r4_months
        placements[-1] += r5_rules.add_routes(model, person, r5_routes[i], r5_start, i)
        for month in active[r5_start:r5_start + sum(r["remaining_months"] for r, _, _ in r5_blocks[i])]:
            r5_monthly_totals[month] += 1
        if len(active) > r5_start:
            # The first feasible route keeps the default component mix where
            # available. Only request scoring decides whether to vary it.
            for block, eligible, _ in r5_blocks[i]:
                components = r5_rules.balance_components(eligible[0])
                for key in components:
                    r5_demand[key] += (2 // len(components)) * block["remaining_months"]
        for placement in placements[-1]:
            o = placement["option"]
            for month in placement["months"]:
                occupancy[(month, o["requirement_id"], o["institution"], o["label"])].append(placement["variable"])
    # The display retains original cells where no generated block can place work.
    # Reserve only these certain occupied places; do not infer training credit.
    for i, person, entry in retained_entries:
        potential = {month for choice in candidates[i] for month, option in enumerate(choice["schedule"]) if option}
        potential.update(month for placement in placements[i] for month in placement["months"])
        retained_potential[i] = potential
        target = entry["review"].get("target") if entry["review"]["status"] in {"automatic_match", "reviewed", "label_confirmed", "credit_review_required"} else None
        option = next((o for o in prepared["catalogue_options"] if target and o["source"] == target["source"]), None)
        for posting in entry["months"]:
            month = next((m for m, value in enumerate(prepared["planning_months"]) if value["month"] == posting["month"]), None)
            if month is None or month in potential:
                continue
            if option is None or len({(src.get("sheet"), src.get("row")) for src in entry["sources"]}) != 1 or sum(p["month"] == posting["month"] for p in person["postings"]) != 1:
                result["capacity_coverage_notes"].append({"code": "unresolved_retained_posting", "source": entry["sources"][0]})
                continue
            key = (month, option["requirement_id"], option["institution"], option["label"])
            fixed_occupancy[key].append({field: deepcopy(person.get(field)) for field in ("name", "mcr", "source")})
            by_key[key[1:]] = option
    cluster_visits, r3_cluster_visits = [], []
    historical_cluster_warnings, cluster_review = [], []
    for i, person in enumerate(selected):
        missing = person["cluster_coverage"]["missing"]
        if not missing:
            continue
        if (any(route["evidence_status"] == "supported" for route in person["r1_routes"])
                and all(not r["remaining_months"] for r in person["requirements"]
                        if r["requirement_year"] in {"R2", "R3", "R4"})):
            historical_cluster_warnings.append({
                **deepcopy({field: person[field] for field in ("name", "mcr", "source")}),
                "reasons": [{"code": "historical_cluster_gap", "source": deepcopy(person["source"]),
                             "clusters": list(missing)}],
            })
            continue
        enforce_deadline = person["schedule_through"] >= 4
        if enforce_deadline:
            cluster_review.append({"code": "r4_cluster_review", "source": person["source"], "clusters": missing})
        reaches_r3 = any(p["months"] and p["option"]["residency_year"] == "R3" for p in placements[i])
        for cluster in missing:
            sites = CLUSTERS[cluster]
            visits = [variables[i][j] for j, c in enumerate(candidates[i]) if any(o and o["institution"] in sites for o in c["schedule"])]
            visits += [p["variable"] for p in placements[i] if p["months"] and p["option"]["residency_year"] != "R5" and p["option"]["institution"] in sites]
            if enforce_deadline:
                # Future R1-R4 choices witness feasibility only; they do
                # not contribute projected credit or reserve future capacity.
                future = [variables[i][j] for j, choice in enumerate(candidates[i])
                          if any(institution in sites for (_, institution) in choice["carryforward"])]
                future += [p["variable"] for p in placements[i]
                           if not p["months"] and p["option"]["residency_year"] != "R5" and p["option"]["institution"] in sites]
                model.add(sum(visits + future) >= 1)
            if reaches_r3:
                r3_cluster_visits.append(visits)
            elif not enforce_deadline:
                cluster_visits.append(visits)
    inpatient_size = sum(any(any(o and o["requirement_id"] == inpatient_id for o in c["schedule"])
                             for c in choices) for choices in candidates)
    eligible_sites = sorted({o["institution"] for o in options if o["requirement_id"] == inpatient_id})
    inpatient_targets = _allocation_targets(inpatient_size, eligible_sites)
    r2_ids = sorted({r["requirement_id"] for bs in blocks for r, _, _ in bs})
    r4_ids = sorted({r["requirement_id"] for bs in r4_blocks for r, _, _ in bs})
    divisor = 0
    for demand in r5_demand.values():
        divisor = gcd(divisor, demand)
    weights = {key: demand // divisor for key, demand in r5_demand.items()} if divisor else {}
    balance_scale = 2 if shared_r5 else 1
    r5_components = {key: r5_rules.balance_components(option) for key, option in by_key.items()
                     if option["residency_year"] == "R5"}

    def posting_route_bound(capacity_score, request_score, deadline):
        return _route_balance_relaxation(
            capacity_score, request_score, deadline, people=selected, candidates=candidates,
            block_years=(blocks, r3_blocks, r4_blocks), routes=r5_routes, outcomes=request_outcomes,
            placements=placements, by_key=by_key, fixed_occupancy=fixed_occupancy,
            totals={"r2": r2_monthly_totals, "r4": r4_monthly_totals, "r5": r5_monthly_totals},
            ids={"r2": r2_ids, "r4": r4_ids}, weights=weights, scale=balance_scale, cancel=cancel, search=search)

    def allocation_bound(projections, scores, deadline):
        return _allocation_relaxation(
            projections, scores, deadline, candidates=candidates, active_intake=active_intake,
            planning_months=prepared["planning_months"], placements=placements, options=options,
            sites=eligible_sites, inpatient_size=inpatient_size, r2_ids=r2_ids, r2_totals=r2_monthly_totals,
            scale=balance_scale, cancel=cancel, search=search)

    capacity_bound = None
    mandatory_blocks = None
    available_places = {}

    def build_preferences(model, value, priority=None):
        nonlocal capacity_bound, mandatory_blocks
        # Numeric mode uses only original choices, so an early fallback never
        # reads auxiliary variables introduced by a later preference stage.
        objectives, preferences, singletons = {}, {}, {}
        site_allocations = []
        overflows, balance = [], []
        allocation, r3_allocation, r4_allocation, r5_allocation = [], [], [], []
        inpatient_deviations, cluster_penalties, r3_cluster_penalties = [], [], []
        if priority in (None, "capacity_overflow"):
            if capacity_bound is None:
                mandatory_blocks = [a + b + c for a, b, c in zip(blocks, r3_blocks, r4_blocks)]
                for key in sorted(occupancy.keys() | fixed_occupancy.keys()):
                    capacity = by_key[key[1:]]["capacity"]
                    if capacity is not None:
                        available_places[key] = capacity - len(fixed_occupancy.get(key, []))
                capacity_bound = _capacity_overflow_lower_bound(
                    candidates, placements, mandatory_blocks,
                    prepared["catalogue_options"], fixed_occupancy, len(prepared["planning_months"]))
            for key, places in available_places.items():
                values = occupancy.get(key, [])
                difference = sum(value(v) for v in values) - places
                if model is None:
                    overflow = max(0, difference)
                else:
                    overflow = model.new_int_var(0, len(values) + max(0, -places), f"overflow_{key}")
                    model.add_max_equality(overflow, [0, difference])
                overflows.append(overflow)
            if model is not None:
                model.add(sum(overflows) >= capacity_bound)
            objectives["capacity_overflow"] = sum(overflows)
        if priority in (None, "incoming_route_distribution", "monthly_medicine_neurology_ratio", "inpatient_destination"):
            preferences = r1_rules.add_preferences(model, candidates,
                [[value(v) for v in choices] for choices in variables], active_intake, prepared["planning_months"], priority=priority)
            objectives.update(incoming_route_distribution=preferences["distribution"],
                              monthly_medicine_neurology_ratio=preferences["ratio"], inpatient_destination=preferences["destination"])
        if priority in (None, "resident_requests"):
            objectives["resident_requests"] = add_request_objective(model, request_outcomes, placements, value)
        if priority in (None, "posting_balance"):
            for month in range(len(prepared["planning_months"])):
                for year, ids, totals in (("r2", r2_ids, r2_monthly_totals), ("r4", r4_ids, r4_monthly_totals)):
                    counts = [_posting_count(model, sum(value(v) for (m, r, site, label), values in occupancy.items()
                                                        if m == month and r == key for v in values),
                                             totals[month], f"{year}_{month}_{key}") for key in ids]
                    balance.extend(_posting_balance(model, counts, totals[month], f"{year}_{month}"))
            balance = [term * balance_scale for term in balance]
            for month in range(len(prepared["planning_months"])):
                counts = {key: _posting_count(model, sum(
                              value(v) * (balance_scale // len(r5_components[(r, site, label)]))
                              for (m, r, site, label), values in occupancy.items()
                              if m == month and key in r5_components.get((r, site, label), ())
                              for v in values),
                                             len(selected) * balance_scale, f"r5_{month}_{key}") for key in weights}
                balance.extend(_weighted_posting_balance(model, counts, weights, len(selected) * balance_scale, f"r5_balance_{month}"))
            objectives["posting_balance"] = sum(balance)
        if priority in (None, "inpatient_allocation"):
            counts = {site: sum(value(v) for v in inpatient_counts[site]) for site in eligible_sites}
            inpatient_deviations = _allocation_penalties(model, counts, inpatient_size, len(selected), "r1")
            if model is None and eligible_sites:
                site_allocations.append({"requirement_id": "r1.inpatient_psychiatry", "posting": "Inpatient Psychiatry",
                                         "counts": counts, "targets": inpatient_targets})
            penalties, details = _site_allocation(model, placements, options, value)
            site_allocations.extend(details)
            allocation, r3_allocation, r4_allocation, r5_allocation = (penalties[year] for year in ("R2", "R3", "R4", "R5"))
            objectives["inpatient_allocation"] = sum(inpatient_deviations) + sum(allocation) + sum(r3_allocation) + sum(r4_allocation) + sum(r5_allocation)
        for name, visits_by_cluster, penalties in (("r3_missing_clusters", r3_cluster_visits, r3_cluster_penalties),
                                                   ("missing_clusters", cluster_visits, cluster_penalties)):
            if priority in (None, name):
                for i, visits in enumerate(visits_by_cluster):
                    count = sum(value(v) for v in visits)
                    if model is None:
                        missing = int(count == 0)
                    else:
                        missing = model.new_bool_var(f"{name}_{i}")
                        model.add(count == 0).only_enforce_if(missing)
                        model.add(count >= 1).only_enforce_if(missing.Not())
                    penalties.append(missing)
                objectives[name] = sum(penalties)
        if priority in (None, "singleton_months"):
            for key, values in occupancy.items():
                count = sum(value(v) for v in values)
                if model is None:
                    flag = int(count == 1)
                else:
                    flag = model.new_bool_var(f"singleton_{key}")
                    model.add(count == 1).only_enforce_if(flag)
                    model.add(count != 1).only_enforce_if(flag.Not())
                singletons[key] = flag
            objectives["singleton_months"] = sum(singletons.values())
        return {"objectives": objectives, "preferences": preferences, "singletons": singletons, "site_allocations": site_allocations,
                "capacity_bound": capacity_bound, "inpatient_deviations": inpatient_deviations,
                "cluster_penalties": cluster_penalties, "r3_cluster_penalties": r3_cluster_penalties,
                "balance": balance, "allocation": allocation, "r3_allocation": r3_allocation,
                "r4_allocation": r4_allocation, "r5_allocation": r5_allocation}

    priorities = ["capacity_overflow", "incoming_route_distribution", "monthly_medicine_neurology_ratio",
                  "posting_balance", "inpatient_allocation", "inpatient_destination", "missing_clusters", "singleton_months"]
    if any(row['status'] == 'evaluable' and 'duplicate_of' not in row for rows in request_outcomes for row in rows):
        priorities.insert(3, "resident_requests")
    if r3_cluster_visits:
        priorities.insert(priorities.index("inpatient_destination"), "r3_missing_clusters")
    objectives = [(name, lambda name=name: build_preferences(model, lambda v: v, name)["objectives"][name]) for name in priorities]
    scored = {}
    def score_values(solver):
        diagnostics = build_preferences(None, solver.value)
        scored[solver] = diagnostics
        return tuple(diagnostics["objectives"][name] for name in priorities)

    def singleton_search(best, scores, choices, started, deadline):
        # Only the unrestricted solve can raise the global lower bound.
        *locked_scores, score = scores
        bound = 0
        best_time = None
        remaining = deadline - monotonic()
        local_deadline = deadline - remaining / 2
        trial_limit = min(3, remaining / 3)
        ranked = Counter()
        if score:
            for key, alone in scored[best]["singletons"].items():
                if alone and (key not in available_places or available_places[key] > 1):
                    ranked[key[1]] += 1

        def improve(current, limit, unrestricted=False):
            nonlocal best, score, best_time, bound
            solver = _search_solver(limit)
            callback = _BestScoreTime()
            offset = monotonic() - started
            status = _solve_model(solver, current, callback, cancel, search)
            if status not in {cp_model.OPTIMAL, cp_model.FEASIBLE}:
                return status
            *earlier, candidate = score_values(solver)
            if earlier != locked_scores:
                return cp_model.UNKNOWN
            found = offset + (solver.wall_time if callback.best_time is None else callback.best_time)
            if unrestricted:
                bound = candidate if status == cp_model.OPTIMAL else floor(solver.best_objective_bound)
            # The full search retains its usual tie-break. Trials must improve.
            if candidate < score or (unrestricted and candidate == score):
                if candidate < score or best_time is None:
                    best_time = found
                best, score = solver, candidate
                if not unrestricted:
                    _hint_solution(model, choices, best)
            return status

        # Empty paths and future-only decisions cannot move a peer this year.
        active = {v.index: v for values in occupancy.values() for v in values} if ranked else {}
        for requirement, _ in ranked.most_common(4):
            if not score or monotonic() >= local_deadline or (search and search.observe_finish()):
                break
            # Pin each selected decision once, including routes spanning requirements.
            chosen = {i for i, v in active.items() if best.value(v)}
            pins = {v.index: v for key, values in occupancy.items() if key[1] != requirement
                    for v in values if v.index in chosen}
            if not pins or len(pins) == len(chosen):
                continue
            trial = model.clone()
            trial.add(sum(pins.values()) == len(pins))
            limit = min(trial_limit, local_deadline - monotonic())
            if limit > 0:
                improve(trial, limit)
        status = cp_model.UNKNOWN
        if score and monotonic() < deadline:
            status = improve(model, deadline - monotonic(), unrestricted=True)
        if score == bound:
            status = cp_model.OPTIMAL
        elif best_time is not None:
            status = cp_model.FEASIBLE
        stage = {"priority": "singleton_months", "status": best.status_name(status).lower(),
                 "wall_time_seconds": monotonic() - started}
        if status in {cp_model.OPTIMAL, cp_model.FEASIBLE}:
            stage.update(score=score, best_objective_bound=bound)
        if best_time is not None:
            stage["best_score_time_seconds"] = best_time
        return best, status, stage

    def ratio_capacity(capacity_score):
        places = {key: count for key, count in available_places.items() if key[1] in r1_rules.MEDICINE_NEUROLOGY_IDS}
        if not places:
            return None
        later_year_ids = {r["id"] for year, requirements in PROGRAMME_REQUIREMENTS.items()
                          if year != "R1" for r in requirements.values()}
        fixed_non_r1 = {key: residents for key, residents in fixed_occupancy.items() if key[1] in later_year_ids}
        # Subtract only overflow proved unavoidable outside the projection.
        other_overflow = _capacity_overflow_lower_bound(
            [], placements, mandatory_blocks,
            prepared["catalogue_options"], fixed_non_r1, len(prepared["planning_months"]))
        return places, capacity_score - other_overflow

    def ratio_pins(best):
        return _r1_verification_pins(best, candidates, variables, placements, r1_rules.inpatient_sites)

    def destination_bound(priority, scores, best, allocation_lower_bound, deadline):
        allocation_cap = scores["inpatient_allocation"]
        diagnostics = scored[best]
        if allocation_lower_bound == allocation_cap:
            # A sum of year bounds matching the full optimum forces each year
            # to its own minimum. Otherwise only the total score is safe.
            allocation_cap = sum(diagnostics["inpatient_deviations"])
        for_clusters = priority == "missing_clusters"
        places = {}
        if for_clusters and scores["capacity_overflow"] == 0:
            places = {key: n for key, n in available_places.items() if key[1] == inpatient_id}
        reduced = _destination_relaxation(candidates, variables, active_intake, eligible_sites, inpatient_size,
                                          scores, allocation_cap, cluster_visits if for_clusters else None, places, occupancy)
        solver = _search_solver(min(DESTINATION_COUNT_SECONDS, deadline - monotonic()))
        status = _solve_model(solver, reduced, None, cancel, search)
        if status in {cp_model.OPTIMAL, cp_model.FEASIBLE}:
            bound = max(0, floor(solver.best_objective_bound))
        elif for_clusters:
            return None, None
        else:
            bound = 0  # The destination check can still try a perfect placement.
        pinned = (_destination_pins(best, candidates, variables, placements, allow_r2_sites=for_clusters)
                  if bound < diagnostics["objectives"][priority] and monotonic() < deadline else None)
        return bound, pinned

    result["soft_priority"] = [name for name, _ in objectives]
    if search:
        search.has_requests = "resident_requests" in priorities
    if fixed is not None:
        if set(fixed) != {draft_source_key(person["source"]) for person in selected}:
            raise ValueError("The draft no longer matches the planning roster. Generate a new draft.")
        if not _add_fixed_draft(model, selected, candidates, variables, placements, fixed):
            return {**result, "status": "infeasible", "blockers": [{"code": "fixed_block_unavailable"}]}
        solver = cp_model.CpSolver()
        solver.parameters.max_time_in_seconds = max_seconds
        solver.parameters.num_workers = 1
        outcome = solver.solve(model)
        status, stages, elapsed = solver.status_name(outcome).lower(), [], solver.wall_time
        if outcome in (cp_model.FEASIBLE, cp_model.OPTIMAL):
            status = "feasible"
            score_values(solver)
        else:
            solver = None
    else:
        solver, status, stages, elapsed = _solve_priorities(
            model, objectives, [v for choices in variables for v in choices] + [p["variable"] for ps in placements for p in ps], max_seconds, cancel,
            r1_ratio_data=(candidates, active_intake, prepared["planning_months"])
            if any(o and o["requirement_id"] in {r1_rules.R1["General Medicine"]["id"], r1_rules.R1["Neurology"]["id"]}
                   for choices in candidates for choice in choices for o in choice["schedule"]) else None,
            singleton_search=singleton_search if len(selected) > 1 else None,
            r1_ratio_capacity=ratio_capacity, r1_ratio_pins=ratio_pins,
            posting_balance_data=([(len(r2_ids), r2_monthly_totals), (len(r4_ids), r4_monthly_totals)],
                                  [] if shared_r5 or variable_r5_totals else r5_monthly_totals,
                                  {} if shared_r5 or variable_r5_totals else weights) if weights else None,
            # Split electives and combined cores need route-aware projections.
            posting_block_data=None if shared_r5 or flexible_r5_blocks else (selected, candidates, (blocks, r3_blocks, r4_blocks, r5_blocks), request_outcomes),
            posting_route_bound=posting_route_bound if (shared_r5 or flexible_r5_blocks) and not variable_r5_totals else None,
            initial_feasibility=True, score_values=score_values, search=search,
            allocation_bound=allocation_bound, destination_bound=destination_bound)
    result.update(status=status, wall_time_seconds=elapsed, optimisation_stages=stages,
                  soft_targets={"active_incoming_cohort_size": sum(active_intake), "routes": r1_rules._targets(sum(active_intake)),
                                "inpatient_residents": inpatient_size, "inpatient": inpatient_targets,
                                "smaller_cohort_policy": "largest_remainder_12_9_3_except_23_is_12_9_2"})
    if solver is None:
        if status == "infeasible" and r4_options:
            blockers.append({"code": "r4_schedule_infeasible"})
            blockers.extend(cluster_review)
        return result
    if search and search.finished_early:
        result["finished_early"] = True
    if historical_cluster_warnings:
        result["historical_cluster_warnings"] = historical_cluster_warnings
    diagnostics = scored[solver]
    preferences = diagnostics["preferences"]
    singletons = diagnostics["singletons"]
    result["preference_scores"] = {name: diagnostics["objectives"][name] for name in priorities}
    result["edit_options"] = [{key: option[key] for key in ("posting", "institution", "residency_year", "label", "source", "category", "requirement_id")}
                              for option in prepared["catalogue_options"] if option["valid"]]
    result["capacity_overflow_lower_bound"] = diagnostics["capacity_bound"]
    for i, person in enumerate(selected):
        choice = next(choice for j, choice in enumerate(candidates[i]) if solver.boolean_value(variables[i][j]))
        choice = deepcopy(choice)
        chosen = [p for p in placements[i] if solver.value(p["variable"])]
        planned_months = fixed[draft_source_key(person["source"])]["months"] if fixed is not None else None
        block_starts = {month: person["availability"][run[0]]["month"] for _, run in _r1_blocks(choice["schedule"]) for month in run}
        for placement in chosen:
            for month in placement["months"]:
                assert choice["schedule"][month] is None
                choice["schedule"][month] = placement["option"]
                block_starts[month] = person["availability"][placement["months"][0]]["month"]
        completion_month = None
        if person["schedule_through"] >= 5 and not choice["carryforward"] and not any(p["remaining"] for p in chosen):
            projected = [
                {**option, "month": availability["month"], "status": "expected", "target": option}
                if option else {"month": availability["month"], "status": "blank" if availability["available"] else "loa"}
                for availability, option in zip(person["availability"], choice["schedule"])
            ]
            if programme_requirements_completed(person["months"] + projected):
                completion_month = max((month for month, option in enumerate(choice["schedule"]) if option), default=-1)
        months = []
        for month, (availability, option) in enumerate(zip(person["availability"], choice["schedule"])):
            status = "loa" if not availability["available"] else "posting" if option else "outside_draft_scope"
            if (status == "outside_draft_scope" and completion_month is not None and month > completion_month
                    and len(availability["evidence"]) == 1 and availability["evidence"][0]["status"] == "blank"):
                status = "requirements_completed"
            months.append({"month": availability["month"], "status": status,
                           "label": option["label"] if option else None,
                           "target": deepcopy({key: option[key] for key in ("requirement_id", "institution", "source", "category", "residency_year", "label")}) if option else None})
            if option:
                # A validated swap can bring two generated R1 Medicine blocks together.
                months[-1]["block_start"] = planned_months[month]["block_start"] if planned_months is not None else block_starts[month]
        outcomes = request_outcomes[i]
        for outcome in outcomes:
            if outcome['status'] in {'evaluable', 'not_met'} and 'duplicate_of' not in outcome:
                if outcome['status'] == 'evaluable':
                    outcome['status'] = 'met' if any(placement_fulfils_request(p, outcome) for p in chosen) else 'not_met'
                    if outcome['status'] == 'not_met':
                        outcome['reason_code'], outcome['reason'] = unmet_request_reason(
                            person, outcome, placements[i], options, stages, edited=fixed is not None)
                matching = [p for p in chosen if p['option']['requirement_id'] == outcome['requirement_id'] and p['months']]
                if not matching and outcome['requirement_id'] in {*r5_rules.COMBINED['credits'], r5_rules.COMBINED['id']}:
                    alternatives = (set(r5_rules.COMBINED['credits']) if outcome['requirement_id'] == r5_rules.COMBINED['id']
                                    else {r5_rules.COMBINED['id']})
                    matching = [p for p in chosen if p['option']['requirement_id'] in alternatives and p['months']]
                outcome['assigned'] = [
                    {'label': p['option']['label'],
                     'months': [prepared['planning_months'][m]['month'] for m in p['months']]}
                    for p in matching]
                # Display overlap uses the requested calendar window, even when
                # that window contains no valid start for the training block.
                requested_months = outcome['period_months']
                replacement = (outcome['status'] == 'not_met' and len(matching) == 1
                               and any(m in requested_months for m in matching[0]['months']))
                outcome['replacement_months'] = ([prepared['planning_months'][m]['month']
                                                   for m in matching[0]['months']] if replacement else [])
                outcome['matched_months'] = [
                    prepared['planning_months'][m]['month'] for p in matching
                    if outcome['status'] == 'met'
                    and placement_fulfils_request(p, outcome)
                    for m in p['months']]

        for outcome in outcomes:
            if 'duplicate_of' in outcome:
                original = outcomes[outcome['duplicate_of']]
                outcome.update({key: deepcopy(original[key]) for key in ('status', 'reason', 'reason_code', 'assigned', 'matched_months') if key in original})
        recorded_max = max(person["recorded_years"])
        advanced = sorted({o["residency_year"] for o in choice["schedule"]
                           if o and o["residency_year"].lower() > recorded_max})
        projected_year = ",".join([person["recorded_year"], *advanced])
        result["residents"].append({"requests": outcomes, **deepcopy({key: person[key] for key in ("name", "mcr", "source", "slot_id", "recorded_year")}),
                                    "projected_year": projected_year, "route": choice["route"], "months": months,
                                    "cluster_coverage": {
                                        "historical": deepcopy(person["cluster_coverage"]),
                                        "projected": cluster_coverage(person["months"] + [
                                            {"status": "expected", "requirement_year": option["residency_year"],
                                             "institution": option["institution"]}
                                            for option in choice["schedule"] if option is not None]),
                                    },
                                    "credited_r1_months": choice["credited_r1_months"],
                                    "carryforward": choice["future"] + [_placement_future(p, person) for p in chosen if p["remaining"]]})
    for i, person, entry in retained_entries:
        for posting in entry["months"]:
            month = next((m for m, value in enumerate(prepared["planning_months"]) if value["month"] == posting["month"]), None)
            if month in retained_potential[i] and result["residents"][i]["months"][month]["status"] == "outside_draft_scope":
                result["capacity_coverage_notes"].append({"code": "conditional_retained_posting", "source": entry["sources"][0]})
    result["capacity_overflows"] = []
    assigned_counts = {}
    capacity_fields = ("requirement_id", "institution", "label", "source", "residency_year", "category")
    for key in sorted(occupancy.keys() | fixed_occupancy.keys()):
        month, requirement, institution, label = key
        option = by_key[key[1:]]
        residents = list(fixed_occupancy[key]) + [
            {field: deepcopy(person.get(field)) for field in ("name", "mcr", "source")}
            for person in result["residents"] if person["months"][month]["target"]
            and all(person["months"][month]["target"][field] == option[field]
                    for field in ("requirement_id", "institution", "label"))]
        assigned_counts[key] = len(residents)
        if option["capacity"] is not None and len(residents) > option["capacity"]:
            result["capacity_overflows"].append({"month": prepared["planning_months"][month]["month"],
                **{field: deepcopy(option[field]) for field in capacity_fields},
                "max": option["capacity"], "assigned": len(residents), "residents": residents})
    result["capacity_overflows"].sort(key=lambda item: (item["requirement_id"], item["institution"], item["month"]))
    for person in result["residents"]:
        for outcome in person["requests"]:
            if outcome["status"] != "not_met" or "duplicate_of" in outcome:
                continue
            rows = []
            for option_key in outcome["option_keys"]:
                option = by_key[option_key]
                if option["capacity"] is None:
                    continue
                for month in outcome["period_months"]:
                    rows.append({"month": prepared["planning_months"][month]["month"],
                        **{field: deepcopy(option[field]) for field in capacity_fields},
                        "max": option["capacity"], "assigned": assigned_counts.get((month, *option_key), 0)})
            if rows:
                outcome["capacity"] = rows
    for person in result["residents"]:
        person["requests"] = grouped_request_outcomes(person["requests"])
    result["soft_results"] = {
        "site_allocations": diagnostics["site_allocations"],
        "capacity_overflow": diagnostics["objectives"]["capacity_overflow"],
        **r1_rules.preference_results(solver, preferences, prepared["planning_months"]),
        "inpatient_counts": {site: sum(solver.value(v) for v in values) for site, values in inpatient_counts.items()},
        "inpatient_deviation": solver.value(sum(diagnostics["inpatient_deviations"])),
        "missing_clusters": solver.value(sum(diagnostics["cluster_penalties"]) + sum(diagnostics["r3_cluster_penalties"])),
        "r3_missing_clusters": solver.value(sum(diagnostics["r3_cluster_penalties"])),
        "posting_balance": solver.value(sum(diagnostics["balance"])), "r2_allocation_deviation": solver.value(sum(diagnostics["allocation"])),
        "r3_allocation_deviation": solver.value(sum(diagnostics["r3_allocation"])),
        "r4_allocation_deviation": solver.value(sum(diagnostics["r4_allocation"])),
        "r5_allocation_deviation": solver.value(sum(diagnostics["r5_allocation"])),
    }
    result["singletons"] = [
        {"month": prepared["planning_months"][month]["month"],
         "requirement_id": requirement, "institution": institution,
         "label": by_key[(requirement, institution, label)]["label"],
         "resident_source": deepcopy(person["source"])}
        for (month, requirement, institution, label), flag in singletons.items() if solver.value(flag)
        for person in result["residents"]
        if person["months"][month]["target"] is not None
        and (person["months"][month]["target"]["requirement_id"],
             person["months"][month]["target"]["institution"]) == (requirement, institution) and person["months"][month]["label"] == label]
    result["soft_results"]["singleton_months"] = len(result["singletons"])
    return result
