"""R4 blocks and eligibility using recognised historical credit."""

from .r2_rules import prepare_continuous_blocks
if __package__ == "backend.rules":
    from ..programme_requirements import PROGRAMME_REQUIREMENTS
else:
    from programme_requirements import PROGRAMME_REQUIREMENTS


def completed_r1_inpatient_at_imh(person, planned_months=0):
    return planned_months + sum(
        m["status"] == "expected" and m.get("requirement_id") == "r1.inpatient_psychiatry"
        and m["institution"] == "IMH" for m in person["months"]) >= PROGRAMME_REQUIREMENTS["R1"]["Inpatient Psychiatry"]["months"]


def prepare_blocks(person, options, blockers):
    completed_at_imh = completed_r1_inpatient_at_imh(person)

    def option_allowed(option):
        return not (completed_at_imh and option["requirement_id"] == "r4.inpatient_psychiatry"
                    and option["institution"] == "IMH")

    return prepare_continuous_blocks(person, options, blockers, year="R4", option_allowed=option_allowed)
