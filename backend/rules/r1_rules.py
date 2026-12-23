"""R1 candidate schedules and preferences, added to the shared scheduling model."""
from collections import Counter, defaultdict
from copy import deepcopy
from itertools import groupby

from ortools.sat.python import cp_model

if __package__ == "backend.rules":
    from ..programme_requirements import PROGRAMME_REQUIREMENTS
    from ..cluster_coverage import CLUSTERS
else:
    from programme_requirements import PROGRAMME_REQUIREMENTS
    from cluster_coverage import CLUSTERS


STANDARD_ROUTE_TARGETS = {"TTSH/NNI": 12, "SGH": 9, "NUH": 3}
SHORT_COHORT_ROUTE_TARGETS = {"TTSH/NNI": 12, "SGH": 9, "NUH": 2}
STANDARD_COHORT_SIZE = sum(STANDARD_ROUTE_TARGETS.values())
SHORT_COHORT_SIZE = sum(SHORT_COHORT_ROUTE_TARGETS.values())
ROUTES = tuple(STANDARD_ROUTE_TARGETS)
PAIRED_ROUTES = ("TTSH/NNI", "SGH")
MEDICINE_PER_NEUROLOGY = 2
PREFERRED_INPATIENT_CLUSTERS = {
    "TTSH/NNI": ("SHS", "NUHS"),
    "SGH": ("NHG", "NUHS"),
    "NUH": ("NHG", "SHS"),
}
SOFT_PRIORITIES = (
    "capacity_overflow",
    "incoming_route_distribution", "monthly_medicine_neurology_ratio",
    "inpatient_allocation", "inpatient_destination", "missing_clusters",
)

R1 = PROGRAMME_REQUIREMENTS["R1"]
R1_REQUIRED_MONTHS = R1["Medicine & Neurology"]["months"] + R1["Inpatient Psychiatry"]["months"]
MEDICINE_NEUROLOGY_IDS = {R1[name]["id"] for name in ("General Medicine", "Neurology", "Medicine & Neurology")}


def inpatient_before_medicine(months):
    inpatient = False
    for month in months:
        key = (month.get("target") or {}).get("requirement_id")
        if key == R1["Inpatient Psychiatry"]["id"]:
            inpatient = True
        elif inpatient and key in MEDICINE_NEUROLOGY_IDS:
            return True
    return False


def medicine_routes(history):
    gm, neuro, combined = [R1[name]["id"] for name in ("General Medicine", "Neurology", "Medicine & Neurology")]
    return {route for month in history for route, key in (
        ("TTSH/NNI", (gm, "TTSH")), ("TTSH/NNI", (neuro, "NNI")),
        ("SGH", (gm, "SGH")), ("SGH", (neuro, "SGH")), ("NUH", (combined, "NUH")))
        if (month["requirement_id"], month["institution"]) == key}


def _paths(person, options):
    """Use ledger credit, never validate the order of historical exceptions."""
    gm, neuro, combined, inpatient = [R1[name]["id"] for name in (
        "General Medicine", "Neurology", "Medicine & Neurology", "Inpatient Psychiatry")]
    remaining = {item["requirement_id"]: item["remaining_months"] for item in person["requirements"]}
    history = [month for month in person["months"] if month["status"] == "expected"]
    route_evidence = medicine_routes(history)
    preferred_route = next(iter(route_evidence)) if len(route_evidence) == 1 else None
    paired_months = remaining[gm] + remaining[neuro]
    least_remaining = min(paired_months, remaining[combined])
    inpatient_sites = {month["institution"] for month in history if month["requirement_id"] == inpatient}
    sites = sorted(inpatient_sites) if len(inpatient_sites) == 1 else [
        site for requirement, site in options if requirement == inpatient]
    if not remaining[inpatient]:
        sites = [None]  # No inpatient option is needed when history already completed it.
    for site in sites:
        tail = [(inpatient, site)] * remaining[inpatient]
        if paired_months == least_remaining:
            for route, medicine_site, neuro_site in (("TTSH/NNI", "TTSH", "NNI"), ("SGH", "SGH", "SGH")):
                if preferred_route in PAIRED_ROUTES and preferred_route != route:
                    continue
                medicine = options.get((gm, medicine_site), {})
                lengths = medicine.get("allowed_block_lengths")
                starts = range(remaining[gm] + 1)
                # Check complete new blocks and preserve recognised partial credit.
                # A shorter remainder can be the continuation of an older block.
                if lengths and remaining[gm] == medicine["duration_months"]:
                    starts = [start for start in starts
                              if (start in lengths or start == 0)
                              and (remaining[gm] - start in lengths or start == remaining[gm])]
                for start in starts:
                    head = [(gm, medicine_site)] * start + [(neuro, neuro_site)] * remaining[neuro]
                    head += [(gm, medicine_site)] * (remaining[gm] - start)
                    yield route, head + tail
        if remaining[combined] == least_remaining:
            yield "NUH", [(combined, "NUH")] * remaining[combined] + tail


def _targets(size):
    if size == SHORT_COHORT_SIZE:
        return dict(SHORT_COHORT_ROUTE_TARGETS)
    # Largest remainder for other sizes, with stable route order breaking ties.
    shares = [size * weight for weight in STANDARD_ROUTE_TARGETS.values()]
    targets = [share // STANDARD_COHORT_SIZE for share in shares]
    for index in sorted(range(len(ROUTES)), key=lambda i: -(shares[i] % STANDARD_COHORT_SIZE))[:size - sum(targets)]:
        targets[index] += 1
    return dict(zip(ROUTES, targets))


def prepare_candidates(selected, options, planning_start, blockers):
    """Build only remaining R1 work; LOA pauses each candidate's sequence."""
    by_key = {}
    for option in options:
        blockers.extend({"code": code, "source": option["source"]} for code in option["reasons"])
        remarks = option["remarks"]
        inpatient = option["requirement_id"] == R1["Inpatient Psychiatry"]["id"]
        phase = "second" if inpatient else "first"
        phase_months = R1["Inpatient Psychiatry" if inpatient else "Medicine & Neurology"]["months"]
        expected_remark = f"To be completed in the {phase} {phase_months} months of R1"
        if remarks and remarks != expected_remark:
            blockers.append({"code": "unsupported_r1_remarks", "source": option["source"], "remarks": deepcopy(remarks)})
        key = (option["requirement_id"], option["institution"])
        if key in by_key:
            blockers.append({"code": "duplicate_r1_catalogue_option", "source": option["source"]})
        by_key[key] = option
    candidates, active_intake = [], []
    for person in selected:
        blockers.extend(deepcopy(person["blockers"]))
        incoming = person["recorded_years"] == ["r1"] and (person.get("intake") or "").strip() == planning_start[:4]
        active_intake.append(incoming and any(m["available"] for m in person["availability"]))
        active = [month["month"] for month in person["availability"] if month["available"]]
        choices = []
        for route, remaining in _paths(person, by_key):
            if any(key not in by_key for key in remaining):
                continue
            schedule, consumed = [], 0
            for month in person["availability"]:
                if not month["available"] or consumed >= len(remaining):
                    schedule.append(None)
                else:
                    schedule.append(by_key[remaining[consumed]])
                    consumed += 1
            future = []
            if consumed < len(remaining):
                start = 0
                for key, run in groupby(remaining):
                    end = start + len(list(run))
                    if end > consumed:
                        future.append({"requirement_id": key[0], "institution": key[1],
                                       "months": end - max(start, consumed),
                                       "block_start": active[start] if start < consumed else None,
                                       **({"training_start": start} if start >= consumed else {})})
                    start = end
            choices.append({"route": route, "schedule": schedule, "carryforward": Counter(remaining[consumed:]),
                            "future": future,
                            "credited_r1_months": R1_REQUIRED_MONTHS - len(remaining)})
        candidates.append(choices)
    return by_key, candidates, active_intake


def add_preferences(model, candidates, variables, active_intake, planning_months, group_sizes=None, priority=None):
    """R1-only route, monthly ratio and route-to-inpatient preferences."""
    group_sizes = group_sizes if group_sizes is not None else [1] * len(candidates)
    resident_count = sum(group_sizes)
    route_counts, ratio_counts = defaultdict(list), defaultdict(list)
    destination_penalties = []
    for i, choices in enumerate(candidates):
        for j, choice in enumerate(choices):
            variable = variables[i][j]
            if active_intake[i]:
                route_counts[choice["route"]].append(variable)
            sites = inpatient_sites(choice)
            for site in sites:
                if not any(site in CLUSTERS[cluster]
                           for cluster in PREFERRED_INPATIENT_CLUSTERS[choice["route"]]):
                    destination_penalties.append(variable)
            for month, option in enumerate(choice["schedule"]):
                if option and option["requirement_id"] in {R1["General Medicine"]["id"], R1["Neurology"]["id"]}:
                    kind = "medicine" if option["requirement_id"] == R1["General Medicine"]["id"] else "neuro"
                    ratio_counts[(month, choice["route"], kind)].append(variable)
    targets = _targets(sum(size for size, active in zip(group_sizes, active_intake) if active))
    distribution_deviations, ratio_deviations = [], []
    if priority in (None, "incoming_route_distribution"):
        for route, target in targets.items():
            difference = sum(route_counts[route]) - target
            if model is None:
                distribution_deviations.append(abs(difference))
            else:
                deviation = model.new_int_var(0, resident_count, f"distribution_{route}")
                model.add_abs_equality(deviation, difference)
                distribution_deviations.append(deviation)
    if priority in (None, "monthly_medicine_neurology_ratio"):
        for month in range(len(planning_months)):
            for route in PAIRED_ROUTES:
                difference = sum(ratio_counts[(month, route, "medicine")]) - MEDICINE_PER_NEUROLOGY * sum(ratio_counts[(month, route, "neuro")])
                if model is None:
                    ratio_deviations.append(abs(difference))
                else:
                    deviation = model.new_int_var(0, MEDICINE_PER_NEUROLOGY * resident_count, f"ratio_{month}_{route}")
                    model.add_abs_equality(deviation, difference)
                    ratio_deviations.append(deviation)
    return {"targets": targets, "route_counts": route_counts, "ratio_counts": ratio_counts,
            "distribution": sum(distribution_deviations), "ratio": sum(ratio_deviations),
            "destination": sum(destination_penalties)}


def inpatient_sites(choice):
    return {o["institution"] for o in choice["schedule"]
            if o and o["requirement_id"] == R1["Inpatient Psychiatry"]["id"]}


def grouped_preferences(model, groups, distribution_score, planning_months=()):
    """Count equivalent R1 choices and preserve the proven route distribution."""
    reduced = [choices for choices, _ in groups.values()]
    sizes = [size for _, size in groups.values()]
    active = [incoming for incoming, _ in groups]
    variables = [[model.new_int_var(0, size, f"route_choice_{i}_{j}") for j in range(len(choices))]
                 for i, (choices, size) in enumerate(groups.values())]
    for counts, size in zip(variables, sizes):
        model.add(sum(counts) == size)
    preferences = add_preferences(model, reduced, variables, active, planning_months, sizes)
    model.add(preferences["distribution"] == distribution_score)
    return reduced, variables, preferences


def ratio_relaxation(candidates, active_intake, planning_months, distribution_score, capacity=None):
    """A superset of full-model choices: omit destinations and later-year constraints.

    Every full schedule projects to a choice here, so this model's proven
    ratio bound is safe for the full model. Never use its assignments there.
    Identical projected choice sets use counts instead of individual assignments.
    """
    def posting(option):
        return option["requirement_id"], option.get("institution"), option.get("label")

    groups = {}
    for choices, incoming in zip(candidates, active_intake):
        unique = {}
        for choice in choices:
            schedule = [o if o and o["requirement_id"] in MEDICINE_NEUROLOGY_IDS else None
                        for o in choice["schedule"]]
            signature = (choice["route"], tuple(posting(o) if o else None for o in schedule))
            unique[signature] = {"route": choice["route"], "schedule": schedule}
        if unique and (incoming or any(any(c["schedule"]) for c in unique.values())):
            # Only these projected patterns and intake status affect this relaxation.
            key = (incoming, frozenset(unique))
            if key not in groups:
                groups[key] = [list(unique.values()), 0]
            groups[key][1] += 1
    model = cp_model.CpModel()
    reduced, variables, preferences = grouped_preferences(model, groups, distribution_score, planning_months)
    if capacity is not None:
        available_places, overflow_budget = capacity
        occupancy = defaultdict(list)
        for choices, counts in zip(reduced, variables):
            for choice, count in zip(choices, counts):
                for month, option in enumerate(choice["schedule"]):
                    if option:
                        occupancy[(month, *posting(option))].append(count)
        overflows = []
        for key, places in available_places.items():
            overflow = model.new_int_var(0, len(candidates) + max(0, -places), f"overflow_{key}")
            model.add_max_equality(overflow, [0, sum(occupancy[key]) - places])
            overflows.append(overflow)
        model.add(sum(overflows) <= overflow_budget)
    return model, preferences["ratio"], [v for choices in variables for v in choices]


def preference_results(solver, preferences, planning_months):
    ratios = []
    for month in range(len(planning_months)):
        for route in PAIRED_ROUTES:
            medicine = sum(solver.value(v) for v in preferences["ratio_counts"][(month, route, "medicine")])
            neuro = sum(solver.value(v) for v in preferences["ratio_counts"][(month, route, "neuro")])
            ratios.append({"month": planning_months[month]["month"], "route": route,
                           "medicine": medicine, "neurology": neuro, "deviation": abs(medicine - MEDICINE_PER_NEUROLOGY * neuro)})
    return {"route_counts": {route: sum(solver.value(v) for v in preferences["route_counts"][route]) for route in ROUTES},
            "distribution_deviation": solver.value(preferences["distribution"]),
            "monthly_ratios": ratios, "ratio_deviation": solver.value(preferences["ratio"]),
            "destination_deviation": solver.value(preferences["destination"])}
