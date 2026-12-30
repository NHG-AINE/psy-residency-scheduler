from io import BytesIO
import unittest

from openpyxl import load_workbook

from manual_schedule import review_manual_change
from scheduler import draft_schedule
from draft_edits import validate_draft_change
from workbook_export import export_workbook
from workbook_import import parse_workbook, prepare_year
from tests.schedule_fixtures import (
    COMBINED_LABEL,
    add_r5_history,
    combined_book,
    r1_book,
    r3_book,
    r4_book,
    r5_book,
    resident,
)
from tests.workbook_fixtures import structured_workbook_bytes


class ManualScheduleTests(unittest.TestCase):
    def test_manual_leave_and_restore_refresh_capacity_scores(self):
        workbook = r3_book(size=3)
        core = workbook["postings"]["core"]
        clinic = next(row for row in core if row["posting"] == "TTSH Continuity Clinic")
        clinic["max"] = 1
        workbook["postings"]["core"] = [row for row in core if row["residency_year"] != "R3"] + [clinic]
        draft = draft_schedule(workbook)
        first, second, _ = (row["source"] for row in workbook["residents"])
        change = {"start": "2027-07", "through": "2028-06"}
        edited = draft

        for source, action, overflow, rows in (
            (first, "loa", 12, 12),
            (second, "loa", 0, 0),
            (first, "restore", 12, 12),
            (second, "restore", 24, 12),
        ):
            with self.subTest(action=action, overflow=overflow):
                edited = review_manual_change(workbook, edited, {
                    **change, "resident": source, "action": action,
                })["draft"]
                self.assertEqual(len(edited["capacity_overflows"]), rows)
                self.assertEqual(edited["preference_scores"]["capacity_overflow"], overflow)
                self.assertEqual(edited["soft_results"]["capacity_overflow"], overflow)

        self.assertEqual(draft["preference_scores"]["capacity_overflow"], 24)
        self.assertEqual(draft["soft_results"]["capacity_overflow"], 24)
        for original, restored in zip(draft["residents"][:2], edited["residents"][:2]):
            self.assertEqual(restored["manual_baseline"], original["months"])

    def test_manual_site_transfer_matches_generated_edits_with_retained_occupancy(self):
        workbook = r5_book()
        cgh = next(option for option in workbook["postings"]["core"]
                   if option["residency_year"] == "R5" and option["posting"] == "CGH Geriatric Psychiatry")
        cgh["max"] = 0
        next(row for row in workbook["postings"]["electives"] if row["residency_year"] == "R5")["max"] = ""
        skipped = resident([(month["month"], "CGH Geriatric Psychiatry") for month in workbook["months"]],
                           "R5", "Planning", 100)
        skipped.update(name="Skipped Resident", mcr="M100")
        workbook["residents"].append(skipped)
        source = workbook["residents"][0]["source"]
        draft = draft_schedule(workbook)
        self.assertEqual([row["source"] for row in draft["skipped_residents"]], [skipped["source"]])
        months = draft["residents"][0]["months"]
        child = next(month["month"] for month in months if "Child & Adolescent Psychiatry" in month["label"])
        geri = [month["month"] for month in months if "Geriatric Psychiatry" in month["label"]]
        edited = validate_draft_change(workbook, draft, {
            "kind": "loa", "resident": source, "start": child, "from_month": child, "through": child,
        })["draft"]
        baseline = edited["edit_baseline"]
        self.assertEqual(edited["preference_scores"]["capacity_overflow"], 12)

        generated = validate_draft_change(workbook, edited, {
            "kind": "edit", "resident": source, "start": geri[0], "institution": "CGH",
            "posting": "Geriatric Psychiatry", "offering": cgh["source"],
        })["draft"]
        manual = review_manual_change(workbook, edited, {
            "resident": source, "start": geri[0], "through": geri[-1], "action": "posting", "offering": cgh["source"],
        })["draft"]

        for result in (generated, manual):
            self.assertEqual(result["edit_baseline"], baseline)
            self.assertEqual(result["preference_scores"]["capacity_overflow"], 15)
            self.assertEqual(result["soft_results"]["capacity_overflow"], 15)
            self.assertEqual({row["month"]: row["assigned"] for row in result["capacity_overflows"]},
                             {month["month"]: 2 if month["month"] in geri else 1 for month in workbook["months"]})

    def test_clearing_a_middle_month_of_a_dated_posting_keeps_credit_for_both_sides(self):
        workbook = r5_book()
        source = workbook['residents'][0]['source']
        workbook['requests'] = [{'matched_resident_source': source, 'posting_request': 'IMH Forensic Psychiatry (Elective)',
                                 'period': 'Jul - Dec 2027'}]
        draft = draft_schedule(workbook)
        result = review_manual_change(workbook, draft, {
            'resident': source, 'start': '2027-09', 'through': '2027-09', 'action': 'clear',
        })

        request, = result['draft']['residents'][0]['requests']
        self.assertEqual((request['status'], request['fulfilled_months'], request['fulfilment_duration']),
                         ('partially_met', 5, 6))
        self.assertEqual(request['matched_months'], ['2027-07', '2027-08', '2027-10', '2027-11', '2027-12'])

    def test_unrelated_edit_preserves_partial_credit_for_a_historical_r5_block(self):
        workbook = r5_book()
        label = 'IMH Geriatric Psychiatry'
        add_r5_history(workbook, [(f'2027-{month:02d}', label) for month in (3, 4, 5, 6)])
        source = workbook['residents'][0]['source']
        workbook['requests'] = [{'matched_resident_source': source, 'posting_request': label, 'period': None}]
        draft = draft_schedule(workbook)
        review = review_manual_change(workbook, draft, {
            'resident': source, 'start': '2028-06', 'through': '2028-06', 'action': 'clear',
        })
        for result in (draft, review['draft']):
            request, = result['residents'][0]['requests']
            self.assertEqual((request['status'], request['fulfilled_months'], request['fulfilment_duration']),
                             ('partially_met', 2, 6))

    def test_replaying_clear_keeps_the_posting_restored_in_a_gap(self):
        workbook = r1_book()
        row = workbook["residents"][0]
        first, middle, last = [month["month"] for month in row["postings"][:3]]
        for month in row["postings"][:3]:
            month.update(status="posting", value="TTSH General Medicine")

        replay = review_manual_change(workbook, None, {
            "resident": row["source"], "start": first, "through": last,
            "action": "clear", "clear_months": [first, last],
        })

        self.assertEqual(set(replay["changes"]), {first, last})
        months = {month["month"]: month for month in replay["draft"]["residents"][0]["months"]}
        self.assertEqual(months[middle]["label"], "TTSH General Medicine")
        self.assertEqual([months[date]["status"] for date in (first, middle, last)], ["blank", "posting", "blank"])

    def test_training_badge_rechecks_corrected_history(self):
        workbook = r4_book()
        history = workbook["annual_sheets"][-1]["residents"][0]["postings"]
        previous = history.pop()
        clinic = next(o for o in workbook["postings"]["core"] if o["posting"] == "TTSH Continuity Clinic")
        history.pop()
        draft = review_manual_change(workbook, None, {
            "resident": workbook["residents"][0]["source"], "start": "2027-07", "through": "2027-07",
            "action": "posting", "offering": clinic["source"],
        })["draft"]
        self.assertTrue(any("Continuity Clinic" in issue["message"] for issue in draft["edit_warnings"]))
        history.append(previous)
        refreshed = review_manual_change(workbook, draft, None)
        self.assertFalse(any("Continuity Clinic" in issue["message"] for issue in refreshed["issues"]))

    def test_manual_pairing_and_site_changes_warn_even_when_month_counts_match(self):
        workbook = r1_book()
        row = workbook["residents"][0]
        for month in row["postings"][:4]:
            month.update(status="posting", value="TTSH General Medicine")
        for book, label, start, end, expected in [
            (workbook, "SGH Neurology", "2027-11", "2027-12", "TTSH/NNI"),
            (r4_book(), "IMH Inpatient Psychiatry", "2027-07", "2027-09", "another institution"),
        ]:
            with self.subTest(label=label):
                site = next(o for o in book["postings"]["core"] if o["posting"] == label
                            and o["residency_year"] == book["residents"][0]["residency_year"])
                review = review_manual_change(book, None, {
                    "resident": book["residents"][0]["source"], "start": start, "through": end,
                    "action": "posting", "offering": site["source"],
                })
                self.assertTrue(any(expected in issue["message"] for issue in review["issues"]), review["issues"])

    def test_r5_elective_cannot_be_split_into_four_and_two_without_warning(self):
        book = r5_book()
        book["postings"]["electives"].append({"residency_year": "R5", "institution": "IMH", "elective": "Mood and Anxiety",
                                              "remarks": [], "source": {"sheet": "Postings", "row": 501}})
        row = book["residents"][0]
        for month in row["postings"][:4]:
            month.update(status="posting", value="IMH Forensic Psychiatry (Elective)")
        review = review_manual_change(book, None, {
            "resident": row["source"], "start": "2027-11", "through": "2027-12",
            "action": "posting", "offering": {"sheet": "Postings", "row": 501},
        })
        self.assertTrue(any("elective block length" in issue["message"] for issue in review["issues"]), review["issues"])

    def test_r5_combined_warning_reports_training_months_left_until_credit_is_awarded(self):
        workbook = combined_book()
        row = workbook["residents"][0]
        nuh = next(option for option in workbook["postings"]["core"] if option["posting"] == COMBINED_LABEL)
        cgh = {**nuh, "posting": "CGH Child and Geriatric Psychiatry", "source": {**nuh["source"], "row": nuh["source"]["row"] + 1}}
        workbook["postings"]["core"].append(cgh)
        for month in row["postings"][:6]:
            month.update(status="posting", value=COMBINED_LABEL)
        for month in row["postings"][6:12]:
            month.update(status="posting", value="IMH Forensic Psychiatry (Elective)")
        change = {"resident": row["source"], "start": "2027-11", "through": "2027-12", "action": "clear"}

        def training(issues):
            return [issue["message"] for issue in issues if issue["code"] == "incomplete_training"]

        partial = review_manual_change(workbook, None, change)
        warning = f"{COMBINED_LABEL}: 2 months left."
        self.assertEqual(training(partial["issues"]), [warning])
        self.assertEqual(training(partial["draft"]["edit_warnings"]), [warning])
        self.assertEqual(training(review_manual_change(workbook, partial["draft"], None)["issues"]), [warning])
        split = review_manual_change(workbook, partial["draft"], {**change, "action": "posting", "offering": cgh["source"]})
        self.assertEqual(training(split["issues"]), [warning + " All 6 months must be at one institution."])

        next_edit = review_manual_change(workbook, partial["draft"], {**change, "start": "2028-06", "through": "2028-06"})
        self.assertEqual(training(next_edit["issues"]), ["R5 Elective: 1 month left."])
        self.assertCountEqual(training(next_edit["draft"]["edit_warnings"]), [warning, "R5 Elective: 1 month left."])
        completion = review_manual_change(workbook, next_edit["draft"], {**change, "action": "posting", "offering": nuh["source"]})
        self.assertEqual(training(completion["issues"]), [])
        self.assertEqual(training(completion["draft"]["edit_warnings"]), ["R5 Elective: 1 month left."])

    def test_completing_r4_without_the_last_cluster_warns_on_an_uploaded_row(self):
        workbook = r4_book()
        row = workbook["residents"][0]
        for index, label in enumerate(["TTSH Inpatient Psychiatry", "IMH Forensic Psychiatry", "IMH Emergency Psychiatry"]):
            for month in row["postings"][index * 3:index * 3 + 3]:
                month.update(status="posting", value=label)
        liaison = next(o for o in workbook["postings"]["core"] if o["posting"] == "TTSH Consultation Liaison Psychiatry")
        result = review_manual_change(workbook, None, {
            "resident": row["source"], "start": "2028-04", "through": "2028-06",
            "action": "posting", "offering": liaison["source"],
        })
        self.assertTrue(any("NUHS exposure" in issue["message"] for issue in result["draft"]["edit_warnings"]))

    def test_leave_on_another_row_does_not_disable_r1_progression(self):
        workbook = r1_book(2)
        draft = draft_schedule(workbook)
        first, second = draft["residents"]
        edited = review_manual_change(workbook, draft, {
            "resident": first["source"], "start": "2027-07", "through": "2027-07", "action": "loa",
        })["draft"]
        review = validate_draft_change(workbook, edited, {
            "resident": second["source"], "kind": "insert", "start": "2028-01",
            "destination": "2027-07", "side": "before",
        })
        self.assertEqual(review["issues"][0]["code"], "hard_constraint")
        self.assertIsNone(review["draft"])

    def test_export_edit_on_skipped_row_preserves_unplanned_months(self):
        content = structured_workbook_bytes()
        workbook = parse_workbook(content)
        source = workbook["residents"][0]["source"]
        draft = {"status": "feasible", "cutoff": "2027-06", "residents": []}
        edited = review_manual_change(workbook, draft, {
            "resident": source, "start": "2027-07", "through": "2027-07", "action": "loa",
        })["draft"]
        output, _ = export_workbook(content, 2027, edited)
        original = load_workbook(BytesIO(content))[source["sheet"]]
        changed = load_workbook(BytesIO(output))[source["sheet"]]
        self.assertEqual(changed["G3"].value, "LOA")
        self.assertEqual([cell.value for cell in changed["H3:R3"][0]], [cell.value for cell in original["H3:R3"][0]])

    def test_range_leave_across_two_generated_blocks_rechecks_training_and_requests(self):
        workbook = r5_book()
        source = workbook["residents"][0]["source"]
        workbook["requests"] = [{"matched_resident_source": source, "posting_request": "CGH Geriatric Psychiatry",
                                 "period": "Jul - Sep 2027"}]
        draft = draft_schedule(workbook)
        original = draft["residents"][0]
        self.assertEqual(original["requests"][0]["status"], "met")
        result = review_manual_change(workbook, draft, {
            "resident": source, "start": "2027-09", "through": "2027-10", "action": "loa",
        })
        updated = result["draft"]["residents"][0]
        self.assertEqual(updated["months"][:2], original["months"][:2])
        self.assertEqual([m["status"] for m in updated["months"][2:4]], ["loa", "loa"])
        self.assertEqual([m["label"] for m in updated["months"][4:]], [m["label"] for m in original["months"][4:]])
        request = updated["requests"][0]
        self.assertEqual((request["status"], request["matched_months"]), ("partially_met", ["2027-07", "2027-08"]))
        self.assertEqual(request["replacement_months"], ["2027-09"])
        self.assertTrue(any(issue["code"] == "incomplete_training" for issue in result["issues"]))

    def test_review_preserves_an_undated_request_for_a_block_continuing_next_year(self):
        workbook = r3_book(complete_r2=False)
        source = workbook["residents"][0]["source"]
        workbook["residents"][0]["residency_year"] = "R2,R3"
        past = resident([(f"2026-{7 + i:02d}", label) for i, label in enumerate(
            ["IMH Geriatric Psychiatry"] * 3 + ["IMH Child & Adolescent Psychiatry"] * 3)], "R2", "History")
        past.update(name=workbook["residents"][0]["name"], mcr=workbook["residents"][0]["mcr"])
        workbook["annual_sheets"].append({"residents": [past]})
        workbook["requests"] = [{"matched_resident_source": source, "posting_request": "TTSH Continuity Clinic", "period": ""}]
        draft = draft_schedule(workbook)
        original = draft["residents"][0]
        self.assertEqual(original["requests"][0]["status"], "partially_met")
        self.assertEqual(original["carryforward"][0]["months"], 6)
        review = review_manual_change(workbook, draft, {
            "resident": source, "start": "2027-07", "through": "2027-07", "action": "clear",
        })
        request = review["draft"]["residents"][0]["requests"][0]
        self.assertEqual((request["status"], request["fulfilled_months"], request["fulfilment_duration"]), ("partially_met", 6, 12))

    def test_first_uploaded_edit_warns_only_about_capacity_it_worsens(self):
        workbook = r3_book(size=2)
        clinic = next(row for row in workbook["postings"]["core"] if row["posting"] == "TTSH Continuity Clinic")
        clinic["max"] = 1
        first, edited = workbook["residents"]
        for month in first["postings"][4:8] + edited["postings"][4:6]:
            month.update(status="posting", value=clinic["posting"])
        change = {
            "resident": edited["source"], "action": "posting", "offering": clinic["source"],
            "start": "2027-11", "through": "2028-02",
        }
        review = review_manual_change(workbook, None, change)
        capacity = [issue for issue in review["issues"] if issue["code"] == "capacity_overflow"]
        self.assertEqual(len(capacity), 1)
        self.assertIn("Jan–Feb 2028", capacity[0]["message"])
        self.assertEqual({cell["month"] for cell in capacity[0]["affected"]}, {"2028-01", "2028-02"})
        self.assertEqual({item["month"] for item in review["draft"]["capacity_overflows"]},
                         {"2027-11", "2027-12", "2028-01", "2028-02"})
        for key in ("preference_scores", "soft_results"):
            self.assertNotIn(key, review["draft"])
        repeated = review_manual_change(workbook, review["draft"], change)
        self.assertFalse([issue for issue in repeated["issues"] if issue["code"] == "capacity_overflow"])

    def test_uploaded_swap_preserves_leave_and_moves_the_middle_block(self):
        def decorate(workbook):
            sheet = workbook["Jul 2027 - Jun 2028"]
            sheet.unmerge_cells("H3:I3")
            for coord, label in zip("GHIJKLM", ["A", "LOA", "Middle", "LOA", "B", "B", "Unaffected"]):
                sheet[f"{coord}3"] = label

        workbook = parse_workbook(structured_workbook_bytes(decorate))
        source = workbook["residents"][0]["source"]
        result = review_manual_change(workbook, None, {
            "resident": source, "start": "2027-07", "through": "2027-07", "action": "swap",
            "other_start": "2027-11", "other_through": "2027-12",
        })
        self.assertEqual(result["positions"][:7], ["2027-11", "2027-08", "2027-12", "2027-10", "2027-09", "2027-07", "2028-01"])
        self.assertEqual([m["label"] for m in result["draft"]["residents"][0]["months"][:7]],
                         ["B", "LOA", "B", "LOA", "Middle", "A", "Unaffected"])
        self.assertNotIn("2027-08", result["changes"])

    def test_first_uploaded_insertion_keeps_leave_and_checks_the_moved_request_block(self):
        workbook = r5_book()
        row = workbook["residents"][0]
        labels = ["Rotation A", "Rotation A", "LOA", "CGH Geriatric Psychiatry", "CGH Geriatric Psychiatry",
                  "CGH Geriatric Psychiatry", "Rotation B", "Rotation B"]
        for month, label in zip(row["postings"], labels):
            month.update(status="loa" if label == "LOA" else "posting", value=label)
        workbook["requests"] = [{"matched_resident_source": row["source"], "posting_request": "CGH Geriatric Psychiatry",
                                 "period": "Oct - Dec 2027"}]
        result = review_manual_change(workbook, None, {
            "resident": row["source"], "start": "2027-07", "through": "2027-08", "action": "swap",
            "other_start": "2028-01", "other_through": "2028-02", "side": "before",
        })
        self.assertEqual(result["positions"][:8], ["2027-10", "2027-11", "2027-09", "2027-12", "2027-07", "2027-08", "2028-01", "2028-02"])
        updated = result["draft"]["residents"][0]
        self.assertEqual(updated["months"][2]["status"], "loa")
        self.assertEqual({m["block_start"] for m in updated["months"] if m["label"] == "CGH Geriatric Psychiatry"}, {"2027-07"})
        self.assertIn("resident_requests", [issue["code"] for issue in result["issues"]])

    def test_archived_and_current_corrections_export_to_new_workbook(self):
        content = structured_workbook_bytes()
        workbook = parse_workbook(content)
        older = prepare_year(workbook["annual_sheets"], workbook["requests"], workbook["postings"], 2026)
        source = older["residents"][0]["source"]
        date = older["months"][0]["month"]
        result = review_manual_change(older, None, {
            "resident": source, "start": date, "through": date, "action": "custom", "custom": "=1+2",
        })
        selected = workbook["residents"][0]["source"]
        current_date = workbook["months"][1]["month"]
        output, _ = export_workbook(content, 2027, None, corrections={
            source["sheet"]: {f"{source['row']}:{date}": result["changes"][date]},
            selected["sheet"]: {f"{selected['row']}:{current_date}": {"value": None}},
        })
        original = load_workbook(BytesIO(content))
        changed = load_workbook(BytesIO(output))
        coordinate = f'{older["months"][0]["source"]["column"]}{source["row"]}'
        corrected = changed[source["sheet"]][coordinate]
        self.assertEqual((corrected.value, corrected.data_type), ("=1+2", "s"))
        self.assertNotEqual(original[source["sheet"]][coordinate].value, corrected.value)
        self.assertIsNone(changed[selected["sheet"]]["H3"].value)
        self.assertEqual(changed[selected["sheet"]]["I3"].value, original[selected["sheet"]]["H3"].value)
