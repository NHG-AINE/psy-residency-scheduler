"""Workbook inputs shared by backend tests."""

from datetime import datetime
from io import BytesIO

from openpyxl import Workbook

from workbook_import import parse_workbook


def workbook_bytes(edit=None):
    w = Workbook()
    w.remove(w.active)
    for year, offset, h in ((2026, 2, 3), (2027, 4, 2)):
        s = w.create_sheet(f"Jul {year} - Jun {year + 1}")
        for col, label in enumerate(("Name", "MCR No.", "Residency Year"), offset):
            s.cell(h, col, label)
        for i in range(12):
            col = offset + 3 + i
            s.cell(h - 1, col, datetime(year + (i + 6) // 12, (i + 6) % 12 + 1, 1))
            s.cell(h, col, "7 Jul - 5 Aug (original display text)")
            s.cell(h + 1, col, "LOA" if i == 0 else "Posting")
        for col, value in enumerate(("Example Resident", "M12345A", "R2,R3"), offset):
            s.cell(h + 1, col, value)
        if year == 2027:
            s.cell(h - 1, offset + 15, "Remarks")
            s.merge_cells(start_row=h - 1, end_row=h, start_column=offset + 15, end_column=offset + 15)
            s.cell(h + 1, offset + 15, "Preserved merged header remark")
            s.merge_cells(start_row=h + 1, end_row=h + 1, start_column=offset + 4, end_column=offset + 5)
    s = w.create_sheet("Request")
    s.append(["Name", "MCR No.", "Residency Year", "Posting Request", "Period", "Remarks"])
    s.append(["Example Resident", "M12345A", "R2,R3", "Free text request", "Either Jul or Oct", "Unconfirmed"])
    s = w.create_sheet("Postings")
    s.append(["R2 Electives", None, None, "Residency Year", "Core Posting", "Duration (Months)", "Max", "Remarks"])
    s.append(["Raw elective note", None, None, "R2", "Core example", 3, 2, "Original condition"])
    if edit:
        edit(w)
    s.append([None, None, None, None, "Standalone posting", 6])
    stream = BytesIO()
    w.save(stream)
    return stream.getvalue()


STRUCTURED_HEADERS = ("R-year", "Type", "Institution", "Posting", "Duration (months)",
                      "Allowed block lengths", "Fulfils requirements", "Additional requirement",
                      "Additional credit (months)", "Max", "Remarks")
STRUCTURED_ROWS = [
    ("R1", "Core", "TTSH", "General Medicine", 4, "2; 4", "General Medicine", None, None, 8,
     "To be completed in the first 6 months of R1"),
    ("R1", "Core", "NUH", "Medicine & Neurology", 6, 6, "General Medicine; Neurology"),
    ("R2", "Core", "IMH", "Addiction Medicine", 3, 3, "Addiction Medicine", None, None, 0),
    ("R2", "Elective", "IMH", "Addiction Medicine", 3, 3, "Elective"),
    ("R5", "Core", "IMH", "Child and Geriatric Psychiatry", 6, 6,
     "Child and Adolescent Psychiatry; Geriatric Psychiatry"),
    ("R5", "Elective", "IMH", "Child and EPIP", 6, 6, "Elective", "Child and Adolescent Psychiatry", 3),
    ("R5", "Elective", "IMH", "General Psychiatry", 6, "3; 6", "Elective"),
    ("R5", "Elective", "NUH", "General and Community Psychiatry", 6, 6, "Elective"),
    ("R5", "Elective", "TTSH", "Psychogeriatrics", 3, 3, "Elective"),
    ("R5", "Elective", "IMH", "Unsupported elective", 6, 6, "Elective", None, None, None,
     "(which will meet an additional core requirement)"),
]


def structured_workbook_bytes(edit=None, *, posting_sheet="Postings", request_sheet="Requests", reorder=False):
    def populate(w):
        w["Request"].title = request_sheet
        w.remove(w["Postings"])
        sheet = w.create_sheet(posting_sheet)
        for values in [STRUCTURED_HEADERS, *STRUCTURED_ROWS]:
            padded = [*values, *([None] * (len(STRUCTURED_HEADERS) - len(values)))]
            sheet.append(list(reversed(padded)) if reorder else padded)
        if edit:
            edit(w)
    return workbook_bytes(populate)


def parse_incoming_intake(rows, history_placeholder=False):
    def edit(w):
        sheet = w["Jul 2027 - Jun 2028"]
        sheet.title = "Jul planning"  # The month headings, not the title, define intake.
        sheet["C2"] = "Residency Intake"
        for row, (name, mcr, year, intake) in enumerate(rows, 3):
            for column, value in zip((4, 5, 6, 3), (name, mcr, year, intake)):
                sheet.cell(row, column).value = value
        if history_placeholder:
            history = w["Jul 2026 - Jun 2027"]
            history["A3"] = "Residency Intake"
            history["A4"], history["B4"], history["C4"], history["D4"] = 2026, "Resident 1", None, "R1"
    return parse_workbook(workbook_bytes(edit))


def history_review_workbook():
    def resident(name, mcr, row, months):
        return {"name": name, "mcr": mcr, "residency_year": "R3", "match_status": "matched",
                "source": {"sheet": "Earlier", "row": row},
                "postings": [{"month": month, "value": value, "status": "posting" if value else "blank",
                              "source": {"sheet": "Earlier", "row": row, "column": chr(70 + i)}}
                             for i, (month, value) in enumerate(months)]}
    return {"histories": [{"residents": [resident("Alex Example", "M001", 3, [
        ("2025-05", "Old department (Elective)"), ("2025-06", "Old department (Elective)")])]},
        {"residents": [resident("Alex Example", " m001 ", 7, [("2025-07", "Old department (Elective)"),
            ("2025-08", None), ("2025-09", "Old department (Elective)")])]}],
        "issues": [], "postings": {"core": [{"posting": "SITE Department", "residency_year": "R2",
            "duration_months": "3", "remarks": None, "source": {"sheet": "Reference", "row": 3}}],
        "electives": [{"institution": "SITE", "elective": "Department", "residency_year": "R2",
            "remarks": [], "source": {"sheet": "Reference", "row": 4, "column": "A"}},
            {"institution": "OTHER", "elective": "Other Department", "residency_year": "R5",
             "remarks": [], "source": {"sheet": "Reference", "row": 5, "column": "B"}}]}}
