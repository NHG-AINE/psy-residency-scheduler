# Historical posting matching

## Scope

The scheduler matches the posting names in the workbook to the Postings catalogue.
It covers all annual sheets in the upload, whichever planning year is selected on the timetable.

Each entry keeps its original wording, recorded R-year, monthly status and source cells.
The requirements ledger handles training credit, completion and outstanding requirements.

## Automatic matching rules

Compare the full posting name, ignoring capitalisation and extra spaces. Treat `&` and
`and` as equivalent. Ignore `(North)`, `(South)`, `(East)` and `(West)` when comparing
names. For example, `IMH General Psychiatry (East)` matches `IMH General Psychiatry`.
In `IMH Adult Neurodevelopmental Disorders Service (ANDS)`, `(ANDS)` remains part of the name.

Read `(Elective)` and `(Remediation)` separately because they affect which postings are
eligible. Other wording differences or damaged text must be corrected in the workbook. A partial
name match or an extra trailing `Psychiatry` is insufficient.

1. If the label includes `(Elective)`, consider only electives. Otherwise, keep both
   core and elective candidates.
2. Check all recorded R-years together. For `R2,R3`, an exact match in either year is
   in scope. If neither year has a match, check years below the highest recorded year.
   If the recorded years already have competing matches after applying the category
   preference below, flag the entry in Issues.
3. For remediation, start with the earlier years directly. A resident recorded as
   `R2,R3` can match R1 or R2. A resident recorded only as R1 has no earlier year to check.
4. Within the eligible years, choose the sole core match if there is one. If there
   are no core matches, choose the sole elective match. Multiple eligible core
   matches still need review, even if there is only one elective.
5. Flag the entry in Issues if the recorded R-year is missing or if a matching
   catalogue entry has an unknown or mixed R-year. Never automatically select a
   posting above the highest recorded year.

If the catalogue contains no elective entries, the matcher has no elective candidates.
The workbook still needs a `Postings` or `Posting` sheet.
