// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 UK Research and Innovation (UKRI)
//
// Export a Project analysis as a Python notebook (WORKPLAN B6; agreed by Wei Wang 2026-12-01).
//
// buildNotebook(artifact, options) turns a model trained in stage 4 into a Jupyter notebook (.ipynb,
// nbformat 4.5) that repeats the analysis with pandas, NumPy and scikit-learn: the same CSV, the same
// training/validation/test rows (written as row positions), the same preparation rules, the same model
// and settings, the same metrics and intervals, with the browser's own results alongside for comparison.
// The notebook is plain JSON generated here, in the browser: no library, no server.
//
// Fidelity. The Python cells re-implement the app's own rules where scikit-learn's differ (CSV reading,
// number parsing, missing values, category order, scaling with the population SD, the polynomial terms,
// the aliasing rule, the app's random-number generator for bootstrap resampling), so for the closed-form
// models (linear, polynomial, ridge) the notebook agrees with the app to round-off. It checks this itself
// and prints one machine-readable line, EMS_AGREEMENT {...}, used by tests/test_notebook_export.py.
//
// Data. No data rows are written unless the caller passes options.embedData (the user's explicit choice,
// with the same notice as project files). Otherwise the notebook reads the user's CSV and checks its
// columns, row count and SHA-256 fingerprint against the ones recorded at training.
//
// Phase B6a (this file): linear, polynomial response surface, ridge. Phase B6b adds the other nine models.
(function (global) {
  'use strict';

  const EXPORT_VERSION = 1;
  const SUPPORTED_MODELS = Object.freeze(['linear', 'polynomial', 'ridge']);
  const SPLITS = ['training', 'validation', 'test'];

  // ---------------------------------------------------------------------------------------------
  // Python cells shared by every model. String.raw keeps backslashes as written; the Python code
  // must not contain backticks or a dollar sign followed by a brace.
  // ---------------------------------------------------------------------------------------------

  const PY_IMPORTS = String.raw`import hashlib
import json
import math
import re
from pathlib import Path

import numpy as np
import pandas as pd
import scipy.linalg
from scipy import stats
from sklearn.linear_model import LinearRegression, Ridge

pd.set_option("display.precision", 6)
SPLITS = ("training", "validation", "test")`;

  const PY_READ = String.raw`# A line-by-line port of the app's CSV reader (vendor/csv-parser-lite.js) and of how the app keeps
# rows (js/app.js, loadCsvFile). Row positions in SPLIT_ROWS count the rows kept here: 0 is the first
# data row. pandas.read_csv would treat some cells differently (for example "NA"), so it is not used.
JS_WHITESPACE = (" \t\n\r\v\f\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008"
                 "\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff")


def js_trim(value):
    """JavaScript's String.prototype.trim."""
    return str(value).strip(JS_WHITESPACE)


def detect_delimiter(text):
    sample = "\n".join(re.split(r"\r?\n", text)[:8])
    best, best_score = ",", -1
    for delimiter in (",", "\t", ";", "|"):
        score, in_quotes = 0, False
        for ch in sample:
            if ch == '"':
                in_quotes = not in_quotes
            elif not in_quotes and ch == delimiter:
                score += 1
        if score > best_score:
            best, best_score = delimiter, score
    return best


def parse_csv(text):
    delimiter = detect_delimiter(text)
    rows, row, field, in_quotes = [], [], [], False
    i, n = 0, len(text)

    def keep(values):
        return any(js_trim(v) != "" for v in values)

    while i < n:
        ch = text[i]
        if in_quotes:
            if ch == '"' and i + 1 < n and text[i + 1] == '"':
                field.append('"')
                i += 1
            elif ch == '"':
                in_quotes = False
            else:
                field.append(ch)
        elif ch == '"':
            in_quotes = True
        elif ch == delimiter:
            row.append("".join(field))
            field = []
        elif ch == "\n":
            row.append(re.sub(r"\r\Z", "", "".join(field)))
            field = []
            if keep(row):
                rows.append(row)
            row = []
        else:
            field.append(ch)
        i += 1
    if field or row:
        row.append(re.sub(r"\r\Z", "", "".join(field)))
        if keep(row):
            rows.append(row)
    if not rows:
        return [], []
    headers = [js_trim(h if h else f"column_{k + 1}") for k, h in enumerate(rows[0])]
    records = []
    for values in rows[1:]:
        record = {}
        for k, h in enumerate(headers):
            record[h] = values[k] if k < len(values) else ""
        records.append(record)
    # The app keeps a row only if at least one of its cells is not blank.
    records = [r for r in records if any(js_trim(v) != "" for v in r.values())]
    return headers, records


def read_app_csv(path):
    """Read a CSV as the app does. Returns (headers, records, SHA-256 fingerprint of the text)."""
    text = Path(path).read_bytes().decode("utf-8", errors="replace")
    if text.startswith("\ufeff"):
        text = text[1:]
    normalised = text.replace("\r\n", "\n").replace("\r", "\n")
    fingerprint = hashlib.sha256(normalised.encode("utf-8")).hexdigest()
    headers, records = parse_csv(text)
    return headers, records, fingerprint


if EMBEDDED_DATA is not None:
    headers = list(EMBEDDED_DATA["headers"])
    records = [dict(zip(headers, values)) for values in EMBEDDED_DATA["rows"]]
    fingerprint = None
    print(f"Using the {len(records)} data rows embedded in this notebook.")
else:
    if not CSV_PATH.exists():
        raise FileNotFoundError(
            f"{CSV_PATH} was not found. Put the CSV you trained on next to this notebook, "
            "or set CSV_PATH in the settings cell to where it is.")
    headers, records, fingerprint = read_app_csv(CSV_PATH)
    print(f"Read {len(records)} rows and {len(headers)} columns from {CSV_PATH}.")

expected = SETTINGS["dataset"]
needed = [SETTINGS["target"], *SETTINGS["selectedFeatures"]]
missing_columns = [c for c in needed if c not in headers]
if missing_columns:
    raise ValueError(f"The CSV has no column(s) {missing_columns}: is it the file the model was trained on?")
if len(records) != expected["rowCount"]:
    raise ValueError(f"The CSV has {len(records)} rows; the model was trained on a file with "
                     f"{expected['rowCount']}. The split rows would not match.")
if fingerprint is not None and expected.get("fingerprint"):
    if fingerprint == expected["fingerprint"]:
        print("Fingerprint (SHA-256) matches the file the model was trained on.")
    else:
        message = ("The file's SHA-256 fingerprint differs from the one recorded at training. It has the same "
                   "columns and row count, but its contents differ (or it was re-saved by another program).")
        if REQUIRE_SAME_FILE:
            raise ValueError(message + " Set REQUIRE_SAME_FILE = False to continue anyway.")
        print("Warning:", message)

data = pd.DataFrame.from_records(records, columns=list(dict.fromkeys(headers)))
# A summary of the columns, not a preview of rows: outputs are saved with the notebook.
pd.DataFrame({"non-blank cells": [int(sum(js_trim(v) != "" for v in data[c])) for c in data.columns]}, index=data.columns)`;

  const PY_NUMBERS = String.raw`# How the app reads a cell as a number or as missing (js/ml-core.js: toNumber, isMissing).
# Thousands separators are removed, and (12.5) means -12.5.
_DECIMAL = re.compile(r"[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?")
_PARENS = re.compile(r"\(([^\n\r\u2028\u2029]*)\)")
_MISSING = re.compile(r"(na|n/a|null|none|nan)", re.IGNORECASE)


def to_number(value):
    if value is None:
        return math.nan
    s = js_trim(value)
    if not s:
        return math.nan
    s = s.replace(",", "")
    m = _PARENS.fullmatch(s)
    if m:
        s = "-" + m.group(1)
    t = js_trim(s)
    if t == "":
        x = 0.0                      # JavaScript: Number("") is 0
    elif _DECIMAL.fullmatch(t):
        x = float(t)
    elif re.fullmatch(r"0[xX][0-9a-fA-F]+", t):
        x = float(int(t[2:], 16))
    elif re.fullmatch(r"0[oO][0-7]+", t):
        x = float(int(t[2:], 8))
    elif re.fullmatch(r"0[bB][01]+", t):
        x = float(int(t[2:], 2))
    else:
        return math.nan
    return x if math.isfinite(x) else math.nan


def is_missing(value):
    return value is None or js_trim(value) == "" or bool(_MISSING.fullmatch(js_trim(value)))


def js_sum(values):
    """Add in order, as the app does (Python 3.12's sum() compensates rounding, so differs slightly)."""
    total = 0.0
    for v in values:
        total += v
    return total


def js_mean(values):
    return js_sum(values) / len(values) if len(values) else 0.0


def js_variance(values):
    """Population variance (divides by n), as the app's scaling uses."""
    if not len(values):
        return 0.0
    m = js_mean(values)
    return js_sum([(v - m) * (v - m) for v in values]) / len(values)


def rel_diff(a, b):
    """Relative difference of two numbers; 0 when both are equal (including both missing)."""
    if a is None or b is None:
        return 0.0 if a is None and b is None else math.inf
    a, b = float(a), float(b)
    if math.isnan(a) and math.isnan(b):
        return 0.0
    scale = max(abs(a), abs(b), 1e-12)
    return abs(a - b) / scale`;

  const PY_SPLIT = String.raw`split_rows = {name: [int(i) for i in SPLIT_ROWS[name]] for name in SPLITS}
all_rows = [i for name in SPLITS for i in split_rows[name]]
if len(set(all_rows)) != len(all_rows):
    raise ValueError("A row is in more than one split.")
if all_rows and (min(all_rows) < 0 or max(all_rows) >= len(records)):
    raise ValueError("A split row is outside the file.")
raw = {name: [records[i] for i in split_rows[name]] for name in SPLITS}
pd.DataFrame({
    "rows (notebook)": {name: len(split_rows[name]) for name in SPLITS},
    "rows (app)": SETTINGS["browser"]["splitSummary"],
})`;

  const PY_PREPROCESS = String.raw`# The preparation rules are fitted on the TRAINING rows only, then applied unchanged to every split
# (js/ml-core.js: fitPreprocessor, transformRows).
config = SETTINGS["preprocessConfig"]


def column_type(name):
    """The app's column profile: numeric if at least 90% of the non-missing cells (whole file) are numbers."""
    non_missing = numeric = 0
    for r in records:
        v = r.get(name)
        if is_missing(v):
            continue
        non_missing += 1
        if math.isfinite(to_number(v)):
            numeric += 1
    return "numeric" if non_missing and numeric / non_missing >= 0.9 else "categorical"


def js_median(values):
    if not values:
        return 0.0
    a = sorted(values)
    m = len(a) // 2
    return a[m] if len(a) % 2 else (a[m - 1] + a[m]) / 2


def js_mode(values):
    counts, best, best_count = {}, "", -1
    for v in values:
        counts[v] = counts.get(v, 0) + 1
        if counts[v] > best_count:
            best, best_count = v, counts[v]
    return best


browser_features = {f["name"]: f for f in SETTINGS["browser"]["preprocessor"]["features"]}
category_order_notes = []


def fit_preprocessor(rows, feature_columns):
    features = []
    max_categories = max(2, float(config.get("maxCategories") or 50))
    for name in feature_columns:
        kind = column_type(name)
        if kind == "categorical" and config["categoricalEncoding"] == "exclude":
            continue
        if kind == "numeric":
            values = [x for x in (to_number(r.get(name)) for r in rows) if math.isfinite(x)]
            rule = config["numericMissing"]
            fill = js_median(values) if rule == "median" else 0.0 if rule == "zero" else js_mean(values)
            sd = math.sqrt(js_variance(values)) or 1.0
            features.append(dict(name=name, type="numeric", fill=fill,
                                 min=min(values) if values else 0.0, max=max(values) if values else 0.0,
                                 mean=js_mean(values), sd=sd, scaling=config["numericScaling"], missing=rule))
        else:
            present = [str(r.get(name)) for r in rows if not is_missing(r.get(name))]
            fill = js_mode(present) if config["categoricalMissing"] == "mode" else "__MISSING__"
            counts = {}
            for v in present:
                counts[v] = counts.get(v, 0) + 1
            # Most frequent first. The app breaks ties with the browser's locale order, which Python cannot
            # reproduce exactly, so ties are resolved with the app's recorded order when it is consistent with the
            # counts: the same number of kept categories, in non-increasing count, with the same counts as here.
            categories = [c for c, _ in sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))]
            keep = min(len(categories), int(max_categories))
            app_kept = [c for c in browser_features.get(name, {}).get("categories", []) if c in counts]
            app_counts = [counts[c] for c in app_kept]
            if app_kept != categories[:keep] and len(app_kept) == keep and len(set(app_kept)) == keep \
                    and app_counts == sorted(app_counts, reverse=True) \
                    and app_counts == [counts[c] for c in categories[:keep]]:
                category_order_notes.append(name)
                categories = app_kept + [c for c in categories if c not in app_kept]
            has_other = len(categories) > max_categories
            categories = categories[:int(max_categories)]
            if has_other:
                categories.append("__OTHER__")
            if fill not in categories and fill == "__MISSING__":
                categories.append(fill)
            if not categories:
                categories = [fill or "__MISSING__"]
            encoding = config["categoricalEncoding"]
            baseline = categories[0] if encoding == "onehot" and config.get("dropFirstCategory") else None
            features.append(dict(name=name, type="categorical", fill=fill, categories=categories,
                                 encoding=encoding, baseline=baseline, missing=config["categoricalMissing"]))
    return features


def output_names(features):
    names = []
    for f in features:
        if f["type"] == "numeric" or f["encoding"] == "ordinal":
            names.append(f["name"])
        else:
            names += [f"{f['name']}={c}" for c in f["categories"] if c != f["baseline"]]
    return names


def transform_rows(rows, features, target=None, require_target=False):
    X, y, kept, dropped = [], [], [], []
    for index, row in enumerate(rows):
        value_y = math.nan
        if target:
            value_y = to_number(row.get(target))
            if require_target and not math.isfinite(value_y):
                dropped.append(index)
                continue
        vector, invalid = [], False
        for f in features:
            if f["type"] == "numeric":
                value = to_number(row.get(f["name"]))
                if not math.isfinite(value):
                    if f["missing"] == "drop":
                        invalid = True
                        break
                    value = f["fill"]
                if f["scaling"] == "standard":
                    value = (value - f["mean"]) / f["sd"]
                elif f["scaling"] == "minmax":
                    value = 0.0 if abs(f["max"] - f["min"]) < 1e-12 else (value - f["min"]) / (f["max"] - f["min"])
                vector.append(value)
            else:
                cell = row.get(f["name"])
                value = None if is_missing(cell) else str(cell)
                if value is None:
                    if f["missing"] == "drop":
                        invalid = True
                        break
                    value = f["fill"]
                if value not in f["categories"]:
                    value = "__OTHER__" if "__OTHER__" in f["categories"] else "__UNSEEN__"
                if f["encoding"] == "ordinal":
                    vector.append(f["categories"].index(value) if value in f["categories"] else -1)
                else:
                    vector += [1.0 if value == c else 0.0 for c in f["categories"] if c != f["baseline"]]
        if invalid or not all(math.isfinite(v) for v in vector):
            dropped.append(index)
            continue
        X.append(vector)
        if target and math.isfinite(value_y):
            y.append(value_y)
        kept.append(index)
    return dict(X=np.array(X, dtype=float).reshape(len(X), -1), y=np.array(y, dtype=float), kept=kept, dropped=dropped)


features = fit_preprocessor(raw["training"], SETTINGS["selectedFeatures"])
feature_names = output_names(features)
sets = {name: transform_rows(raw[name], features, SETTINGS["target"], True) for name in SPLITS}

# Compare the fitted rules with the app's.
preprocessing_rows, preprocessing_max_rel = [], 0.0
for f in features:
    app = browser_features.get(f["name"])
    if app is None:
        preprocessing_rows.append((f["name"], "missing in the app", math.inf))
        preprocessing_max_rel = math.inf
        continue
    if f["type"] == "numeric":
        for key in ("fill", "min", "max", "mean", "sd"):
            d = rel_diff(f[key], app[key])
            preprocessing_max_rel = max(preprocessing_max_rel, d)
            preprocessing_rows.append((f["name"], key, d))
    else:
        same = f["categories"] == app["categories"] and f["fill"] == app["fill"] and f["baseline"] == app.get("baseline")
        preprocessing_max_rel = max(preprocessing_max_rel, 0.0 if same else math.inf)
        preprocessing_rows.append((f["name"], "categories, fill and baseline", 0.0 if same else math.inf))
if len(features) != len(browser_features):
    preprocessing_max_rel = math.inf
if category_order_notes:
    print("Tied category counts ordered as in the app for:", ", ".join(category_order_notes))
print(f"{len(feature_names)} model inputs after preparation:", ", ".join(feature_names))
print("Rows dropped by the missing-value rules:", {name: len(sets[name]["dropped"]) for name in SPLITS})
pd.DataFrame(preprocessing_rows, columns=["input", "fitted value", "relative difference from the app"])`;

  const PY_TARGET = String.raw`# Target transformation (js/ml-core.js). Box-Cox and Yeo-Johnson choose lambda by maximum likelihood on
# the training targets, on the app's grid: steps of 0.1 from -2 to 2, then 0.01 around the best value.
EPS = 1e-12


def forward(x, spec):
    kind, lam = spec["type"], float(spec.get("lambda") or 0.0)
    if kind == "log":
        return math.log(x)
    if kind == "log10":
        return math.log10(x)
    if kind == "sqrt":
        return math.sqrt(x)
    if kind == "boxcox":
        return math.log(x) if abs(lam) < 1e-8 else (x ** lam - 1) / lam
    if kind == "yeojohnson":
        if x >= 0:
            return math.log1p(x) if abs(lam) < 1e-8 else ((x + 1) ** lam - 1) / lam
        return -math.log1p(-x) if abs(lam - 2) < 1e-8 else -((1 - x) ** (2 - lam) - 1) / (2 - lam)
    return x


def inverse(z, spec):
    kind, lam = spec["type"], float(spec.get("lambda") or 0.0)
    if kind == "log":
        return math.exp(z)
    if kind == "log10":
        return 10 ** z
    if kind == "sqrt":
        return max(0.0, z) ** 2
    if kind == "boxcox":
        return math.exp(z) if abs(lam) < 1e-8 else max(EPS, lam * z + 1) ** (1 / lam)
    if kind == "yeojohnson":
        if z >= 0:
            return math.expm1(z) if abs(lam) < 1e-8 else max(EPS, lam * z + 1) ** (1 / lam) - 1
        return 1 - math.exp(-z) if abs(lam - 2) < 1e-8 else 1 - max(EPS, 1 - (2 - lam) * z) ** (1 / (2 - lam))
    return z


def log_likelihood(values, kind, lam):
    spec = dict(type=kind, **{"lambda": lam})
    v = js_variance([forward(x, spec) for x in values])
    if not (v > 0) or not math.isfinite(v):
        return -math.inf
    jacobian = 0.0
    if kind == "boxcox":
        jacobian = (lam - 1) * js_sum([math.log(x) for x in values])
    if kind == "yeojohnson":
        for x in values:
            jacobian += (lam - 1) * math.log1p(x) if x >= 0 else (1 - lam) * math.log1p(-x)
    return -0.5 * len(values) * math.log(v) + jacobian


def estimate_lambda(values, kind):
    best_lambda, best_score = 1.0, -math.inf
    lam = -2.0
    while lam <= 2.0001:
        score = log_likelihood(values, kind, lam)
        if score > best_score:
            best_lambda, best_score = float(f"{lam:.4f}"), score
        lam += 0.1
    lam, end = best_lambda - 0.12, best_lambda + 0.12
    while lam <= end + 1e-9:
        score = log_likelihood(values, kind, lam)
        if score > best_score:
            best_lambda, best_score = float(f"{lam:.4f}"), score
        lam += 0.01
    return best_lambda


kind = SETTINGS["targetTransform"]["type"]
y_train_raw = list(sets["training"]["y"])
if kind in ("log", "log10", "boxcox") and min(y_train_raw) <= 0:
    raise ValueError("This target transformation needs every training target value to be greater than zero.")
target_spec = {"type": kind, "lambda": estimate_lambda(y_train_raw, kind) if kind in ("boxcox", "yeojohnson") else None,
               "smearingFactor": 1.0}
for name in SPLITS:
    sets[name]["z"] = np.array([forward(v, target_spec) for v in sets[name]["y"]], dtype=float)
lambda_app = SETTINGS["targetTransform"].get("lambda")
lambda_matches = (target_spec["lambda"] is None and lambda_app is None) or rel_diff(target_spec["lambda"], lambda_app) < 1e-9
print(f"Target transformation: {kind}" + (f", lambda = {target_spec['lambda']} (app: {lambda_app})" if target_spec["lambda"] is not None else ""))`;

  // OLS with the app's aliasing rule, shared by linear regression and the polynomial response surface.
  const PY_OLS = String.raw`# Ordinary least squares as the app fits it (js/ml-core.js, trainLinearQR). A column that is a linear
# combination of earlier ones ("aliased") gets coefficient 0 and does not count towards the degrees of
# freedom, by the rule R's lm() uses: what remains of the column, after removing its projection on the
# earlier kept columns, is at most 1e-7 times its original length. The fit itself is a Householder QR
# factorisation, as in the app. scikit-learn's LinearRegression solves by SVD and discards directions below
# a relative cut-off: on badly scaled inputs (for example unscaled cubes of a pressure in Pa, with a
# condition number near 1e20) it can drop real terms, so it is used below only as a cross-check.
ALIAS_TOLERANCE = 1e-7


def aliased_columns(D):
    n, p = D.shape
    Q = np.zeros((n, min(n, p)))
    kept, aliased = [], []
    for j in range(p):
        col = D[:, j].astype(float)
        norm0 = np.linalg.norm(col)
        rest = col.copy()
        k = len(kept)
        for _ in range(2):                       # Gram-Schmidt, repeated once for accuracy
            if k:
                rest -= Q[:, :k] @ (Q[:, :k].T @ rest)
        norm = np.linalg.norm(rest)
        if k >= n or not norm0 > 0 or norm <= ALIAS_TOLERANCE * norm0:
            aliased.append(j)
        else:
            Q[:, k] = rest / norm
            kept.append(j)
    return kept, aliased


def fit_ols(X, y):
    n, p = X.shape
    D = np.column_stack([np.ones(n), X])
    kept, aliased = aliased_columns(D)
    if 0 in aliased:
        raise ValueError("The intercept is aliased: there are no usable training rows.")
    kept_inputs = [j - 1 for j in kept if j > 0]
    Q, R = np.linalg.qr(D[:, kept])
    b = scipy.linalg.solve_triangular(R, Q.T @ y)
    coef = np.zeros(p)
    coef[kept_inputs] = b[1:]
    intercept = float(b[0])
    residuals = y - (intercept + X @ coef)
    rank = len(kept)
    df = n - rank
    # (X'X)^-1 on the kept columns, from the same factorisation (avoids forming X'X).
    R_inv = scipy.linalg.solve_triangular(R, np.eye(rank))
    return dict(intercept=intercept, coef=coef, kept=kept, aliased_inputs=[j - 1 for j in aliased if j > 0],
                rank=rank, df=df, residual_variance=float(residuals @ residuals) / df if df > 0 else math.nan,
                xtx_inv=R_inv @ R_inv.T)


def ols_predict(m, X):
    return m["intercept"] + X @ m["coef"]


def sklearn_cross_check(m, X, y):
    """Refit with scikit-learn's LinearRegression on the kept columns and report how far it is from the QR fit."""
    kept_inputs = [j - 1 for j in m["kept"] if j > 0]
    if not kept_inputs:
        return
    reg = LinearRegression(fit_intercept=True).fit(X[:, kept_inputs], y)
    ours = np.array([m["intercept"], *m["coef"][kept_inputs]])
    theirs = np.array([reg.intercept_, *reg.coef_])
    d = float(np.max(np.abs(ours - theirs)) / max(np.max(np.abs(ours)), 1e-12))
    note = "" if d < 1e-6 else (" — scikit-learn's SVD solver discarded directions it judged negligible; "
                                "scaling the inputs (stage 3: Standardise) avoids this.")
    print(f"Cross-check: scikit-learn LinearRegression coefficients differ from the QR fit by {d:.1e} (relative){note}")


def ols_interval(m, X, level):
    """Prediction interval for a NEW observation: y_hat +/- t(1 - alpha/2; n - rank) * s * sqrt(1 + x'(X'X)^-1 x)."""
    prediction = ols_predict(m, X)
    if not (m["df"] > 0 and math.isfinite(m["residual_variance"])):
        return prediction, None, None
    D = np.column_stack([np.ones(len(X)), X])[:, m["kept"]]
    quad = np.einsum("ij,jk,ik->i", D, m["xtx_inv"], D)
    se = np.sqrt(np.maximum(0.0, m["residual_variance"] * (1 + quad)))
    upper_q = 1 - (1 - level) / 2
    q = stats.norm.ppf(upper_q) if m["df"] > 1e7 else stats.t.ppf(upper_q, m["df"])
    return prediction, prediction - q * se, prediction + q * se`;

  const MODEL_CELLS = {
    linear: {
      markdown: `## 5. The model: linear regression

Ordinary least squares on the prepared inputs, fitted on the training rows by QR factorisation, as in the app;
scikit-learn's \`LinearRegression\` is run alongside as a cross-check. Linear regression has a closed-form
solution, so the coefficients and every metric below should agree with the app to round-off.

**Prediction intervals** are the analytical ones for a new observation, with a Student-t quantile on
n − rank residual degrees of freedom. They assume independent, constant-variance, normal errors.`,
      code: String.raw`model = fit_ols(sets["training"]["X"], sets["training"]["z"])
sklearn_cross_check(model, sets["training"]["X"], sets["training"]["z"])


def predict_with_intervals(X, level):
    return ols_interval(model, X, level)


def predict_point(X):
    return ols_predict(model, X)


notebook_coefficients = [model["intercept"], *model["coef"]]
print(f"Rank {model['rank']}, {model['df']} residual degrees of freedom",
      f"; aliased inputs set to 0: {[feature_names[j] for j in model['aliased_inputs']]}" if model["aliased_inputs"] else "")
pd.DataFrame({"coefficient": notebook_coefficients}, index=["(intercept)", *feature_names])`
    },
    polynomial: {
      markdown: `## 5. The model: polynomial response surface

A smooth curved surface written as an explicit equation,
y = b0 + Σ b_j x_j + Σ b_jj x_j² [+ Σ b_ij x_i x_j] [+ Σ b_jjj x_j³], fitted by least squares on the training
rows. The terms are built as the app builds them, which is **not** what scikit-learn's \`PolynomialFeatures\`
does: degree 3 adds only the pure cubes x_j³ (not x_i² x_j), no powers are made of a 0/1 column (they would
repeat it), and terms that are constant or aliased on the training rows are dropped.

**Prediction intervals** are the analytical least-squares ones for a new observation on the expanded terms
(Student-t, n − rank degrees of freedom), under independent, constant-variance, normal errors.`,
      code: String.raw`degree = int(SETTINGS["modelSettings"]["degree"])
interactions = bool(SETTINGS["modelSettings"]["interactions"])


def build_terms(p, degree, interactions, binary):
    terms = [[j] for j in range(p)]
    if degree >= 2:
        terms += [[j, j] for j in range(p) if not binary[j]]
        if interactions:
            terms += [[i, j] for i in range(p) for j in range(i + 1, p)]
    if degree >= 3:
        terms += [[j, j, j] for j in range(p) if not binary[j]]
    return terms


def expand(X, terms):
    columns = []
    for term in terms:
        column = np.ones(len(X))
        for j in term:
            column = column * X[:, j]
        columns.append(column)
    return np.column_stack(columns) if columns else np.zeros((len(X), 0))


X_train = sets["training"]["X"]
p = X_train.shape[1]
binary = [len(np.unique(X_train[:, j])) <= 2 for j in range(p)]
terms = build_terms(p, degree, interactions, binary)
Z = expand(X_train, terms)
terms = [t for k, t in enumerate(terms) if Z[:, k].max() - Z[:, k].min() > 1e-12]   # drop constant terms
needed = 2 * (len(terms) + 1)
if len(X_train) < needed:
    raise ValueError(f"{len(terms)} terms need at least {needed} training rows; there are {len(X_train)}.")
model = fit_ols(expand(X_train, terms), sets["training"]["z"])
aliased_terms = [terms[k] for k in model["aliased_inputs"]]
if aliased_terms:
    terms = [t for k, t in enumerate(terms) if k not in set(model["aliased_inputs"])]
    model = fit_ols(expand(X_train, terms), sets["training"]["z"])
sklearn_cross_check(model, expand(X_train, terms), sets["training"]["z"])


def term_name(term):
    counts = {j: term.count(j) for j in dict.fromkeys(term)}
    return " * ".join(feature_names[j] + (f"^{c}" if c > 1 else "") for j, c in counts.items())


def predict_with_intervals(X, level):
    return ols_interval(model, expand(X, terms), level)


def predict_point(X):
    return ols_predict(model, expand(X, terms))


notebook_coefficients = [model["intercept"], *model["coef"]]
terms_match = terms == SETTINGS["browser"]["model"]["terms"]
print(f"{len(terms)} terms (same as the app: {terms_match}); {model['df']} residual degrees of freedom;"
      f" {len(aliased_terms)} aliased term(s) dropped")
pd.DataFrame({"coefficient": notebook_coefficients}, index=["(intercept)", *[term_name(t) for t in terms]])`
    },
    ridge: {
      markdown: `## 5. The model: ridge regression

Least squares with an L2 penalty λ·Σ b_j² on the coefficients (not on the intercept), fitted on the
training rows: scikit-learn's \`Ridge(alpha=λ)\` minimises the same objective, so the coefficients agree
with the app to round-off. (The app adds 1e-10 to the intercept's diagonal for numerical safety; the effect
is far below round-off in the metrics.) A λ of 0 or blank means 1 in the app, and here.

**Prediction intervals.** Ridge has no exact interval theory, so the app calibrates them on the
validation rows (split-conformal): the half-width is the ⌈(m+1)(1−α)⌉-th smallest absolute validation
residual of the m validation rows. If the new rows resemble the validation rows, at least 1−α of them are
covered on average. With too few validation rows for the chosen level, the app falls back to an
uncalibrated bootstrap interval, reproduced here with the app's own random-number generator.`,
      code: String.raw`lam = float(SETTINGS["modelSettings"]["lambda"] or 0) or 1.0
X_train, z_train = sets["training"]["X"], sets["training"]["z"]
ridge = Ridge(alpha=lam, fit_intercept=True).fit(X_train, z_train)
n_train, p = X_train.shape
residual_variance = float(np.sum((z_train - ridge.predict(X_train)) ** 2)) / max(1, n_train - (p + 1))
level = SETTINGS["uncertainty"]["level"]


def mulberry32(seed):
    """The app's random-number generator (js/ml-core.js), so bootstrap resamples are the same rows."""
    state = int(seed) & 0xFFFFFFFF

    def rng():
        nonlocal state
        state = (state + 0x6D2B79F5) & 0xFFFFFFFF
        t = ((state ^ (state >> 15)) * (1 | state)) & 0xFFFFFFFF
        t = ((t + (((t ^ (t >> 7)) * (61 | t)) & 0xFFFFFFFF)) & 0xFFFFFFFF) ^ t
        return ((t ^ (t >> 14)) & 0xFFFFFFFF) / 4294967296
    return rng


conformal_half_width, bootstrap_models = None, []
if SETTINGS["uncertainty"]["enabled"]:
    residuals = np.sort(np.abs(sets["validation"]["z"] - ridge.predict(sets["validation"]["X"])))
    m = len(residuals)
    k = math.ceil((m + 1) * level)
    if m and k <= m:
        conformal_half_width = float(residuals[k - 1])
    else:
        rng = mulberry32(int(SETTINGS["seed"]) + 4501)
        count = max(10, min(100, int(SETTINGS["uncertainty"].get("bootstrapSamples") or 30)))
        for _ in range(count):
            idx = [int(math.floor(rng() * n_train)) for _ in range(n_train)]
            bootstrap_models.append(Ridge(alpha=lam, fit_intercept=True).fit(X_train[idx], z_train[idx]))


def predict_point(X):
    return ridge.predict(X)


def predict_with_intervals(X, level):
    prediction = ridge.predict(X)
    if conformal_half_width is not None:
        return prediction, prediction - conformal_half_width, prediction + conformal_half_width
    if bootstrap_models:
        draws = np.column_stack([b.predict(X) for b in bootstrap_models])
        margin = stats.norm.ppf(1 - (1 - level) / 2) * math.sqrt(max(0.0, residual_variance))
        return (prediction, np.quantile(draws, (1 - level) / 2, axis=1) - margin,
                np.quantile(draws, 1 - (1 - level) / 2, axis=1) + margin)
    return prediction, None, None


notebook_coefficients = [float(ridge.intercept_), *ridge.coef_]
print(f"lambda = {lam};",
      f"conformal half-width {conformal_half_width:.6g} from {len(sets['validation']['z'])} validation rows" if conformal_half_width is not None
      else f"bootstrap interval from {len(bootstrap_models)} resamples (too few validation rows to calibrate)" if bootstrap_models
      else "no interval")
pd.DataFrame({"coefficient": notebook_coefficients}, index=["(intercept)", *feature_names])`
    }
  };

  const PY_EVALUATE = String.raw`# Predictions back on the original scale (with Duan's smearing correction for log targets, fitted on the
# training rows), interval bounds back-transformed without it, then the same metrics as the app.
if kind == "log":
    target_spec["smearingFactor"] = float(np.mean(np.exp(sets["training"]["z"] - predict_point(sets["training"]["X"]))))
elif kind == "log10":
    target_spec["smearingFactor"] = float(np.mean(10 ** (sets["training"]["z"] - predict_point(sets["training"]["X"]))))
if not (math.isfinite(target_spec["smearingFactor"]) and target_spec["smearingFactor"] > 0):
    target_spec["smearingFactor"] = 1.0
level = SETTINGS["uncertainty"]["level"]


def to_original(values, smearing):
    out = np.array([inverse(v, target_spec) for v in values], dtype=float)
    if smearing and kind in ("log", "log10"):
        out = out * target_spec["smearingFactor"]
    return out


def point_metrics(actual, predicted):
    e = actual - predicted
    sse, sst = float(e @ e), float(np.sum((actual - np.mean(actual)) ** 2))
    r2 = (1.0 if sse < 1e-12 else 0.0) if sst < 1e-12 else 1 - sse / sst
    return dict(r2=r2, rmse=math.sqrt(sse / len(actual)), mae=float(np.mean(np.abs(e))), n=len(actual))


def interval_metrics(actual, lower, upper, level):
    alpha = 1 - level
    width = upper - lower
    covered = (actual >= lower) & (actual <= upper)
    score = width + (2 / alpha) * np.maximum(lower - actual, 0) + (2 / alpha) * np.maximum(actual - upper, 0)
    return dict(coverage=float(np.mean(covered)), meanWidth=float(np.mean(width)), intervalScore=float(np.mean(score)))


results, comparison = {}, []
for name in SPLITS:
    s = sets[name]
    pred_z, lower_z, upper_z = predict_with_intervals(s["X"], level) if SETTINGS["uncertainty"]["enabled"] \
        else (predict_point(s["X"]), None, None)
    prediction = to_original(pred_z, True)
    metrics = point_metrics(s["y"], prediction)
    if lower_z is not None:
        lower, upper = to_original(lower_z, False), to_original(upper_z, False)
        lower, upper = np.minimum(np.minimum(lower, upper), prediction), np.maximum(np.maximum(lower, upper), prediction)
        metrics.update(interval_metrics(s["y"], lower, upper, level))
    results[name] = metrics
    app = SETTINGS["browser"]["evaluation"][name]
    app_metrics = {**(app.get("pointMetrics") or {}), **(app.get("uncertaintyMetrics") or {})}
    for key in ("n", "r2", "rmse", "mae", "coverage", "meanWidth", "intervalScore"):
        if key in metrics or key in app_metrics:
            comparison.append(dict(split=name, metric=key, notebook=metrics.get(key), app=app_metrics.get(key),
                                   relative_difference=rel_diff(metrics.get(key), app_metrics.get(key))))
comparison = pd.DataFrame(comparison)
comparison`;

  const PY_PREDICT_NEW = String.raw`def predict_new(path):
    """Predict rows the model has not seen: a CSV with the same input columns (the target is not needed)."""
    new_headers, new_records, _ = read_app_csv(path)
    absent = [c for c in SETTINGS["selectedFeatures"] if c not in new_headers]
    if absent:
        raise ValueError(f"The file has no column(s) {absent}.")
    t = transform_rows(new_records, features)
    if SETTINGS["uncertainty"]["enabled"]:
        pred_z, lower_z, upper_z = predict_with_intervals(t["X"], level)
    else:
        pred_z, lower_z, upper_z = predict_point(t["X"]), None, None
    out = pd.DataFrame({"row": [i + 1 for i in t["kept"]], "prediction": to_original(pred_z, True)})
    if lower_z is not None:
        out["lower"], out["upper"] = to_original(lower_z, False), to_original(upper_z, False)
        out["lower"] = np.minimum(np.minimum(out["lower"], out["upper"]), out["prediction"])
        out["upper"] = np.maximum(np.maximum(out["lower"], out["upper"]), out["prediction"])
    return out


# Example: predict_new("new_conditions.csv").head()`;

  const PY_AGREEMENT = String.raw`app_coefficients = SETTINGS["browser"]["model"].get("coefficients")
coefficient_rel = None
if app_coefficients is not None:
    a, b = np.array(notebook_coefficients, dtype=float), np.array(app_coefficients, dtype=float)
    coefficient_rel = math.inf if a.shape != b.shape else float(np.max(np.abs(a - b)) / max(np.max(np.abs(b)), 1e-12))
rows_match = all(results[name]["n"] == SETTINGS["browser"]["evaluation"][name]["pointMetrics"]["n"] for name in SPLITS)
test_rel = float(comparison.loc[comparison["split"] == "test", "relative_difference"].max())
all_rel = float(comparison["relative_difference"].max())
agreement = dict(
    exportVersion=SETTINGS["exportVersion"], modelType=SETTINGS["modelType"], closedForm=SETTINGS["closedForm"],
    rowsMatch=rows_match, preprocessingMaxRelDiff=preprocessing_max_rel, lambdaMatches=lambda_matches,
    coefficientMaxRelDiff=coefficient_rel, testMetricMaxRelDiff=test_rel, allMetricMaxRelDiff=all_rel,
    splitRows={name: len(split_rows[name]) for name in SPLITS})
tolerance = 1e-6
verdict = "agree" if (rows_match and lambda_matches and preprocessing_max_rel <= tolerance and all_rel <= tolerance
                      and (coefficient_rel is None or coefficient_rel <= tolerance)) else "DIFFER"
print(f"Notebook and app {verdict}: largest relative difference {all_rel:.2e} in the metrics"
      + (f", {coefficient_rel:.2e} in the coefficients" if coefficient_rel is not None else "")
      + f" (tolerance for closed-form models {tolerance:g}).")
print("EMS_AGREEMENT " + json.dumps(agreement))`;

  // ---------------------------------------------------------------------------------------------

  function unavailableReason(artifact) {
    if (!artifact || !artifact.model || !artifact.preprocessor) return 'Train a model first (stage 4).';
    if (!SUPPORTED_MODELS.includes(artifact.modelType)) {
      return 'Notebook export is available for linear regression, the polynomial response surface and ridge regression so far; the other models follow.';
    }
    const membership = artifact.experimentRecord && artifact.experimentRecord.splitMembership;
    if (!membership || !SPLITS.every(name => Array.isArray(membership[name]))) {
      return 'This model was opened from a file that does not record which rows were in each split. Train it again (stage 4) to export a notebook.';
    }
    if (artifact.modelType === 'ridge' && artifact.model.kind !== 'ridge') {
      return 'This ridge model was fitted with a penalty (lambda) of zero or less, which the app treats as ordinary least squares. Set lambda above 0 and train again to export a notebook.';
    }
    if (artifact.modelType === 'polynomial' && !Array.isArray(artifact.model.aliasedTerms)) {
      return 'This polynomial model was saved by an earlier version. Train it again (stage 4) to export a notebook.';
    }
    return null;
  }

  // JSON that is safe inside a Python raw triple-single-quoted string: no single quotes at all.
  function pyJson(value, indent) {
    return JSON.stringify(value, null, indent).replace(/'/g, '\\u0027');
  }

  function lines(text) {
    const parts = String(text).split('\n');
    return parts.map((line, i) => i < parts.length - 1 ? `${line}\n` : line);
  }

  function browserModelSummary(artifact) {
    const m = artifact.model;
    if (artifact.modelType === 'polynomial') {
      return { terms: m.terms, aliasedTerms: m.aliasedTerms, intercept: m.base.intercept,
        coefficients: [m.base.intercept, ...m.base.coefficients], degreesOfFreedom: m.base.degreesOfFreedom };
    }
    const summary = { intercept: m.intercept, coefficients: [m.intercept, ...m.coefficients] };
    if (artifact.modelType === 'linear') { summary.aliasedCoefficients = m.aliasedCoefficients || []; summary.degreesOfFreedom = m.degreesOfFreedom; }
    if (artifact.modelType === 'ridge') {
      summary.lambda = m.lambda;
      summary.conformalRows = m.conformal ? m.conformal.rows : null;
      summary.bootstrapModels = Array.isArray(m.bootstrapModels) ? m.bootstrapModels.length : 0;
    }
    return summary;
  }

  function modelSettings(artifact) {
    const m = artifact.model;
    if (artifact.modelType === 'polynomial') return { degree: m.degree, interactions: m.interactions };
    if (artifact.modelType === 'ridge') return { lambda: m.lambda };
    return {};
  }

  function evaluationSummary(artifact) {
    const out = {};
    for (const name of SPLITS) {
      const e = (artifact.evaluation && artifact.evaluation[name]) || {};
      const p = e.pointMetrics || {}, u = e.uncertaintyMetrics || null;
      out[name] = { pointMetrics: { n: p.n, r2: p.r2, rmse: p.rmse, mae: p.mae },
        uncertaintyMetrics: u ? { coverage: u.coverage, meanWidth: u.meanWidth, intervalScore: u.intervalScore } : null };
    }
    return out;
  }

  function buildSettings(artifact) {
    const dataset = artifact.dataset || {};
    const pre = artifact.preprocessor;
    return {
      exportVersion: EXPORT_VERSION,
      app: { name: 'Engineering ML Studio', version: artifact.appVersion || null },
      experimentId: artifact.experimentId || null,
      trainedAt: artifact.createdAt || null,
      dataset: { fileName: dataset.fileName || null, rowCount: dataset.rowCount, columnCount: dataset.columnCount,
        fingerprint: dataset.fingerprint && dataset.fingerprint.value ? dataset.fingerprint.value : null },
      target: artifact.target,
      selectedFeatures: (pre && pre.inputFeatures) || artifact.selectedFeatures || [],
      preprocessConfig: pre.config,
      targetTransform: { type: artifact.targetTransform.type, lambda: artifact.targetTransform.lambda,
        smearingFactor: artifact.targetTransform.smearingFactor },
      modelType: artifact.modelType,
      closedForm: ['linear', 'polynomial', 'ridge'].includes(artifact.modelType),
      modelSettings: modelSettings(artifact),
      seed: (artifact.splitConfig && artifact.splitConfig.seed) || 42,
      splitStrategy: artifact.splitConfig ? artifact.splitConfig.strategy : null,
      uncertainty: { enabled: Boolean(artifact.uncertainty && artifact.uncertainty.enabled),
        level: Number((artifact.uncertainty && artifact.uncertainty.level) || 0.95),
        method: (artifact.uncertainty && artifact.uncertainty.method) || null,
        bootstrapSamples: (artifact.uncertainty && artifact.uncertainty.bootstrapSamples) || null },
      browser: {
        splitSummary: artifact.splitSummary,
        preprocessor: { features: pre.features, outputNames: pre.outputNames },
        model: browserModelSummary(artifact),
        evaluation: evaluationSummary(artifact)
      }
    };
  }

  function mdEscape(text) { return String(text).replace(/([\\`*_[\]<>#|])/g, '\\$1'); }
  function md(text) { return { cell_type: 'markdown', metadata: {}, source: lines(text) }; }
  function code(text) { return { cell_type: 'code', execution_count: null, metadata: {}, outputs: [], source: lines(text) }; }

  // options: { embedData: { headers: [...], rows: [ {header: value} ] } | null, exportedOn: 'YYYY-MM-DD' (tests) }
  function buildNotebook(artifact, options) {
    options = options || {};
    const reason = unavailableReason(artifact);
    if (reason) throw new Error(reason);
    const settings = buildSettings(artifact);
    const membership = artifact.experimentRecord.splitMembership;
    // splitMembership holds file line numbers (row position + 2: one header line, counting from 1).
    const splitRows = Object.fromEntries(SPLITS.map(name => [name, membership[name].map(line => line - 2)]));
    const embed = options.embedData && Array.isArray(options.embedData.rows) ? options.embedData : null;
    const fileName = settings.dataset.fileName || 'data.csv';
    const modelLabel = { linear: 'linear regression', polynomial: 'polynomial response surface', ridge: 'ridge regression' }[artifact.modelType];
    const modelCells = MODEL_CELLS[artifact.modelType];

    const dataNotice = embed
      ? `**This notebook contains your data**: all ${embed.rows.length} rows of \`${fileName}\`, as you chose when exporting. Store and share it as you would the data.`
      : `**This notebook contains no rows of your data.** It reads \`${fileName}\` from the folder it is in (set \`CSV_PATH\` below if the file is elsewhere) and checks the columns, the row count and the file's fingerprint against the ones recorded at training. It does contain the column names and the fitted preparation values (means, standard deviations, category names) and coefficients, as a saved model does.`;

    const intro = `# ${mdEscape(settings.target)}: ${modelLabel}, repeated in Python

Exported from Engineering ML Studio ${settings.app.version || ''} on ${options.exportedOn || new Date().toISOString().slice(0, 10)}${settings.experimentId ? `, experiment \`${settings.experimentId}\`` : ''}.

This notebook repeats your Project analysis with pandas, NumPy and scikit-learn: the same CSV, inputs and
target; the same training, validation and test rows; the same preparation rules; the same model and settings;
the same metrics and prediction intervals. The app's own results are written in alongside, and section 7
compares them.

${dataNotice}

**Running it.** In local Jupyter (\`python -m pip install numpy pandas scikit-learn scipy jupyterlab\`) the data
stays on your computer. Uploading this notebook and the CSV to Google Colab sends them to Google.

**How close to the app?** Linear regression, the polynomial response surface and ridge regression have
closed-form solutions, so the notebook and the app agree to round-off (the check below uses 1e-6 relative). To
get there the notebook follows the app's own rules where scikit-learn's defaults differ: how cells are read as
numbers or as missing, the population standard deviation for scaling, the order of categories, the polynomial
terms and the rule for dropping aliased terms. On very badly conditioned inputs (for example unscaled powers of
quantities of very different size) the two calculations can still part company, and section 7 then says so. The
tuning search is not repeated: the notebook uses the settings
the app chose. Cross-validation is not repeated either.`;

    const settingsCell = [
      '# Settings written by Engineering ML Studio. Change CSV_PATH if the CSV is not next to this notebook.',
      `CSV_PATH = Path(${JSON.stringify(fileName)})`,
      'REQUIRE_SAME_FILE = True   # stop if the CSV differs from the one the model was trained on',
      `SETTINGS = json.loads(r'''${pyJson(settings, 1)}''')`
    ].join('\n');
    const splitCell = [
      '# Which rows were in each split: positions in the CSV, 0 = first data row (line 2 of the file).',
      `SPLIT_ROWS = json.loads(r'''${pyJson(splitRows)}''')`,
      embed
        ? `EMBEDDED_DATA = json.loads(r'''${pyJson({ headers: embed.headers, rows: embed.rows.map(row => embed.headers.map(h => row[h] == null ? '' : String(row[h]))) })}''')`
        : 'EMBEDDED_DATA = None   # the data are read from CSV_PATH'
    ].join('\n');

    const cells = [
      md(intro),
      code(PY_IMPORTS),
      md('## Settings from the app\n\nEverything the app recorded about this analysis, and the rows in each split. The `browser` part holds the app\'s results, for the comparison in section 7.'),
      code(settingsCell),
      code(splitCell),
      md('## 1. Read the CSV as the app does'),
      code(PY_READ),
      code(PY_NUMBERS),
      md(`## 2. The split\n\nThe rows the app put in each set${settings.splitStrategy ? ` (strategy: ${settings.splitStrategy}, seed ${settings.seed})` : ''}. The model learns from the training rows; the validation rows were used to choose settings${['ridge'].includes(artifact.modelType) ? ' and to calibrate the intervals' : ''}; the test rows are the final, independent check.`),
      code(PY_SPLIT),
      md('## 3. Preparing the inputs\n\nMissing values, category encoding and scaling, fitted on the training rows and applied unchanged to the validation and test rows. The table compares each fitted value with the app\'s.'),
      code(PY_PREPROCESS),
      md('## 4. Target transformation'),
      code(PY_TARGET)
    ];
    if (artifact.modelType === 'linear' || artifact.modelType === 'polynomial') cells.push(code(PY_OLS));
    cells.push(md(modelCells.markdown), code(modelCells.code),
      md('## 6. Results: notebook and app side by side\n\nR², RMSE and MAE on the original scale of the target, and the coverage and mean width of the prediction intervals, for each split. `relative_difference` compares the notebook with the app.'),
      code(PY_EVALUATE),
      md('## 7. Agreement with the app'),
      code(PY_AGREEMENT),
      md('## 8. Predict new rows\n\n`predict_new(path)` reads a CSV with the same input columns, prepares it with the rules fitted above and returns the predictions (and intervals, if they were switched on). Rows are numbered from 1, the first data row.'),
      code(PY_PREDICT_NEW));

    return {
      cells: cells.map((cell, i) => ({ id: `ems-${String(i + 1).padStart(2, '0')}`, ...cell })),
      metadata: {
        kernelspec: { display_name: 'Python 3', language: 'python', name: 'python3' },
        language_info: { name: 'python', version: '3.x' },
        engineering_ml_studio: { exportVersion: EXPORT_VERSION, modelType: artifact.modelType, dataEmbedded: Boolean(embed) }
      },
      nbformat: 4,
      nbformat_minor: 5
    };
  }

  function suggestedFileName(artifact) {
    const base = String((artifact.dataset && artifact.dataset.fileName) || 'analysis').replace(/\.csv$/i, '');
    return `${base}_${artifact.modelType}.ipynb`;
  }

  global.EMSNotebookExport = Object.freeze({ EXPORT_VERSION, SUPPORTED_MODELS, unavailableReason, buildNotebook, suggestedFileName });
})(typeof window !== 'undefined' ? window : globalThis);
