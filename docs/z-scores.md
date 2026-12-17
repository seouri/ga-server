# Growth z-scores

A note on the z-score lanes of the chronology page (`ga ui`) and on the BMI GA computes (also in the `vitals` tool and `health_summary`): how the numbers are computed, and how readings that are probably errors are kept out of them.

Back to [clinical methods](clinical-methods.md).

## What is shown

For a person under 20 whose sex and birth date are in the record, the Measurements section has a "Weight z-score" lane and a "Height z-score" lane: one point for each clinic weight and each clinic height. A z-score says how far a reading is from the median for children of that age and sex, in standard deviations.

The z-scores are GA's own computation. They are worked out when the page is drawn and are not stored in the record. Hovering a point says so; clicking it opens the reading it was computed from.

## How a z-score is computed

- **References**, as the CDC recommends for the United States: the WHO Child Growth Standards from birth to 24 months, the CDC 2000 growth charts from 2 to 20 years. No z-score is given past 240 months, without the person's sex and birth date, or for a sex other than male or female (the references have only those two).
- **Method**: the LMS method. z = ((x / M)^L - 1) / (L x S), or ln(x / M) / S when L is 0. Age in months is days / 30.4375, and L, M and S are interpolated linearly between the two table rows around that age: WHO's rows are whole months (0 to 24), the CDC's are at mid-month ages, a month apart (24, 24.5, 25.5, ... 239.5, 240). For WHO weight, a z beyond 3 or -3 is measured in units of the distance between the 2nd and 3rd standard deviations, as WHO specifies.
- **Age** is counted in whole days from the birth date to the date of the reading as written.
- **Height** is taken as recorded, lying or standing. The record often says which: LOINC 8306-3 is length lying (recumbent), 8302-2 is body height, which does not say. GA does not use this distinction yet. The WHO standard under 24 months is for length lying, the CDC 2000 charts from 2 years for height standing, and a child's length lying is about 0.7 cm more than the same child's height standing (WHO's own adjustment). So a standing height under 2 years reads about 0.7 cm low, and a length lying after 2 years (common at the 2-year visit) reads about 0.7 cm high: for a 2-year-old, roughly 0.2 SD.
- **At 24 months the reference changes** from WHO (through day 730, under 24.0 months) to CDC 2000 (from day 731; an age of exactly 24.0 months is the CDC's, and WHO's month-24 row only bounds the interpolation). The two references differ, so the same child reads a little differently on the two: a jump of a few tenths of a standard deviation at 2 years is expected and is not a change in the child (for a girl of 12 kg, z 0.36 on day 730 and -0.04 on day 731).

Code: `growthZ` in `src/growth.ts`. Reference parameters: the CDC's own data files in `config/growth/`, kept byte for byte as cdc.gov serves them ([its README](../config/growth/README.md): sources, checksums, terms).

## BMI

- **Computed BMI**: weight (kg) / height (m)². GA computes one from each clinic weight (never Apple Health's home weights) and a clinic height, on a day the clinic recorded no BMI of its own (a recorded BMI is shown as recorded). A child's height changes month to month, so from 2 to 20 years (and when the birth date is unknown) the height must be of the same day; an adult's weight takes the nearest height within 365 days on either side. No BMI is computed under 2 years: the CDC uses weight-for-length there, not BMI. Units are converted exactly (pounds, ounces, grams, inches, meters) and the BMI computed from the exact values, shown to 0.1. On the page it is drawn in the BMI lane beside recorded ones. A weight or height whose z-score is set aside as a probable error (below) gives no BMI, on the page and in the tools alike. Only a recorded BMI in kg/m2 on a clinic day stops GA computing one (a BMI percentile or an Apple Health BMI does not). In the `vitals` tool (name `bmi`) it is a row of kind `computed` whose `source` names the dates of the weight and height and whose `ids` are their records; `health_summary` shows it as the latest clinic BMI when it is newer than the latest recorded one.
- **BMI-for-age, 2 to 20 years**: the CDC's extended BMI-for-age charts (2022), the method of the CDC's current SAS program. At or below the 95th percentile, GA uses the LMS z-score and percentile of the 2000 BMI-for-age charts (the 2022 file holds the same L, M and S). Above it: percentile = 90 + 10 x Φ((BMI - P95) / sigma), with P95 from the LMS at z 1.645 and sigma = 0.3728 + 0.5196 x age - 0.0091 x age² for boys, 0.8334 + 0.3712 x age - 0.0011 x age² for girls (age in years); z is the normal quantile of that percentile, at most 8.21: the CDC's SAS program sets the extended z to 8.21 at its top, and so does GA (such a BMI is always flagged as implausible, below). The 2000 charts are not meant for use above the 97th percentile; the extended ones keep a very high BMI measurable. Age, interpolation and the 240-month end are handled as for weight and height. On the page: the "BMI z-score" lane, from recorded and computed BMIs, screened like the other z-scores; in `vitals`: `forAge` with `z`, `percentile` and `implausible`. GA gives no weight category (healthy weight, overweight, obesity): the z-score and percentile only.
- **Plausible-value limits for BMI**: the CDC SAS program's, on the modified z-score (from the LMS parameters, as for weight): below -4 or above 8; a value at a limit stands.

## Screening out probable errors

Hospital records contain mistakes: a weight typed with the decimal point in the wrong place, pounds entered as kilograms, one child's reading filed under another. A z-score makes such a mistake obvious, and one such point distorts the picture of a child's growth. So before the z-scores are drawn they are screened, and a point that fails is not drawn as a value.

**These rules are heuristics. They are expected to change as more records are seen. There will always be some rule of this kind; this section is where the rule in force is written down.**

The rules in force:

1. **Outside the published limits for a plausible value.** Each reference's own program flags biologically implausible values, and GA uses its limits:
   - **Under 24 months (WHO)**, on the z-score: weight below -6 or above 5; length or height below -6 or above 6. These are the flags of WHO's own `anthro` package (`fwei`: zwei < -6 or zwei > 5; `flen`: abs(zlen) > 6). The CDC's SAS program for the WHO charts lists the same limits but flags a value at exactly 5 or 6 as well; GA follows WHO's package, so a value at a limit stands.
   - **From 2 to 20 years (CDC 2000)**, on the CDC's *modified* z-score: weight below -5 or above 8; height below -5 or above 4; BMI below -4 or above 8 (the cut points of the CDC's SAS program, changed in 2016). The modified z-score is the distance of the value from the median M in units of half the distance from M to the value at z = +2 (for a value above M) or z = -2 (below M): (x - M) / (0.5 x (M x (1 + 2LS)^(1/L) - M)) above, (x - M) / (0.5 x (M - M x (1 - 2LS)^(1/L))) below. The ordinary LMS z-score cannot reach far into the tails (it is bounded at some ages), so it cannot tell a value ten times too large from a merely high one; the modified z-score can.

   These limits are wide on purpose: they catch mistyped values and wrong units, not unusual children. A very small newborn (weight z about -5.9) or a teenager with severe weight loss (z about -4.6) stands.
2. **A jump of 2 standard deviations within a year.** Going through the readings oldest first, a z-score that differs by 2 or more from the last accepted z-score is set aside, when that accepted reading is no more than 365 days older. The comparison is always with the last reading that passed, never with one that was set aside, so the reading after an error is judged against the last good one. One exception: when two readings in a row are set aside by this rule and agree with each other (they differ by less than 2, within 365 days), they stand, and the reading they both moved away from is set aside instead. So one wrong reading, first in a series or not, does not set aside every real reading after it.

**What happens to a point that is set aside:**

- It is not drawn as a value. A small red question mark is drawn in its place, at mid-lane (its height on the lane means nothing).
- Hovering the mark gives the reason, with the numbers. Clicking it opens the reading.
- It does not take part in the lane's scale or in the screening of later points.
- Nothing is removed from the record. The reading itself stays where it was, including in its own Weight or Height lane, where a value far outside the others is drawn at the lane's edge.

Code: the limits `IMPLAUSIBLE` and `flag`, `screenZ` and its thresholds `Z_SCREEN`, in `src/growth.ts`. To change a rule, change it there, update this section and the tests in `tests/growth.test.ts`.

## What the screening does not do

- It does not correct anything, and it does not guess what the reading should have been.
- It cannot tell an error from a real, rapid change. A child who truly loses or gains 2 standard deviations in a year (severe illness, or recovery from it) will have the first reading after the change set aside; if the next reading agrees with it, both stand and the last reading before the change is set aside instead. The question mark means "look at this reading", not "this reading is wrong".
- The first reading of a series has nothing before it to be compared with, so only the plausible-value limits apply to it. If the first reading is the wrong one and is within those limits, the next reading is judged against it and set aside; the one after that, if it agrees with the next, outvotes the wrong first reading (rule 2). A wrong reading followed by a single reading and then a gap of more than a year is not caught.
- It does not know about premature birth. Age is counted from the birth date, never corrected for gestation, so a preterm baby's early z-scores are very low, and the catch-up that follows can be set aside as a jump. It does not know about conditions that change growth either (malnutrition, eating disorders, short-stature syndromes, growth hormone treatment): their real readings can fall outside the expected pattern and be set aside. In both cases the question mark means "look at this reading", not "this reading is wrong".
- It applies to the z-score lanes only. Weight, height and the other lanes show every reading as recorded; the BMI lane, and the `vitals` tool, leave out only a BMI GA would compute from a weight or height that was set aside.

## Sources and validation

- **Plausible-value limits**: WHO, `anthro` R package (the WHO Child Growth Standards software), documentation of `anthro_zscores`, https://cran.r-project.org/web/packages/anthro/anthro.pdf; CDC, "SAS Program for WHO Growth Charts", https://www.cdc.gov/growth-chart-training/hcp/computer-programs/sas-who.html; CDC, "SAS Program for CDC Growth Charts" (Table 2, flags on the modified z-score), https://www.cdc.gov/growth-chart-training/hcp/computer-programs/sas.html; CDC, "Modified z-scores in the CDC growth charts" (definition and worked example), https://www.cdc.gov/growth-chart-training/media/pdfs/Modified-Z-scores-508.pdf.

- **Parameters**: the CDC's data files, unchanged: the CDC 2000 weight-for-age and stature-for-age tables (`wtage.csv`, `statage.csv`) from https://www.cdc.gov/growthcharts/cdc-data-files.htm, the WHO weight-for-age and length-for-age tables the CDC hosts (one file per sex) from https://www.cdc.gov/growthcharts/who-data-files.htm, and the extended BMI-for-age table (`bmi-age-2022.csv`, with sigma) from https://www.cdc.gov/growthcharts/extended-bmi-data-files.htm. Sources, download date and SHA-256 checksums: `config/growth/README.md`.
- **Validation**: `tests/growth.test.ts` checks the files' checksums, then checks the computation against the percentiles the same files publish: at every row of the CDC 2000 tables, the 3rd, 50th and 97th percentiles give z -1.881, 0 and 1.881, and at every month under 24 of the WHO tables, the 2.3rd, 50th and 97.7th percentiles give z -2, 0 and 2 (to within 0.0001), for both sexes and both measures. At every row of the extended BMI table to 240 months, each published percentile (3rd to 99.99th) gives that percentile (to within 0.005) and each published z column (-2 to 5) gives that z (to within 0.0005); the CDC's worked example (a boy of 50.5 months, BMI 22.6: 99.7683rd percentile) is checked to four decimals. A value halfway between two rows checks the interpolation.
- **Comparison with the CDC's and WHO's own programs** (December 2026, not kept as tests): on six sample cases of the CDC SAS program's output, GA's CDC 2000 z-scores agree to five decimals; on six of WHO Anthro's (printed to two decimals), GA's WHO z-scores differ by at most 0.006. WHO Anthro uses WHO's tables by day of age; the CDC's WHO files are by month: GA interpolates between months, which accounts for that small difference. The cases came from the test files of the CDC's `CDCAnthro` R package; nothing of that package is in GA.
