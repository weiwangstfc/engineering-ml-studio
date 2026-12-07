#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 UK Research and Innovation (UKRI)
"""B6: notebooks exported from Project mode run, and agree with the app.

The notebooks in tests/fixtures/notebook-export/ are built by the app itself (tests/notebook-export.spec.js,
which also checks that a fresh export still matches them). Here each is executed top to bottom, offline, in
the folder of the example CSV it was trained on, and the notebook's own comparison with the app — its
``EMS_AGREEMENT {...}`` line — is checked:

* acceptance (i): every notebook runs top to bottom;
* acceptance (ii): the split rows are identical, and for the closed-form models (linear, polynomial, ridge)
  the preparation values, coefficients and every metric agree with the app to 1e-6 relative;
* acceptance (iv): the export reads the CSV unless the data were embedded by choice; the embedded variant
  runs in an empty folder.

It also checks that a notebook refuses a CSV whose contents differ from the one the model was trained on.
Skipped if the notebook stack (nbclient, nbformat, ipykernel) or pandas/scikit-learn/scipy are missing.

    python3 -m unittest tests.test_notebook_export     # from the repo root
"""

import glob
import json
import os
import re
import shutil
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.normpath(os.path.join(HERE, ".."))
FIXTURES = os.path.join(HERE, "fixtures", "notebook-export")
EXAMPLES = os.path.join(ROOT, "examples")
DATA = os.path.join(FIXTURES, "data")
TOLERANCE = 1e-6

_MISSING = []
try:
    import nbformat
    from nbclient import NotebookClient
    from nbclient.exceptions import CellExecutionError
except Exception as exc:  # pragma: no cover - environment dependent
    _MISSING.append(f"notebook tooling ({exc})")
for _mod in ("pandas", "sklearn", "scipy", "numpy"):
    try:
        __import__(_mod)
    except Exception:  # pragma: no cover - environment dependent
        _MISSING.append(_mod)


def stream_text(nb):
    return "".join(
        out.get("text", "")
        for cell in nb.cells if cell.get("cell_type") == "code"
        for out in cell.get("outputs", []) if out.get("output_type") == "stream"
    )


def execute(nb, folder):
    NotebookClient(nb, timeout=600, kernel_name="python3", resources={"metadata": {"path": folder}}).execute()
    return nb


def agreement_of(nb):
    match = re.search(r"EMS_AGREEMENT (\{.*\})", stream_text(nb))
    if not match:
        raise AssertionError("the notebook printed no EMS_AGREEMENT line")
    return json.loads(match.group(1))


def fixture_paths():
    return sorted(glob.glob(os.path.join(FIXTURES, "*.ipynb")))


@unittest.skipIf(_MISSING, "notebook export deps missing: " + ", ".join(_MISSING))
class ExportedNotebookTests(unittest.TestCase):
    results = {}

    @classmethod
    def setUpClass(cls):
        paths = fixture_paths()
        if not paths:
            raise AssertionError(f"no fixtures in {FIXTURES}")
        for path in paths:
            name = os.path.basename(path)
            nb = nbformat.read(path, as_version=4)
            embedded = nb.metadata.get("engineering_ml_studio", {}).get("dataEmbedded")
            # The embedded variant must not need the CSV: run it in an empty folder.
            source = "".join("".join(c.source) for c in nb.cells)
            csv_name = re.search(r'CSV_PATH = Path\("([^"]+)"\)', source).group(1)
            # Example data live in examples/; data made for a test, in the fixtures' data/ folder.
            data_folder = DATA if os.path.exists(os.path.join(DATA, csv_name)) else EXAMPLES
            folder = tempfile.mkdtemp(prefix="ems-nb-") if embedded else data_folder
            try:
                cls.results[name] = (nb, execute(nb, folder))
            except CellExecutionError as exc:  # pragma: no cover - failure path
                cls.results[name] = (nb, exc)
            finally:
                if embedded:
                    shutil.rmtree(folder, ignore_errors=True)

    def test_every_notebook_runs_top_to_bottom(self):
        failed = {name: str(r)[-800:] for name, (_, r) in self.results.items() if isinstance(r, Exception)}
        self.assertEqual(failed, {})

    def test_closed_form_models_agree_with_the_app(self):
        for name, (_, executed) in self.results.items():
            if isinstance(executed, Exception) or not agreement_of(executed)["closedForm"]:
                continue
            with self.subTest(notebook=name):
                a = agreement_of(executed)
                self.assertTrue(a["rowsMatch"], "rows used after preparation differ from the app's")
                self.assertTrue(a["lambdaMatches"], "target-transformation lambda differs from the app's")
                self.assertLessEqual(a["preprocessingMaxRelDiff"], TOLERANCE)
                self.assertLessEqual(a["coefficientMaxRelDiff"], TOLERANCE)
                self.assertLessEqual(a["testMetricMaxRelDiff"], TOLERANCE)
                self.assertLessEqual(a["allMetricMaxRelDiff"], TOLERANCE)

    def test_scikit_learn_models_same_data_and_measured_agreement(self):
        """B6b: the data, split and preparation are the app's exactly; the model is scikit-learn's.

        Bounds from the measured values (docs/html/user-guide.html, Appendix B) with a margin: the same algorithm
        (k-NN, GP with the app's kernel, elastic net with the same objective) agrees closely on all three splits;
        quantile regression, bounded on the test split, differs by the app's small L2 penalty and iteration. For the others (different split
        search, random draws or scale estimation) only a sanity guard is asserted: test R² within 0.1 of the app's.
        It catches a broken mapping; it is not a claim of agreement.
        """
        bounds = {"knn": 1e-9, "gp": 1e-6, "elasticnet": 1e-6, "quantile": 1e-3}
        seen = set()
        for name, (_, executed) in self.results.items():
            if isinstance(executed, Exception):
                continue
            a = agreement_of(executed)
            if a["closedForm"]:
                continue
            seen.add(a["modelType"])
            with self.subTest(notebook=name, model=a["modelType"]):
                self.assertTrue(a["rowsMatch"])
                self.assertTrue(a["lambdaMatches"])
                self.assertLessEqual(a["preprocessingMaxRelDiff"], TOLERANCE)
                if a["modelType"] == "quantile":
                    # Test split only: on the training rows the exact LP solution passes exactly through p + 1 rows
                    # per quantile plane, so interval coverage there differs by a few rows (documented in the guide).
                    self.assertLessEqual(a["testMetricMaxRelDiff"], bounds["quantile"])
                elif a["modelType"] in bounds:
                    # All three splits: the k-NN zero-distance rule shows on the training rows only.
                    self.assertLessEqual(a["allMetricMaxRelDiff"], bounds[a["modelType"]])
                else:
                    self.assertLess(abs(a["testR2"]["notebook"] - a["testR2"]["app"]), 0.1)
        self.assertEqual(seen, {"elasticnet", "robust", "tree", "forest", "gboost", "knn", "quantile", "gp", "ann"})

    def test_split_rows_match_the_settings(self):
        for name, (nb, executed) in self.results.items():
            if isinstance(executed, Exception):
                continue
            with self.subTest(notebook=name):
                source = "".join("".join(c.source) for c in nb.cells)
                settings = json.loads(re.search(r"SETTINGS = json\.loads\(r'''(.*?)'''\)", source, re.S).group(1))
                self.assertEqual(agreement_of(executed)["splitRows"], settings["browser"]["splitSummary"])

    def test_only_the_opt_in_export_contains_data_rows(self):
        for name, (nb, _) in self.results.items():
            with self.subTest(notebook=name):
                source = "".join("".join(c.source) for c in nb.cells)
                embedded = nb.metadata["engineering_ml_studio"]["dataEmbedded"]
                self.assertEqual("EMBEDDED_DATA = None" in source, not embedded)
                self.assertEqual(name.endswith("_embedded.ipynb"), embedded)

    def test_predict_new_rows(self):
        nb = nbformat.read(os.path.join(FIXTURES, "house_linear.ipynb"), as_version=4)
        folder = tempfile.mkdtemp(prefix="ems-nb-")
        try:
            shutil.copy(os.path.join(EXAMPLES, "house_prices_sample.csv"), folder)
            # New rows: the inputs only, without the target column.
            with open(os.path.join(EXAMPLES, "house_prices_sample.csv"), encoding="utf-8") as f:
                lines = f.read().splitlines()
            header = lines[0].split(",")
            keep = [i for i, h in enumerate(header) if h != "price"]
            with open(os.path.join(folder, "new_rows.csv"), "w", encoding="utf-8") as f:
                for line in lines[:11]:
                    cells = line.split(",")
                    f.write(",".join(cells[i] for i in keep) + "\n")
            nb.cells.append(nbformat.v4.new_code_cell(
                'out = predict_new("new_rows.csv")\n'
                'print("EMS_PREDICT_NEW", json.dumps({"rows": len(out), "columns": list(out.columns), '
                '"finite": bool(np.isfinite(out[["prediction", "lower", "upper"]].to_numpy()).all()), '
                '"ordered": bool(((out["lower"] <= out["prediction"]) & (out["prediction"] <= out["upper"])).all())}))'))
            text = stream_text(execute(nb, folder))
        finally:
            shutil.rmtree(folder, ignore_errors=True)
        result = json.loads(re.search(r"EMS_PREDICT_NEW (\{.*\})", text).group(1))
        self.assertEqual(result["rows"], 10)
        self.assertEqual(result["columns"], ["row", "prediction", "lower", "upper"])
        self.assertTrue(result["finite"])
        self.assertTrue(result["ordered"])

    def test_a_different_file_is_refused(self):
        nb = nbformat.read(os.path.join(FIXTURES, "pipe_polynomial2.ipynb"), as_version=4)
        folder = tempfile.mkdtemp(prefix="ems-nb-")
        try:
            with open(os.path.join(EXAMPLES, "pipe_pressure_drop_sample.csv"), encoding="utf-8") as f:
                lines = f.read().split("\n")
            cells = lines[5].split(",")
            cells[0] = str(float(cells[0]) + 1)          # same columns and row count, one value changed
            lines[5] = ",".join(cells)
            with open(os.path.join(folder, "pipe_pressure_drop_sample.csv"), "w", encoding="utf-8") as f:
                f.write("\n".join(lines))
            with self.assertRaises(CellExecutionError) as caught:
                execute(nb, folder)
        finally:
            shutil.rmtree(folder, ignore_errors=True)
        self.assertIn("fingerprint", str(caught.exception))


if __name__ == "__main__":
    unittest.main()
