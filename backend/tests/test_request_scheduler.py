import unittest
from copy import deepcopy
from unittest.mock import patch

from ortools.sat.python import cp_model
from request_preferences import add_request_objective
from scheduler import _capacity_overflow_lower_bound, _solve_priorities, draft_schedule
from tests.schedule_fixtures import r2_book, r3_book, r5_book, resident


class RequestSchedulerTests(unittest.TestCase):
    def test_undated_elective_earns_credit_for_in_year_months_only(self):
        for available in (0, 1, 2, 3):
            with self.subTest(available=available):
                book = r5_book()
                resident = book['residents'][0]
                service = "Women's Emotional Health Service"
                book['postings']['electives'].append({
                    'residency_year': 'R5', 'institution': 'NUH', 'elective': service,
                    'max': None if available else '0',
                    'remarks': [{'text': '(3 months- that can be paired with any other institution)'}],
                    'source': {'sheet': 'Postings', 'row': 910},
                })
                for month in resident['postings'][6:12 - available]:
                    month.update(status='loa', value='LOA')
                book['requests'] = [
                    {'posting_request': label, 'period': period, 'matched_resident_source': resident['source']}
                    for label, period in (('IMH Geriatric Psychiatry', 'Jul - Sep 2027'),
                                          ('IMH Child & Adolescent Psychiatry', 'Oct - Dec 2027'),
                                          (f'NUH {service}', None))
                ]
                draft = draft_schedule(book, max_seconds=10)
                self.assertEqual(draft['status'], 'optimal', draft['blockers'])
                person, = draft['residents']
                outcome = person['requests'][2]
                self.assertEqual(outcome['status'], ('not_met', 'partially_met', 'partially_met', 'met')[available])
                if available:
                    self.assertEqual(outcome['matched_months'], [f'2028-{m:02d}' for m in range(7 - available, 7)])
                    self.assertEqual(outcome['fulfilled_months'], available)
                    self.assertEqual(outcome['fulfilment_duration'], 3)
                    if available < 3:
                        self.assertIn((f'NUH {service}', 3 - available),
                                      [(p['label'], p['months']) for p in person['carryforward']])
                self.assertEqual(draft['preference_scores']['resident_requests'], 3 - available)

    def test_capacity_conflict_prefers_two_months_of_an_undated_request_over_one(self):
        book = r2_book(2)
        book['postings']['electives'][0]['max'] = 1
        book['requests'] = []
        for person, available in zip(book['residents'], (1, 2)):
            for month in person['postings'][:-available]:
                month.update(status='loa', value='LOA')
            book['requests'].append({'posting_request': 'IMH ANDS (Elective)', 'period': None,
                                     'matched_resident_source': person['source']})

        draft = draft_schedule(book, max_seconds=10)
        self.assertEqual(draft['status'], 'optimal', draft['blockers'])
        first, second = [person['requests'][0] for person in draft['residents']]
        self.assertEqual(first['status'], 'not_met')
        self.assertEqual((second['status'], second['fulfilled_months'], second['fulfilment_duration']), ('partially_met', 2, 3))

    def test_partial_alternative_is_selected_when_it_earns_the_most_credit(self):
        book = r2_book()
        person, = book['residents']
        for month in person['postings'][:-2]:
            month.update(status='loa', value='LOA')
        book['postings']['electives'][0]['max'] = 0
        book['requests'] = [
            {'posting_request': f'IMH {label} (Elective)', 'period': None, 'matched_resident_source': person['source']}
            for label in ('ANDS', 'Addiction Medicine')
        ]

        draft = draft_schedule(book, max_seconds=10)
        self.assertEqual(draft['status'], 'optimal', draft['blockers'])
        group, = draft['residents'][0]['requests']
        self.assertEqual(group['status'], 'partially_met')
        self.assertEqual([row['selected'] for row in group['alternatives']], [False, True])

    def test_alternative_requests_score_once_and_respect_capacity_and_dates(self):
        for selected in ('ANDS', 'Addiction Medicine', 'Other'):
            with self.subTest(selected=selected):
                book = r2_book()
                options = book['postings']['electives']
                options.append({**options[0], 'elective': 'Other',
                                'source': {'sheet': 'Postings', 'row': 102}})
                for option in options:
                    option['max'] = 1 if option['elective'] == selected else 0
                source = book['residents'][0]['source']
                book['requests'] = [
                    {'posting_request': f'IMH {label} (Elective)', 'period': period,
                     'matched_resident_source': source, 'source': {'sheet': 'Requests', 'row': i + 2}}
                    for i, (label, period) in enumerate((('ANDS', 'Jan - Mar 2028'),
                                                       ('Addiction Medicine', 'Apr - Jun 2028')))]
                book['requests'].append(deepcopy(book['requests'][0]))
                book['requests'].append({**book['requests'][0], 'posting_request': 'Unknown service'})
                draft = draft_schedule(book)
                self.assertEqual(draft['status'], 'optimal', draft['blockers'])
                group, pending = draft['residents'][0]['requests']
                met = selected != 'Other'
                self.assertEqual(group['status'], 'met' if met else 'not_met')
                self.assertEqual(len(group['alternatives']), 2)
                self.assertEqual(pending['status'], 'pending')
                stage = next(s for s in draft['optimisation_stages'] if s['priority'] == 'resident_requests')
                self.assertEqual(stage['score'], 0 if met else 3)
                self.assertEqual(draft['soft_results']['capacity_overflow'], 0)
                if met:
                    expected = [f'2028-{m:02d}' for m in ((1, 2, 3) if selected == 'ANDS' else (4, 5, 6))]
                    self.assertEqual(group['matched_months'], expected)
                    self.assertEqual(group['replacement_months'], [])
                    self.assertIsNone(group['reason'])
                else:
                    self.assertEqual(group['matched_months'], [])
                    self.assertTrue(group['reason'])

    def test_capacity_bound_is_computed_once_per_solved_draft(self):
        book = r2_book()
        book['requests'] = [
            {'posting_request': 'IMH ANDS (Elective)', 'period': 'Jul - Sep 2027',
             'source': {'sheet': 'Request', 'row': row},
             'matched_resident_source': book['residents'][0]['source']}
            for row in (2, 3)
        ]
        with patch('scheduler.SOLVER_WORKERS', 1), patch(
                'scheduler._capacity_overflow_lower_bound', wraps=_capacity_overflow_lower_bound) as bound:
            self.assertEqual(draft_schedule(book, max_seconds=0)['status'], 'unknown')
            bound.assert_not_called()
            result = draft_schedule(book, max_seconds=20)
            bound.assert_called_once()
        self.assertEqual(result['status'], 'optimal', result['blockers'])
        self.assertEqual(result['capacity_overflow_lower_bound'], 0)
        self.assertEqual([(r['status'], r.get('duplicate_of')) for r in result['residents'][0]['requests']],
                         [('met', None), ('met', 0)])

    def test_early_mixed_year_fallback_reports_unbuilt_preferences_and_extends_to_full_model(self):
        book = r5_book()
        for month in book["annual_sheets"][-1]["residents"][0]["postings"][-2:]:
            month.update(status="loa", value="LOA")
        person = book["residents"][0]
        person["residency_year"] = "R4,R5"
        person["postings"][0].update(status="loa", value="LOA")
        next(o for o in book["postings"]["core"] if o["residency_year"] == "R4" and o["posting"] == "IMH Forensic Psychiatry")["max"] = 0
        request = {"posting_request": "NUH Geriatric Psychiatry", "period": None,
                   "matched_resident_source": person["source"], "source": {"sheet": "Request", "row": 2}}
        book["requests"] = [request, dict(request, source={"sheet": "Request", "row": 3})]
        before = deepcopy(book)
        real_solve = cp_model.CpSolver.solve
        full_scores = {}
        def priorities(model, objectives, variables, max_seconds, cancel=None, **kwargs):
            self.assertTrue(all(v.name.startswith(("resident_", "r1.", "r2.", "r3.", "r4.", "r5.", "r5_route_"))
                                for v in model.proto.variables))
            self.assertFalse(any(c.has_lin_max() for c in model.proto.constraints))
            calls = []
            def solve(solver, current, callback):
                calls.append(1)
                return real_solve(solver, current, callback) if len(calls) == 1 else cp_model.UNKNOWN
            with patch("scheduler.cp_model.CpSolver.solve", new=solve):
                result = _solve_priorities(model, objectives, variables, max_seconds, cancel, **kwargs)
            fallback = result[0]
            self.assertIsNotNone(fallback)
            # Every hard-only fallback must extend to the original preference
            # equations; new auxiliaries must not alter its assignment choices.
            expressions = [(name, objective() if callable(objective) else objective) for name, objective in objectives]
            fixed = model.clone()
            for variable in variables:
                fixed.add(variable == fallback.value(variable))
            complete = cp_model.CpSolver()
            self.assertIn(complete.solve(fixed), (cp_model.OPTIMAL, cp_model.FEASIBLE))
            full_scores.update((name, complete.value(expression)) for name, expression in expressions)
            self.assertEqual(kwargs["score_values"](fallback), tuple(full_scores[name] for name, _ in objectives))
            return result
        with patch("scheduler._solve_priorities", side_effect=priorities):
            result = draft_schedule(book, max_seconds=10)
        self.assertEqual(result["status"], "feasible")
        self.assertEqual([s["priority"] for s in result["optimisation_stages"]], ["initial_feasibility", "capacity_overflow"])
        planned = result["residents"][0]
        self.assertEqual(planned["months"][0]["status"], "loa")
        self.assertEqual([m["label"] for m in planned["months"][1:3]], ["IMH Forensic Psychiatry"] * 2)
        self.assertTrue(all(m["target"]["residency_year"] == "R5" for m in planned["months"][3:]))
        self.assertEqual(sum(c["months"] for c in planned["carryforward"]), 3)
        matches = any(m["label"] == "NUH Geriatric Psychiatry" for m in planned["months"])
        self.assertEqual([row["status"] for row in planned["requests"]], ["met" if matches else "not_met"] * 2)
        self.assertTrue(all("_flag" not in row for row in planned["requests"]))
        for field, priority in (("capacity_overflow", "capacity_overflow"), ("posting_balance", "posting_balance"),
                                ("ratio_deviation", "monthly_medicine_neurology_ratio")):
            self.assertEqual(result["soft_results"][field], full_scores[priority])
        self.assertEqual(book, before)

    def test_equal_resident_weight_and_capacity(self):
        model = cp_model.CpModel()
        variables = [model.new_bool_var(f'p{i}') for i in range(3)]
        model.add(sum(variables) <= 1)
        option = {'requirement_id': 'x', 'institution': 'IMH', 'label': 'IMH X'}
        def row():
            return {'status': 'evaluable', 'option_keys': [('x', 'IMH', 'IMH X')], 'duration': 3, 'starts': [0]}
        outcomes = [[row(), row()], [row()]]
        placements = [[{'variable': variables[0], 'option': option, 'months': [0, 1, 2], 'remaining': 0},
                       {'variable': variables[1], 'option': option, 'months': [0, 1, 2], 'remaining': 0}],
                      [{'variable': variables[2], 'option': option, 'months': [0, 1, 2], 'remaining': 0}]]
        # Separate requirements in real placements cannot both be selected for one request.
        outcomes[0][0]['option_keys'] = [('a', 'IMH', 'IMH X')]
        placements[0][0]['option'] = dict(option, requirement_id='a')
        outcomes[0][1]['option_keys'] = [('b', 'IMH', 'IMH X')]
        placements[0][1]['option'] = dict(option, requirement_id='b')
        objective = add_request_objective(model, outcomes, placements)
        solver, status, stages, _ = _solve_priorities(model, [('requests', objective), ('later', variables[2])], variables, 5)
        self.assertEqual(status, 'optimal')
        self.assertEqual(solver.value(variables[2]), 1)
        self.assertEqual(stages[0]['score'], 2)


    def test_actual_draft_respects_request_and_hard_constraints(self):
        for scenario in ('met', 'capacity', 'occupied', 'loa', 'mixed', 'pending'):
            with self.subTest(scenario=scenario):
                book = r2_book(mixed=scenario == 'mixed')
                source = book['residents'][0]['source']
                book['requests'] = [{'posting_request': 'IMH ANDS (Elective)' if scenario != 'pending' else 'Unknown posting',
                                     'period': 'Jul - Sep 2027', 'source': {'sheet': 'Request', 'row': 2},
                                     'matched_resident_source': source}]
                if scenario in ('capacity', 'occupied'):
                    book['postings']['electives'][0]['max'] = 0 if scenario == 'capacity' else 1
                    book['postings']['electives'][1]['max'] = 6
                if scenario == 'occupied':
                    outside = resident([('2027-07', 'IMH ANDS'), ('2027-10', 'IMH ANDS')], 'R5', 'Planning', 100)
                    book['residents'].append(outside)
                if scenario == 'loa':
                    book['residents'][0]['postings'][0].update(status='loa', value='LOA')
                result = draft_schedule(book, max_seconds=20)
                self.assertIn(result['status'], {'optimal', 'feasible'}, result['blockers'])
                expected = {'met': 'met', 'pending': 'pending', 'loa': 'partially_met'}.get(scenario, 'not_met')
                outcome = result['residents'][0]['requests'][0]
                self.assertEqual(outcome['status'], expected)
                if scenario == 'loa':
                    self.assertEqual((outcome['fulfilled_months'], outcome['fulfilment_duration']), (2, 3))
                    self.assertEqual(outcome['matched_months'], ['2027-08', '2027-09'])
                    self.assertEqual(result['preference_scores']['resident_requests'], 1)
                if scenario in ('capacity', 'occupied', 'mixed'):
                    self.assertEqual(outcome['reason_code'], {'capacity': 'not_selected', 'occupied': 'not_selected',
                                     'mixed': 'training_progression'}[scenario])
                elif scenario in ('met', 'loa'):
                    self.assertIsNone(outcome['reason'])
                else:
                    self.assertEqual(outcome['reason'], 'No unique eligible catalogue posting')
                if scenario == 'capacity':
                    capacity_stage = next(s for s in result['optimisation_stages'] if s['priority'] == 'capacity_overflow')
                    self.assertEqual((capacity_stage['status'], capacity_stage['score']), ('optimal', 0))
                    self.assertEqual(result['soft_results']['capacity_overflow'], 0)
                if scenario in ('capacity', 'occupied'):
                    self.assertEqual(outcome['reason'], 'This request was not met in the selected schedule.')
                    expected_counts = [(0, 0)] * 3 if scenario == 'capacity' else [(1, 1), (0, 1), (0, 1)]
                    self.assertEqual([(r['month'], r['requirement_id'], r['label'], r['institution'], r['assigned'], r['max'])
                                      for r in outcome['capacity']],
                                     [(f'2027-{month:02d}', 'r2.elective', 'IMH ANDS', 'IMH', assigned, maximum)
                                      for month, (assigned, maximum) in enumerate(expected_counts, 7)])
                    if scenario == 'occupied':
                        self.assertEqual([r['source'] for r in result['skipped_residents']], [outside['source']])
                else:
                    self.assertNotIn('capacity', outcome)
                priorities = result['soft_priority']
                if scenario == 'pending':
                    self.assertNotIn('resident_requests', priorities)
                else:
                    self.assertEqual(priorities.index('resident_requests'), 3)
                    stage = next(stage for stage in result['optimisation_stages'] if stage['priority'] == 'resident_requests')
                    self.assertEqual(stage['score'], {'met': 0, 'loa': 1}.get(scenario, 3))

    def test_mixed_year_clinic_start_earns_credit_only_for_scheduled_training_months(self):
        for scenario in ('blank', 'explicit', 'loa', 'wrong_start', 'wrong_institution'):
            with self.subTest(scenario=scenario):
                book = r3_book(complete_r2=False)
                person = book['residents'][0]
                person['residency_year'] = 'R2,R3'
                past = resident([(f'2026-{7+i:02d}', label) for i, label in enumerate(
                    ['IMH Geriatric Psychiatry'] * 3 + ['IMH Child & Adolescent Psychiatry'] * 3)],
                    'R2', 'R2 history', person['source']['row'])
                past.update(name=person['name'], mcr=person['mcr'])
                book['annual_sheets'].append({'residents': [past]})
                period = 'Jul - Dec 2027' if scenario == 'wrong_start' else 'Jan - June 2028' if scenario == 'explicit' else None
                book['requests'] = [{'posting_request': 'NTFGH Continuity Clinic', 'period': period,
                    'source': {'sheet': 'Request', 'row': 2}, 'matched_resident_source': person['source']}]
                if scenario == 'loa':
                    person['postings'][7].update(status='loa', value='LOA')
                if scenario == 'wrong_institution':
                    next(o for o in book['postings']['core'] if o['posting'] == 'NTFGH Continuity Clinic')['max'] = 0
                original = deepcopy(book)
                result = draft_schedule(book, max_seconds=20)
                self.assertIn(result['status'], {'optimal', 'feasible'}, result['blockers'])
                planned = result['residents'][0]
                outcome = planned['requests'][0]
                met = scenario in ('blank', 'loa')
                self.assertEqual(outcome['status'], 'partially_met' if met else 'not_met')
                stage = next((s for s in result['optimisation_stages'] if s['priority'] == 'resident_requests'), None)
                if scenario in ('explicit', 'wrong_start'):
                    self.assertEqual(outcome['reason_code'], 'duration_mismatch')
                    self.assertIsNone(stage)
                else:
                    self.assertEqual(stage['score'], {'blank': 6, 'loa': 7, 'wrong_institution': 12}[scenario])
                clinic = [m for m in planned['months'] if (m.get('target') or {}).get('requirement_id') == 'r3.continuity_clinic']
                self.assertEqual(clinic[0]['month'], '2028-01')
                self.assertEqual(sum(c['months'] for c in planned['carryforward']), 7 if scenario == 'loa' else 6)
                self.assertEqual(outcome['matched_months'], [m['month'] for m in clinic] if met else [])
                if met:
                    self.assertEqual((outcome['fulfilled_months'], outcome['fulfilment_duration']), (len(clinic), 12))
                    self.assertTrue(all(m['label'] == 'NTFGH Continuity Clinic' for m in clinic))
                    self.assertEqual(outcome['replacement_months'], [])
                if scenario == 'loa':
                    self.assertEqual(planned['months'][7]['status'], 'loa')
                    self.assertNotIn('2028-02', outcome['matched_months'])
                self.assertEqual(book, original)


    def test_short_request_window_still_marks_the_overlapping_assigned_elective(self):
        book = r5_book()
        book['postings']['electives'][-1]['remarks'] = [{'text': '(all required 6 months duration)'}]
        source = book['residents'][0]['source']
        book['requests'] = [
            {'posting_request': label, 'period': period, 'matched_resident_source': source,
             'source': {'sheet': 'Request', 'row': index + 2}}
            for index, (label, period) in enumerate([
                ('IMH Geriatric Psychiatry', 'Jul - Sep 2027'),
                ('IMH Child & Adolescent Psychiatry', 'Oct - Dec 2027'),
                ('IMH Forensic Psychiatry (Elective)', 'Jan - Mar 2028'),
            ])]
        result = draft_schedule(book, max_seconds=20)
        outcomes = result['residents'][0]['requests']
        self.assertEqual([o['status'] for o in outcomes], ['met', 'met', 'not_met'])
        elective = outcomes[-1]
        self.assertEqual(elective['reason_code'], 'duration_mismatch')
        self.assertEqual(elective['reason'], 'R5 Elective allows 6 months. The requested period is 3 months.')
        self.assertEqual(elective['requested_months'], 3)
        self.assertEqual(elective['matched_months'], [])
        self.assertEqual(elective['replacement_months'], [f'2028-{m:02d}' for m in range(1, 7)])


    def test_r5_two_requested_electives_are_distinct_three_month_blocks(self):
        canonical = "Adult Neurodevelopmental Disorders Service (ANDS)"
        book = r5_book()
        for index, service in enumerate((canonical, "General Psychiatry")):
            book["postings"]["electives"].append({"residency_year": "R5", "institution": "IMH",
                "elective": service, "remarks": ([{"text": "(Team-based continuity of care)"}] if service == "General Psychiatry" else []),
                "max": "1", "source": {"sheet": "Postings", "row": 910 + index}})
        source = book["residents"][0]["source"]
        book["requests"] = [{"posting_request": label, "period": period, "matched_resident_source": source}
                            for label, period in (("IMH Geriatric Psychiatry", "Jul - Sep 2027"),
                                                  ("IMH Child & Adolescent Psychiatry", "Oct - Dec 2027"),
                                                  ("IMH " + canonical + " (Elective)", "Jan - Mar 2028"),
                                                  ("IMH General Psychiatry (East)", "Apr - Jun 2028"))]
        book["requests"].append(deepcopy(book["requests"][2]))
        before = deepcopy(book)
        result = draft_schedule(book, max_seconds=20)
        self.assertIn(result["status"], {"optimal", "feasible"}, result)
        outcomes = result["residents"][0]["requests"]
        self.assertEqual([o["status"] for o in outcomes], ["met"] * 5)
        self.assertEqual(outcomes[-1]["duplicate_of"], 2)
        self.assertEqual((outcomes[2]["requested_months"], outcomes[2]["starts"]), (3, [6]))
        self.assertEqual(outcomes[2]["matched_months"], [f"2028-{m:02d}" for m in (1, 2, 3)])
        self.assertEqual(outcomes[3]["matched_months"], [f"2028-{m:02d}" for m in (4, 5, 6)])
        months = result["residents"][0]["months"]
        self.assertEqual([m["label"] for m in months[6:9]], ["IMH " + canonical] * 3)
        self.assertEqual([m["label"] for m in months[9:]], ["IMH General Psychiatry"] * 3)
        self.assertEqual(sum(m["target"]["requirement_id"] == "r5.elective" for m in months), 6)
        self.assertEqual(next(s["score"] for s in result["optimisation_stages"] if s["priority"] == "resident_requests"), 0)
        stage = next(s for s in result["optimisation_stages"] if s["priority"] == "posting_balance")
        # Each core month costs three and each elective month costs two.
        self.assertEqual(stage["score"], 30)
        self.assertEqual(stage["posting_relaxation"]["block_lower_bound"], 30)
        self.assertEqual(book, before)
        # One three-month request also permits a free choice of the remaining block.
        single = deepcopy(before)
        single["requests"] = single["requests"][:3]
        single_result = draft_schedule(single, max_seconds=10)
        self.assertIn(single_result["status"], {"optimal", "feasible"}, single_result)
        person = single_result["residents"][0]
        self.assertEqual(person["requests"][2]["status"], "met")
        self.assertEqual(person["requests"][2]["matched_months"], [f"2028-{m:02d}" for m in (1, 2, 3)])
        self.assertEqual(sum(m["target"]["requirement_id"] == "r5.elective" for m in person["months"]), 6)
        # Requested elective preferences still cannot bypass capacity.
        book["postings"]["electives"][-1]["max"] = "0"
        result = draft_schedule(book, max_seconds=10)
        self.assertEqual(result["residents"][0]["requests"][3]["status"], "not_met")
        self.assertEqual(result["residents"][0]["requests"][3]["reason_code"], "not_selected")

    def test_blank_request_allows_catalogue_lengths_and_explicit_continuation_counts_remaining_months(self):
        from request_preferences import resolve_requests, placement_earns_request_credit
        source = {"sheet": "Planning", "row": 3}
        person = {"source": source, "months": [], "recorded_years": ["r5"],
                  "requirements": [{"requirement_id": "r5.elective", "requirement_year": "R5",
                                    "required_months": 6, "expected_months": 0, "remaining_months": 6}]}
        option = {"valid": True, "category": "elective", "residency_year": "R5", "requirement_id": "r5.elective",
                  "posting": "A", "institution": "IMH", "label": "IMH A", "remarks": []}
        months = [{"month": f"2027-{m:02d}"} for m in range(7, 13)]
        request = {"posting_request": "IMH A", "period": None, "matched_resident_source": source}
        first, duplicate = resolve_requests(person, [request, request], [option], months)
        self.assertEqual(first["requested_months"], 6)
        self.assertEqual(duplicate["duplicate_of"], 0)
        three = {"option": option, "months": [0, 1, 2], "remaining": 0, "block_duration": 3}
        self.assertTrue(placement_earns_request_credit(three, first))
        self.assertEqual(first["requested_durations"], [3, 6])
        self.assertTrue(placement_earns_request_credit({**three, "remaining": 3, "block_duration": 6}, first))
        narrow, invalid = resolve_requests(person, [dict(request, period="Jul - Sep 2027"),
                                                   dict(request, period="Jul - Oct 2027")], [option], months)
        self.assertEqual(invalid["reason_code"], "duration_mismatch")
        self.assertTrue(placement_earns_request_credit(three, narrow))
        self.assertTrue(placement_earns_request_credit({**three, "months": [0, 1, 3]}, narrow))
        self.assertTrue(placement_earns_request_credit({**three, "remaining": 3, "block_duration": 6}, narrow))

        option["allowed_block_lengths"] = [6]
        person["months"] = [{"month": f"2027-{m:02d}", "status": "expected", "requirement_id": "r5.elective",
                             "posting": "A", "institution": "IMH"} for m in (4, 5, 6)]
        continuation, = resolve_requests(person, [dict(request, period="Jul - Sep 2027")], [option], months)
        self.assertTrue(placement_earns_request_credit({**three, "block_duration": 6}, continuation))
        self.assertFalse(continuation["fresh_duration"])

    def test_same_site_allocation_counts_a_visit_equally_for_six_or_three_plus_three(self):
        from rules import r5_rules
        original = r5_rules.prepare_routes
        scores = []
        for split in (False, True):
            book = r5_book()
            book["postings"]["electives"].append({**book["postings"]["electives"][-1],
                "institution": "TTSH", "source": {"sheet": "Postings", "row": 920}})
            source = book["residents"][0]["source"]
            pairs = [("IMH Geriatric Psychiatry", "Jul - Sep 2027"),
                     ("IMH Child & Adolescent Psychiatry", "Oct - Dec 2027"),
                     ("TTSH Forensic Psychiatry", "Jan - Jun 2028")]
            if split:
                book["postings"]["electives"][-2]["max"] = 0
                pairs.append(("IMH Forensic Psychiatry (Elective)", "Jan - Mar 2028"))
            book["requests"] = [{"posting_request": label, "period": period, "matched_resident_source": source}
                                for label, period in pairs]
            def selected_routes(*args, **kwargs):
                return [route for route in original(*args, **kwargs)
                        if sum(r["requirement_id"] == "r5.elective" for r, _, _ in route) == (2 if split else 1)]
            with patch.object(r5_rules, "prepare_routes", side_effect=selected_routes):
                result = draft_schedule(book, max_seconds=10)
            self.assertIn(result["status"], {"optimal", "feasible"}, result)
            self.assertTrue(all(o["status"] == "met" for o in result["residents"][0]["requests"]))
            if split:
                group = result["residents"][0]["requests"][-1]
                six_month_request = next(o for o in group["alternatives"] if o["requested_months"] == 6)
                self.assertEqual((six_month_request["status"], six_month_request["fulfilled_months"]), ("met", 6))
                self.assertTrue(six_month_request["selected"])
            self.assertEqual([m["label"] for m in result["residents"][0]["months"][6:]], ["TTSH Forensic Psychiatry"] * 6)
            scores.append(result["soft_results"]["r5_allocation_deviation"])
        self.assertEqual(scores, [2, 2])
