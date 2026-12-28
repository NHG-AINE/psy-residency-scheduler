"""Synthetic schedules and resident histories shared by backend tests."""

from copy import deepcopy

from programme_requirements import PROGRAMME_REQUIREMENTS
from tests.catalogue_fixtures import INSTITUTIONS
from tests.workbook_fixtures import parse_incoming_intake


def resident(months, year="R1", sheet="History", row=3):
    return {"name": "Alex Example", "mcr": "M001", "residency_year": year,
            "source": {"sheet": sheet, "row": row}, "match_status": "matched",
            "postings": [{"month": month, "value": value,
                          "status": "blank" if value is None else "loa" if value == "LOA" else "posting",
                          "source": {"sheet": sheet, "row": row, "column": str(i)}}
                         for i, (month, value) in enumerate(months)]}


def ledger_book(history, planning="2027-07"):
    roster = resident([], "R4", "Planning")
    labels = [("R1", "TTSH General Medicine"), ("R1", "NNI Neurology"),
              ("R1", "NUH Medicine & Neurology"), ("R1", "IMH Inpatient Psychiatry"),
              ("R3", "IMH Continuity Clinic"), ("R3", "TTSH Continuity Clinic"),
              ("R4", "IMH Emergency Psychiatry"), ("R2", "TTSH Geriatric Psychiatry")]
    return {"target_year": int(planning[:4]), "months": [{"month": planning}], "residents": [roster],
            "annual_sheets": [{"residents": history}, {"residents": [roster]}], "histories": [], "issues": [],
            "postings": {"core": [{"posting": label, "residency_year": year,
                                    "source": {"sheet": "Reference", "row": i}} for i, (year, label) in enumerate(labels)],
                         "electives": []}}


def r1_book(size=1):
    workbook = parse_incoming_intake([("New Resident", "NEW", "R1", 2027)]
        + [(f"Resident {n}", None, "R1", 2027) for n in range(2, size + 1)])
    workbook["residents"] = workbook["residents"][:size]
    for person in workbook["residents"]:
        for month in person["postings"]:
            month.update(status="blank", value=None)
    workbook["issues"], workbook["requests"] = [], []
    workbook["annual_sheets"] = [{"residents": workbook["residents"]}]
    workbook["histories"] = []
    core = []
    for posting, rule in PROGRAMME_REQUIREMENTS["R1"].items():
        for institution in INSTITUTIONS["R1"][posting]:
            core.append({"residency_year": "R1", "posting": f"{institution} {posting}",
                         "duration_months": str(rule["months"]), "max": None,
                         "remarks": "To be completed in the " + ("second" if posting == "Inpatient Psychiatry" else "first") + " 6 months of R1",
                         "source": {"sheet": "Postings", "row": len(core) + 2}})
    workbook["postings"] = {"core": core, "electives": []}
    return workbook


def set_history(workbook, values):
    person = workbook["residents"][0]
    person.update(name="Alex Example", mcr="M001", intake="2026", residency_year="R1")
    history = resident([(f"{2026 + (i + 6) // 12}-{(i + 6) % 12 + 1:02d}", value) for i, value in enumerate(values)], "R1")
    workbook["annual_sheets"].insert(0, {"residents": [history]})
    return history


def leave_after(workbook, active_months):
    for month in workbook["residents"][0]["postings"][active_months:]:
        month.update(status="loa", value="LOA")


def r2_book(size=1, mixed=False):
    workbook = r1_book()
    values = ["TTSH General Medicine"] * 4 + ["NNI Neurology"] * 2
    if not mixed:
        values += ["IMH Inpatient Psychiatry"] * 6
    history = set_history(workbook, values)
    for month in history["postings"]:
        month["month"] = month["month"].replace("2026", "2025").replace("2027", "2026")
    workbook["residents"][0]["residency_year"] = "R1,R2" if mixed else "R2"
    for name, rule in PROGRAMME_REQUIREMENTS["R2"].items():
        if name == "Elective":
            continue
        for site in INSTITUTIONS["R2"][name]:
            workbook["postings"]["core"].append({"residency_year": "R2", "posting": f"{site} {name}",
                "duration_months": str(rule["months"]), "source": {"sheet": "Postings", "row": len(workbook["postings"]["core"]) + 2}})
    workbook["postings"]["electives"] = [{"residency_year": "R2", "institution": "IMH", "elective": title,
        "source": {"sheet": "Postings", "row": 100+i}, "remarks": []} for i,title in enumerate(("ANDS", "Addiction Medicine"))]
    for i in range(1,size):
        person = deepcopy(workbook["residents"][0])
        person.update(name=f"Example {i}", mcr=f"M00{i+1}", source={"sheet":"Planning", "row":i+3})
        for month in person["postings"]:
            month["source"] = {**person["source"], "column":month["source"]["column"]}
        workbook["residents"].append(person)
        past = deepcopy(history)
        past.update(name=person["name"], mcr=person["mcr"], source={"sheet":"History", "row":i+3})
        for month in past["postings"]:
            month["source"] = {**past["source"], "column":month["source"]["column"]}
        workbook["annual_sheets"][0]["residents"].append(past)
    return workbook


def r3_book(size=1, complete_r2=True):
    book = r2_book(size)
    for site in INSTITUTIONS["R3"]["Continuity Clinic"]:
        book["postings"]["core"].append({"residency_year": "R3", "posting": f"{site} Continuity Clinic",
            "duration_months": "12", "source": {"sheet": "Postings", "row": 200 + len(book["postings"]["core"])}})
    for person in book["residents"]:
        person["residency_year"] = "R3"
        if complete_r2:
            labels = ["IMH ANDS (Elective)"] * 3 + ["IMH Geriatric Psychiatry"] * 3 + ["IMH Child & Adolescent Psychiatry"] * 3 + ["IMH Addiction Medicine"] * 3
            past = resident([(f"{2026 + (i + 6) // 12}-{(i + 6) % 12 + 1:02d}", label) for i, label in enumerate(labels)], "R2", "R2 history", person["source"]["row"])
            past.update(name=person["name"], mcr=person["mcr"])
            book["annual_sheets"].append({"residents": [past]})
    return book


def add_r4_catalogue(book):
    for name, rule in PROGRAMME_REQUIREMENTS["R4"].items():
        for site in INSTITUTIONS["R4"][name]:
            book["postings"]["core"].append({"residency_year": "R4", "posting": f"{site} {name}",
                "duration_months": "3", "source": {"sheet": "Postings", "row": 300 + len(book["postings"]["core"])}})


def _shift_history_back_one_year(book):
    for sheet in book["annual_sheets"]:
        for past in sheet["residents"]:
            if past is book["residents"][0]:
                continue
            for month in past["postings"]:
                month["month"] = str(int(month["month"][:4]) - 1) + month["month"][4:]


def r4_book():
    book = r3_book()
    add_r4_catalogue(book)
    _shift_history_back_one_year(book)
    book["annual_sheets"].append({"residents": [resident(
        [(f"{2026 + (i + 6) // 12}-{(i + 6) % 12 + 1:02d}", "TTSH Continuity Clinic") for i in range(12)],
        "R3", "Clinic")]})
    book["residents"][0]["residency_year"] = "R4"
    return book


def r5_book():
    book = r4_book()
    _shift_history_back_one_year(book)
    labels = ["NUH Inpatient Psychiatry"] * 3 + ["SGH Consultation Liaison Psychiatry"] * 3 + ["IMH Emergency Psychiatry"] * 3 + ["IMH Forensic Psychiatry"] * 3
    book["annual_sheets"].append({"residents": [resident(
        [(f"{2026 + (i + 6) // 12}-{(i + 6) % 12 + 1:02d}", label) for i, label in enumerate(labels)], "R4", "R4 history")]})
    for name, sites in (("Geriatric Psychiatry", ("IMH", "CGH", "NUH")),
                        ("Child & Adolescent Psychiatry", ("IMH", "NUH", "KKH"))):
        for site in sites:
            book["postings"]["core"].append({"residency_year": "R5", "posting": f"{site} {name}",
                "duration_months": "3", "source": {"sheet": "Postings", "row": 600 + len(book["postings"]["core"])}})
    book["postings"]["electives"].append({"residency_year": "R5", "institution": "IMH", "elective": "Forensic Psychiatry", "remarks": [],
        "source": {"sheet": "Postings", "row": 500}})
    book["residents"][0]["residency_year"] = "R5"
    return book


COMBINED = "r5.child_geriatric_psychiatry"
CHILD = "r5.child_adolescent_psychiatry"
GERI = "r5.geriatric_psychiatry"
COMBINED_LABEL = "NUH Child and Geriatric Psychiatry"


def combined_book():
    book = r5_book()
    book["postings"]["core"].append({"residency_year": "R5", "posting": COMBINED_LABEL,
        "duration_months": "6", "max": "1", "source": {"sheet": "Postings", "row": 900}})
    return book


def add_r5_history(book, months):
    _shift_history_back_one_year(book)
    book["annual_sheets"].append({"residents": [resident(months, "R5", "R5 history")]})
