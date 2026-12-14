"""Peer grouping after higher-priority scores have been locked."""
from threading import Event
import unittest
from unittest.mock import patch

from ortools.sat.python import cp_model

from scheduler import DraftCancelled, DraftSearch, draft_schedule
from tests.test_r1_solver import STORE
from tests.test_r2_rules import r2_book
from tests.test_r3_rules import r3_book
from tests.test_requirement_ledger import resident


class SingletonSearchTests(unittest.TestCase):
    def clinic_draft(self, interruption):
        # Two residents attend each half-year. The 2:2 site allocation allows
        # pairs in both halves. The lone R2 resident has no possible peers.
        book = r3_book(5)
        book["annual_sheets"].pop()
        book["residents"][-1]["residency_year"] = "R2"
        book["postings"]["core"] = [o for o in book["postings"]["core"]
            if o["residency_year"] != "R3" or o["posting"] in {"TTSH Continuity Clinic", "KTPH Continuity Clinic"}]
        for i, person in enumerate(book["residents"][:4]):
            for month in person["postings"][6:] if i < 2 else person["postings"][:6]:
                month.update(status="loa", value="LOA")

        search, cancel = DraftSearch(), Event()
        full_model = None
        real_solve = cp_model.CpSolver.solve

        def solve(solver, model, callback):
            nonlocal full_model
            if search.priority == "initial_feasibility":
                full_model = model
            if search.priority == "singleton_months":
                if model is full_model or interruption == "no_solution":
                    return cp_model.UNKNOWN
                result = real_solve(solver, model, callback)
                if interruption == "finish":
                    search.finish.set()
                if interruption == "cancel":
                    cancel.set()
                return result
            if model is full_model:
                # Supply a valid but unpaired incumbent before peer grouping.
                model = model.clone()
                for i, variable in enumerate(model.proto.variables):
                    if variable.name in {"r3.continuity_clinic_0_0", "r3.continuity_clinic_1_1"}:
                        model.add(model.get_bool_var_from_proto_index(i) == 1)
            return real_solve(solver, model, callback)

        with patch.object(cp_model.CpSolver, "solve", new=solve):
            return draft_schedule(book, STORE, max_seconds=20, search=search, cancel=cancel)

    def test_clinic_pairs_survive_full_search_timeout(self):
        draft = self.clinic_draft("timeout")
        self.assertEqual(draft["status"], "feasible", draft["blockers"])
        self.assertEqual(draft["soft_results"]["singleton_months"], 12)
        self.assertEqual(len(draft["singletons"]), 12)
        self.assertTrue(all(item["requirement_id"].startswith("r2.") for item in draft["singletons"]))
        stage = draft["optimisation_stages"][-1]
        self.assertEqual((stage["status"], stage["score"]), ("feasible", 12))
        self.assertLess(stage["best_objective_bound"], 12)
        self.assertLessEqual(stage["best_score_time_seconds"], stage["wall_time_seconds"])

    def test_finish_keeps_the_improvement_and_cancel_discards_it(self):
        draft = self.clinic_draft("finish")
        self.assertTrue(draft["finished_early"])
        self.assertEqual(draft["soft_results"]["singleton_months"], 12)
        with self.assertRaises(DraftCancelled):
            self.clinic_draft("cancel")

    def test_interruption_without_a_peer_solution_keeps_prior_draft(self):
        draft = self.clinic_draft("no_solution")
        self.assertEqual(draft["soft_results"]["singleton_months"], 36)
        self.assertEqual(draft["optimisation_stages"][-1]["status"], "unknown")

    def test_full_search_can_reorder_two_started_blocks_together(self):
        # Both blocks must resume at their original sites before leave.
        # Fixing either block fixes both. The best 2:1 monthly split pairs
        # the two IMH residents for all four months.
        book = r2_book(3)
        for i, person in enumerate(book["residents"]):
            geri, child = ("IMH", "IMH") if i < 2 else ("CGH", "NUH")
            past = resident([("2027-05", f"{geri} Geriatric Psychiatry"),
                             ("2027-06", f"{child} Child & Adolescent Psychiatry")],
                            "R2", "Partial", person["source"]["row"])
            past.update(name=person["name"], mcr=person["mcr"])
            book["annual_sheets"].append({"residents": [past]})
            for month in person["postings"][4:]:
                month.update(status="loa", value="LOA")

        draft = draft_schedule(book, STORE, max_seconds=10)
        self.assertEqual(draft["status"], "optimal", draft["blockers"])
        self.assertEqual(draft["soft_results"]["singleton_months"], 4)
        self.assertEqual({s["institution"] for s in draft["singletons"]}, {"CGH", "NUH"})
