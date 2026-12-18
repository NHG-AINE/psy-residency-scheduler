import os
import runpy
import unittest
from unittest.mock import patch


class SolverWorkerTests(unittest.TestCase):
    def test_search_workers_at_startup(self):
        for value, expected in ((None, 0), ("0", 0), ("1", 1), ("8", 8), ("32", 32),
                                ("33", 0), ("-1", 0), ("invalid", 0)):
            with self.subTest(value=value), patch.dict(os.environ):
                if value is None:
                    os.environ.pop("SOLVER_WORKERS", None)
                else:
                    os.environ["SOLVER_WORKERS"] = value
                solver = runpy.run_module("scheduler")["_search_solver"](1)
                self.assertEqual(solver.parameters.num_search_workers, expected)
