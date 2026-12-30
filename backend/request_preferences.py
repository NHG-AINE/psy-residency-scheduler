"""Resolve request text conservatively against the uploaded catalogue."""
import re
from copy import deepcopy
from fractions import Fraction
from math import lcm

if __package__:
    from .workbook_import import normalized_posting_label
    from .rules.r2_rules import partial_posting_identity
    from .rules.r5_rules import COMBINED, R5_CORES, R5_ELECTIVE, elective_durations, history_continuations
    from .programme_requirements import additional_r5_credit
    from .rules.r4_rules import completed_r1_inpatient_at_imh
else:
    from workbook_import import normalized_posting_label
    from rules.r2_rules import partial_posting_identity
    from rules.r5_rules import COMBINED, R5_CORES, R5_ELECTIVE, elective_durations, history_continuations
    from programme_requirements import additional_r5_credit
    from rules.r4_rules import completed_r1_inpatient_at_imh

MONTHS = {name: number for number, names in enumerate((('jan','january'), ('feb','february'), ('mar','march'), ('apr','april'), ('may',), ('jun','june'), ('jul','july'), ('aug','august'), ('sep','sept','september'), ('oct','october'), ('nov','november'), ('dec','december')), 1) for name in names}


def parse_request_period(value, *, for_display=False):
    """Parse month bounds, allowing single months for display."""
    match = re.fullmatch(r'([A-Za-z]+)(?:\s+(\d{4}))?(?:\s*[-\u2013]\s*([A-Za-z]+)\s+(\d{4}))?', value.strip())
    if not match:
        return None
    first, first_year, last, last_year = match.groups()
    if not last and not for_display:
        return None
    first_month = MONTHS.get(first.lower())
    last_month = MONTHS.get((last or first).lower())
    first_year, last_year = first_year or last_year, last_year or first_year
    if not (first_month and last_month and first_year and last_year):
        return None
    start = f'{int(first_year):04d}-{first_month:02d}'
    end = f'{int(last_year):04d}-{last_month:02d}'
    if for_display:
        if not (first_year.isascii() and last_year.isascii()) or '0000' in (first_year, last_year) or end < start:
            return None
    return start, end


def request_period(value, planning_months):
    if value is None or isinstance(value, str) and not value.strip():
        return list(range(len(planning_months)))
    if not isinstance(value, str):
        return None
    bounds = parse_request_period(value)
    if bounds is None:
        return None
    start, end = bounds
    months = [m['month'] for m in planning_months]
    if start not in months or end not in months:
        return None
    a, b = months.index(start), months.index(end)
    if b < a:
        return None
    return list(range(a, b + 1))


def _request_durations(option, required):
    key = option["requirement_id"]
    if key == R5_ELECTIVE:
        return elective_durations(option)
    if key in R5_CORES:
        return (3, 6)
    return (required,)


def resolve_requests(person, requests, options, planning_months):
    """Keep original rows; duplicates share one score and one outcome."""
    requirements = {r['requirement_id']: r for r in person['requirements'] if r['requirement_year'] != 'R1'}
    through = person.get('schedule_through') or max((int(year[1:]) for year in person['recorded_years']), default=1)
    eligible_years = {f'R{year}' for year in range(2, through + 1)}
    outcomes = []
    history = person.get('months', [])
    r5_continuations = None
    for row in requests:
        if row.get('matched_resident_source') != person['source'] or not row.get('posting_request'):
            continue
        raw = row['posting_request']
        item = {'request': deepcopy(row), 'status': 'pending', 'reason': None}
        outcomes.append(item)
        raw_period = row.get('period')
        # The browser's legacy parser does not recognize these whitespace characters.
        if isinstance(raw_period, str) and not re.search(r'[\x1c-\x1f\x85]', raw_period):
            bounds = parse_request_period(raw_period, for_display=True)
            if bounds is not None:
                start, end = bounds
                item['requested_window'] = {'start': start, 'end': end}
        if not isinstance(raw, str):
            item['reason'] = 'Request must be text'
            continue
        label = normalized_posting_label(raw)
        marker = re.search(r'\s*\((core|elective)\)$', label)
        category_filter = marker[1] if marker else None
        if marker:
            label = label[:marker.start()].rstrip()
        matches = [o for o in options if o.get('valid') and o.get('requirement_id') in requirements and o.get('residency_year') in eligible_years
                   and (category_filter is None or o['category'] == category_filter)
                   and label in {normalized_posting_label(o['label']), normalized_posting_label(o['posting'])}]
        if category_filter is None:
            matches = [o for o in matches if requirements[o['requirement_id']]['remaining_months'] > 0] or matches
            matches = [o for o in matches if o['category'] == 'core'
                       and (o['residency_year'].lower() in person['recorded_years']
                            or requirements[o['requirement_id']]['remaining_months'])] or matches
        current = [o for o in matches if o['residency_year'].lower() in person['recorded_years']]
        if current:
            matches = current
        else:
            matches = [o for o in matches if requirements[o['requirement_id']]['remaining_months']]
        identities = {(o['requirement_id'], normalized_posting_label(o['posting']), o['category']) for o in matches}
        if len(identities) != 1:
            item['reason'] = 'No unique eligible catalogue posting'
            continue
        requirement_id, service, category = next(iter(identities))
        req = requirements[requirement_id]
        period = request_period(raw_period, planning_months)
        if period is None:
            item['reason'] = 'Period is unclear or outside the planning year'
            item.pop('requested_window', None)
            continue
        exact = bool((raw_period or '').strip())
        lengths = {d for option in matches for d in _request_durations(option, req['required_months'])}
        if not lengths:
            item['reason'] = 'No unique eligible catalogue posting'
            continue
        default = 3 if requirement_id in R5_CORES else 6 if requirement_id == R5_ELECTIVE else req['required_months']
        duration = len(period) if exact else default if default in lengths else min(lengths)
        eligible, charges = [], []
        fresh = False
        for option in matches:
            supported = _request_durations(option, req['required_months'])
            site = (option['posting'], option['institution'])
            credit = additional_r5_credit(option)
            remainders = ()
            if not exact or duration not in supported:
                if requirement_id.startswith('r5.'):
                    if r5_continuations is None:
                        r5_continuations = history_continuations(history, options)
                    credit_key = credit['id'] if credit else None
                    remainders = r5_continuations.get((requirement_id, *site, credit_key), ())
                elif any(m['status'] == 'expected' and m.get('requirement_id') == requirement_id
                         and (m['posting'], m['institution']) == site for m in history):
                    remainders = (req['remaining_months'],)
            if supported and (not exact or duration in supported or duration in remainders):
                eligible.append(option)
                fresh |= not exact or duration in supported
                charges.append(6 - credit["months"] if credit else
                               min(remainders or supported) if not exact else duration)
        item.update(requirement_id=requirement_id, duration=duration, requested_months=duration, exact_period=exact,
                    starts=period[:1] if exact else period, period_months=period,
                    requested_durations=[duration] if exact else sorted(lengths),
                    option_keys=sorted({(o['requirement_id'], o['institution'], o['label']) for o in eligible}))
        if not eligible:
            allowed = ' or '.join(map(str, sorted(lengths)))
            months = 'month' if duration == 1 else 'months'
            item.update(status='not_met', reason_code='duration_mismatch',
                        reason=f'{req["requirement_year"]} {req.get("posting") or service} allows {allowed} months. '
                               f'The requested period is {duration} {months}.')
        else:
            item.update(status='evaluable', credit_months=min(charges), fresh_duration=fresh)
    seen = {}
    for item in outcomes:
        if item['status'] != 'evaluable':
            continue
        key = (tuple(item['option_keys']), tuple(item['starts']), item['duration'], item['exact_period'])
        if key in seen:
            item['duplicate_of'] = seen[key]
        else:
            seen[key] = outcomes.index(item)
    for requirement_id, req in requirements.items():
        group = [i for i in outcomes if i['status'] == 'evaluable' and 'duplicate_of' not in i and i['requirement_id'] == requirement_id]
        limit = max([req['remaining_months']] + [i['credit_months'] for i in group]) if requirement_id in R5_CORES else req['remaining_months']
        if limit and len(group) > 1 and sum(i['credit_months'] for i in group) > limit:
            for item in group:
                item['alternative_group'] = requirement_id
    return outcomes



def requests_need_r5_split(outcomes):
    return any(row['status'] == 'evaluable' and row['requirement_id'] == R5_ELECTIVE
               and 3 in row.get('requested_durations', [row['duration']]) and row['fresh_duration'] for row in outcomes)


def placement_earns_request_credit(placement, request):
    """Whether the placement earns any credit towards the request."""
    if request.get('exact_period'):
        return bool(_dated_request_months(placement, request))
    return bool(_placement_request_credit(placement, request)[0])


def _matches_request_option(placement, request):
    option = placement['option']
    return (option['requirement_id'], option['institution'], option['label']) in request['option_keys']


def _dated_request_months(placement, request):
    if not _matches_request_option(placement, request):
        return []
    return [month for month in placement['months'] if month in request['period_months']]


def interrupted_request_months(request, placements, leave):
    return sorted({month for placement in placements if placement_earns_request_credit(placement, request)
                   for month in (_dated_request_months(placement, request) if request.get('exact_period') else placement['months'])
                   if month in leave})


def _placement_request_credit(placement, request):
    option = placement['option']
    months = placement['months']
    if not months or not _matches_request_option(placement, request):
        return 0, 1
    if months[0] not in request['starts']:
        return 0, 1
    duration = placement.get('block_duration')
    if duration is None:
        return 1, 1
    allowed = _request_durations(option, request.get('duration', duration))
    if placement.get('inferred_duration'):
        duration = min((length for length in allowed if length >= duration), default=duration)
    if duration in allowed:
        return min(len(months), duration), duration
    return 0, 1


def record_request_outcome(request, placements):
    if request['status'] != 'evaluable':
        return
    if request.get('exact_period'):
        fulfilled = len({month for p in placements for month in _dated_request_months(p, request)})
        duration = request['duration']
    else:
        fulfilled, duration = max((_placement_request_credit(p, request) for p in placements),
                                  key=lambda credit: Fraction(*credit), default=(0, 1))
    request['status'] = 'not_met' if not fulfilled else 'partially_met' if fulfilled < duration else 'met'
    if fulfilled:
        request.update(fulfilled_months=fulfilled, fulfilment_duration=duration)


def request_placement_details(request, placements, dates):
    """Describe the placements relevant to a resolved request outcome."""
    key = request['requirement_id']
    matching = [p for p in placements if p['months'] and p['option']['requirement_id'] == key]
    if not matching and key in {*COMBINED['credits'], COMBINED['id']}:
        alternatives = COMBINED['credits'] if key == COMBINED['id'] else (COMBINED['id'],)
        matching = [p for p in placements if p['months'] and p['option']['requirement_id'] in alternatives]
    assigned = [{'label': p['option']['label'], 'months': [dates[m] for m in p['months']]} for p in matching]
    credit = request_outcome_credit(request)
    if request.get('exact_period'):
        matched = sorted({dates[m] for p in matching for m in _dated_request_months(p, request)})
    else:
        matched = [dates[m] for p in matching if credit and Fraction(*_placement_request_credit(p, request)) == credit
                   for m in p['months']]
    # Overlap uses the requested calendar window, even when it has no valid start.
    replacement = (request['status'] == 'not_met' and len(matching) == 1
                   and any(m in request['period_months'] for m in matching[0]['months']))
    return {'assigned': assigned, 'matched_months': matched,
            'replacement_months': assigned[0]['months'].copy() if replacement else []}


def request_groups(rows):
    groups = {}
    for index, row in enumerate(rows):
        if 'duplicate_of' not in row:
            groups.setdefault(row.get('alternative_group', index), []).append(row)
    return list(groups.values())


def copy_duplicate_request_outcomes(rows):
    fields = ('status', 'reason', 'reason_code', 'assigned', 'matched_months', 'replacement_months',
              'fulfilled_months', 'fulfilment_duration')
    for row in rows:
        if 'duplicate_of' in row:
            primary = rows[row['duplicate_of']]
            row.update({field: deepcopy(primary[field]) for field in fields if field in primary})


def request_outcome_credit(row):
    if isinstance(row, str):  # Older edit baselines saved just the status.
        return int(row == 'met')
    if row['status'] == 'partially_met':
        return Fraction(row['fulfilled_months'], row['fulfilment_duration'])
    return int(row['status'] == 'met')


def reduced_request_credit_message(request):
    names = ' or '.join(row['request']['posting_request'] for row in request.get('alternatives', [request]))
    if request['status'] == 'partially_met':
        return f'The request for {names} would earn less credit.'
    return f'The request for {names} would no longer be met.'


def grouped_request_outcomes(rows):
    """Expose one outcome and marker per OR group; retain its original options."""
    if not any('alternative_group' in row for row in rows):
        return rows
    result = []
    for group in request_groups(rows):
        if len(group) == 1:
            result.append(group[0])
            continue
        best_credit = max(map(request_outcome_credit, group))
        best = [row for row in group if request_outcome_credit(row) == best_credit]
        representative = deepcopy(best[0])
        met = representative['status'] == 'met'
        representative['alternatives'] = [dict(deepcopy(row), selected=bool(best_credit) and row in best)
                                          for row in group]
        representative['matched_months'] = sorted({m for row in best for m in row.get('matched_months', [])})
        representative['replacement_months'] = [] if best_credit else sorted({m for row in group for m in row.get('replacement_months', [])})
        if not best_credit and len({row.get('reason') for row in group}) > 1:
            representative.update(reason='None of these alternatives was met in the selected schedule.',
                                  reason_code='alternatives_not_met')
        if met:
            representative.update(reason=None, reason_code=None)
        # Preserve capacity context for every option without repeating shared cells.
        capacity = {}
        for row in group:
            for cell in row.get('capacity', []):
                capacity[(cell['month'], cell['requirement_id'], cell['institution'], cell['label'])] = cell
        representative['capacity'] = list(capacity.values()) if not met else []
        result.append(representative)
    return result


def _maximum_request_credit(model, candidates, scale, name):
    if not candidates:
        return 0
    if len(candidates) == 1:
        return candidates[0]
    if model is None:
        return max(candidates)
    earned = model.new_int_var(0, scale, name)
    model.add_max_equality(earned, candidates)
    return earned


def _undated_group_credit(model, group, placements, value, credit_scale, name):
    candidates = []
    for placement in placements:
        credit = max(fulfilled * credit_scale // duration for fulfilled, duration in
                     (_placement_request_credit(placement, row) for row in group))
        if credit:
            candidates.append((credit, value(placement['variable'])))
    if candidates and all(credit == candidates[0][0] for credit, _ in candidates):
        return candidates[0][0] * _maximum_request_credit(model, [variable for _, variable in candidates], 1, name)
    return _maximum_request_credit(model, [credit * variable for credit, variable in candidates], credit_scale, name)


def _dated_option_credit(model, row, placements, value, credit_scale, *, track_months):
    credits_per_month = credit_scale // row['duration']
    if model is None:
        return credits_per_month * len({month for p in placements if value(p['variable'])
                                       for month in _dated_request_months(p, row)})
    if track_months:
        choices_by_month = {}
        for placement in placements:
            for month in _dated_request_months(placement, row):
                choices_by_month.setdefault(month, []).append(value(placement['variable']))
        covered = []
        for month, choices in choices_by_month.items():
            # Expose individual month bounds to the R5 balance search when
            # different routes can satisfy the same part of a request.
            flag = model.new_bool_var(f'request_covered_{month}')
            model.add(flag == sum(choices))
            covered.append(flag)
        return credits_per_month * sum(covered)
    # The block and route constraints allow at most one selected placement per
    # resident-month, so matching months can be summed directly.
    return credits_per_month * sum(len(months) * value(p['variable']) for p in placements
                                   if (months := _dated_request_months(p, row)))


def add_request_objective(model, outcomes, placements, value=lambda variable: variable, *, year=None):
    # Keep a common scale across the full model and every year projection.
    credit_scale = lcm(*(duration for rows in outcomes for row in rows
                         if row['status'] == 'evaluable'
                         for duration in ([row['duration']] if row.get('exact_period') else row.get('requested_durations', ()))))
    groups = []
    for i, rows in enumerate(outcomes):
        evaluable = [row for row in rows if row['status'] == 'evaluable' and 'duplicate_of' not in row]
        if not evaluable:
            continue
        resident_groups = request_groups(evaluable)
        penalties = []
        for n, group in enumerate(resident_groups):
            # Alternatives share one requirement. Filter only the penalties
            # so a resident's weight still uses their groups across all years.
            if year is not None and not group[0]['requirement_id'].startswith(year + '.'):
                continue
            name = f'request_{i}_{n}'
            undated = [row for row in group if not row.get('exact_period')]
            options = [_dated_option_credit(model, row, placements[i], value, credit_scale, track_months=year == 'r5')
                       for row in group if row.get('exact_period')]
            if undated:
                options.append(_undated_group_credit(model, undated, placements[i], value, credit_scale, name + '_undated'))
            earned = _maximum_request_credit(model, options, credit_scale, name)
            penalties.append(credit_scale - earned)
        groups.append((len(resident_groups), sum(penalties)))
    scale = lcm(*(count for count, _ in groups))
    return sum((scale // count) * score for count, score in groups)


def unmet_request_reason(person, request, placements, options, stages, *, edited=False):
    """Explain proven individual restrictions; do not infer global conflicts."""
    key = request['requirement_id']
    requirement = next(r for r in person['requirements'] if r['requirement_id'] == key)
    if not requirement['remaining_months'] and not any(placement_earns_request_credit(p, request) for p in placements):
        return 'requirement_completed', 'This requirement was already completed before the planning year.'
    requested = [o for o in options if (o['requirement_id'], o['institution'], o['label']) in request['option_keys']]
    if (key == 'r4.inpatient_psychiatry' and requested
            and all(o['institution'] == 'IMH' for o in requested)
            and completed_r1_inpatient_at_imh(person)):
        return 'r1_imh_exclusion', 'R1 Inpatient Psychiatry was completed at IMH. R4 Inpatient must be outside IMH.'
    if key.startswith('r5.'):
        # A started R5 block can coexist with a second block at another site.
        sites = {(posting, institution) for req, posting, institution, _
                 in history_continuations(person['months'], options) if req == key}
        choices = {(p['option']['posting'], p['option']['institution']) for p in placements
                   if p['option']['requirement_id'] == key}
        partial = next(iter(sites)) if len(sites) == 1 and choices == sites else None
    else:
        partial = partial_posting_identity(person, key)
    if partial and requested and all((o['posting'], o['institution']) != partial for o in requested):
        posting, institution = partial
        return 'partial_posting_continuation', f'This requirement must continue as {institution} {posting}, where it was started.'
    # Use the scheduler's actual placement choices, including history and LOA.
    possible = [p for p in placements if placement_earns_request_credit(p, request)]
    if not possible:
        window = request['period_months'] if request.get('exact_period') else request['starts']
        if all(not person['availability'][m]['available'] for m in window):
            reason = ('Recorded LOA covers the entire requested period.' if request.get('exact_period') else
                      'Recorded LOA prevents the posting from starting on any permitted date in the requested period.')
            return 'loa_start', reason
        matching = [p for p in placements if (p['option']['requirement_id'], p['option']['institution'], p['option']['label']) in request['option_keys']]
        starts = [p['months'][0] for p in matching if p['months']]
        if matching and (not starts or min(starts) > max(window)):
            return 'training_progression', 'Outstanding training and required block order prevent a start within the requested period.'
        return 'no_valid_placement', "No placement matches this request under the resident's remaining training and timing rules."
    if edited:
        return 'not_selected', 'This request was not met in the edited schedule.'
    stage = next((s for s in stages if s['priority'] == 'resident_requests'), None)
    if stage is None:
        unfinished = next((s['priority'] for s in stages
                           if s['priority'] != 'initial_feasibility' and s['status'] != 'optimal'), None)
        activity = {
            'capacity_overflow': 'reducing capacity overflow',
            'incoming_route_distribution': 'balancing incoming R1 routes',
            'monthly_medicine_neurology_ratio': 'balancing Medicine and Neurology by month',
        }.get(unfinished)
        when = f' while {activity},' if activity else ''
        return 'request_search_incomplete', (
            f'The search ended{when} before resident requests were prioritised. More search time may help.')
    if stage['status'] != 'optimal':
        return 'request_search_incomplete', (
            'The search ended before finding the best overall request allocation. More search time may help.')
    return 'not_selected', 'This request was not met in the selected schedule.'
