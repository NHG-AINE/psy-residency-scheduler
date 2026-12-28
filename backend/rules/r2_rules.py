"""Continuous R2 posting blocks, preserving recognised partial history."""


def partial_posting_identity(person, requirement_id):
    """Return (posting, institution) for unambiguous partial recognised credit.

    Completion requires no continuation. Distinct historical postings or sites
    are unsafe to combine into one continuous remaining block.
    """
    requirement = next(item for item in person["requirements"]
                       if item["requirement_id"] == requirement_id)
    if not requirement["expected_months"] or not requirement["remaining_months"]:
        return None
    identities = {(month["posting"], month["institution"]) for month in person["months"]
                  if month["status"] == "expected" and month.get("requirement_id") == requirement_id}
    if len(identities) != 1:
        raise ValueError("conflicting_partial_r2_history")
    return next(iter(identities))


def prepare_blocks(person, options, blockers):
    return prepare_continuous_blocks(person, options, blockers, year="R2")


def prepare_continuous_blocks(person, options, blockers, *, year, option_allowed=None):
    """Prepare remaining blocks, restricting continuations to their historical site and posting."""
    blocks = []
    for requirement in person["requirements"]:
        if requirement["requirement_year"] != year or not requirement["remaining_months"]:
            continue
        key = requirement["requirement_id"]
        try:
            partial = partial_posting_identity(person, key)
        except ValueError:
            blockers.append({"code": f"conflicting_partial_{year.lower()}_history", "source": person["source"]})
            continue
        eligible = [o for o in options if o["requirement_id"] == key
                    and (partial is None or (o["posting"], o["institution"]) == partial)
                    and (option_allowed is None or option_allowed(o))]
        if not eligible:
            blockers.append({"code": f"missing_{year.lower()}_catalogue_option", "source": person["source"], "requirement_id": key})
        blocks.append((requirement, eligible, partial is not None))
    return blocks


def add_blocks(model, person, blocks, r1_months, resident_index, enabled=None):
    """Schedule on active training-month indices, so LOA pauses all blocks.

    The virtual tail records carryforward only; no future calendar capacity or
    cluster credit is claimed beyond the planning horizon.
    """
    active = [i for i, m in enumerate(person["availability"]) if m["available"]]
    end = r1_months + sum(r["remaining_months"] for r, _, _ in blocks)
    coverage = {tick: [] for tick in range(r1_months, end)}
    placements = []
    partial_months = sum(r["remaining_months"] for r, _, partial in blocks if partial)
    for requirement, options, partial in blocks:
        length = requirement["remaining_months"]
        choices = []
        # Resume started blocks before new ones. A block's candidate starts
        # follow any subset of the other remainders in its group.
        starts = {r1_months if partial else r1_months + partial_months}
        for other, _, other_partial in blocks:
            if other_partial == partial and other.get("block_id", other["requirement_id"]) != requirement.get("block_id", requirement["requirement_id"]):
                starts |= {start + other["remaining_months"] for start in starts}
        for start in sorted(starts):
            for option in options:
                variable = model.new_bool_var(f"{requirement['requirement_id']}_{resident_index}_{len(placements)}")
                choices.append(variable)
                for tick in range(start, start + length):
                    coverage[tick].append(variable)
                months = [active[tick] for tick in range(start, start + length) if tick < len(active)]
                placements.append({"variable": variable, "option": option, "months": months, "start": start,
                                   "remaining": length - len(months),
                                   "block_duration": requirement.get("required_months", length),
                                   **({"block_id": requirement["block_id"]} if "block_id" in requirement else {})})
        if enabled is None:
            model.add_exactly_one(choices)
        else:
            model.add(sum(choices) == enabled)
    for variables in coverage.values():
        if enabled is None:
            model.add_exactly_one(variables)
        else:
            model.add(sum(variables) == enabled)
    return placements
