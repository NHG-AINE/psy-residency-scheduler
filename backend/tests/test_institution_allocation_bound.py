import unittest

from scheduler import draft_schedule
from tests.test_r1_solver import STORE
from tests.test_r5_combined import combined_book


def allocation_stage(result):
    return next(stage for stage in result["optimisation_stages"] if stage["priority"] == "inpatient_allocation")


class InstitutionAllocationTests(unittest.TestCase):
    def test_requested_split_elective_counts_one_visit_per_resident_and_site(self):
        book = combined_book()
        for row, (site, title) in enumerate((("CGH", "Community Psychiatry"), ("NUH", "Community Psychiatry"),
                                            ("IMH", "Rehabilitation Psychiatry")), start=910):
            book["postings"]["electives"].append({
                "residency_year": "R5", "institution": site, "elective": title,
                "remarks": [{"text": "(3 months- that can be paired with any other institution)"}],
                "source": {"sheet": "Postings", "row": row}})
        book["requests"] = [
            {"posting_request": "CGH Community Psychiatry (Elective)", "period": period,
             "matched_resident_source": book["residents"][0]["source"], "source": {"sheet": "Request", "row": row}}
            for row, period in enumerate(("Jul - Sep 2027", "Apr - Jun 2028"), start=2)
        ]

        result = draft_schedule(book, STORE, max_seconds=20)

        self.assertEqual(result["status"], "optimal", result["blockers"])
        person, = result["residents"]
        self.assertEqual([row["status"] for row in person["requests"]], ["met", "met"])
        self.assertEqual(sum(m["target"]["requirement_id"] == "r5.elective"
                             and m["target"]["institution"] == "CGH" for m in person["months"]), 6)
        detail = next(detail for detail in result["soft_results"]["site_allocations"]
                      if detail["posting"] == "Community Psychiatry")
        self.assertEqual(detail["counts"], {"CGH": 1, "NUH": 0})
        stage = allocation_stage(result)
        self.assertEqual(stage["score"], 1)
        self.assertEqual(stage["allocation_relaxation"]["lower_bound"], 1)
        self.assertTrue(stage["allocation_relaxation"]["verified"])

    def test_cluster_deadline_can_require_allocation_above_the_year_bound(self):
        book = combined_book()
        book["residents"][0]["residency_year"] = "R4,R5"
        book["annual_sheets"][-1]["residents"][0]["postings"] = book["annual_sheets"][-1]["residents"][0]["postings"][3:]
        for month in book["annual_sheets"][0]["residents"][0]["postings"]:
            if month["value"] == "IMH Inpatient Psychiatry":
                month["value"] = "TTSH Inpatient Psychiatry"
        book["postings"]["core"] = [
            o for o in book["postings"]["core"] if o["residency_year"] != "R4"
            or not o["posting"].endswith("Inpatient Psychiatry")
            or o["posting"] in {"IMH Inpatient Psychiatry", "NUH Inpatient Psychiatry"}
        ]

        result = draft_schedule(book, STORE, max_seconds=20)

        self.assertEqual(result["status"], "optimal", result["blockers"])
        person, = result["residents"]
        self.assertEqual(person["cluster_coverage"]["projected"]["missing"], [])
        self.assertEqual(sum(m["label"] == "NUH Inpatient Psychiatry" for m in person["months"]), 3)
        stage = allocation_stage(result)
        self.assertFalse(stage["allocation_relaxation"]["verified"])
        self.assertEqual(stage["score"], stage["allocation_relaxation"]["lower_bound"] + 2)
