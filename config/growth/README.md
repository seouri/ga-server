# Growth reference tables

GA computes a child's weight-for-age and height-for-age z-scores (`src/growth.ts`, described in [docs/z-scores.md](../../docs/z-scores.md)) from the **WHO Child Growth Standards** under 24 months and the **CDC 2000 growth charts** from 2 to 20 years, as the CDC recommends for the United States, and BMI-for-age from 2 to 20 years from the **CDC extended BMI-for-age charts (2022)**. The L, M and S parameters are read from the seven files here.

Every file is **byte for byte** the file cdc.gov serves: UTF-8 BOMs, CR LF line endings and header rows are kept. Never re-save, re-encode or edit them; `.gitattributes` marks them `-text` so git leaves their bytes alone, and `tests/growth.test.ts` checks the checksums below. To update them, download the files again from the pages below and update the checksums.

Downloaded 2026-12-10.

## CDC 2000 growth charts, 2 to 20 years

Page: https://www.cdc.gov/growthcharts/cdc-data-files.htm ("Percentile Data Files with LMS Values"). Files: `https://www.cdc.gov/growthcharts/data/zscore/<name>`.

| File | Table | Ages (months) | SHA-256 |
|---|---|---|---|
| `wtage.csv` | Weight-for-age, 2 to 20 years | 24, 24.5, 25.5, ... 239.5, 240 (218 rows per sex) | `3406c9d125bcb69c062a9e84eb8c0209bfe9346542bdc1d308643750dcc241b7` |
| `statage.csv` | Stature-for-age, 2 to 20 years | the same | `45130d2a9d7c50c54a47e7ba626b66c61d4554bc2d901198cedd9419a53f7251` |

Columns: `Sex` (1 male, 2 female), `Agemos`, `L`, `M`, `S`, then percentiles `P3` to `P97`.

## CDC extended BMI-for-age charts (2022), 2 to 20 years

Page: https://www.cdc.gov/growthcharts/extended-bmi-data-files.htm ("Selected percentiles and z-scores with LMS and sigma parameters"). File: `https://www.cdc.gov/growthcharts/data/extended-bmi/bmi-age-2022.csv`.

| File | Ages (months) | SHA-256 |
|---|---|---|
| `bmi-age-2022.csv` | 24, 24.5, 25.5, ... 239.5, 240.5 (219 rows per sex; GA stops at 240) | `7f416a213157a5209bb6cbfd1b19292510248f3f31fe43c9ff63f6d8e39f7890` |

Columns (lower case): `sex` (1 male, 2 female), `agemos`, `L`, `M`, `S`, `sigma`, percentiles `P3` to `P99_99`, `pct120ofP95`, and BMI at z `Z2neg` to `Z5`. GA reads `L`, `M` and `S`; it computes sigma from the CDC's regression on age (docs/z-scores.md), which gives the file's `sigma` at each row.

## WHO Child Growth Standards, birth to 24 months, as hosted by the CDC

Page: https://www.cdc.gov/growthcharts/who-data-files.htm. Files: `https://ftp.cdc.gov/pub/Health_Statistics/NCHS/growthcharts/<CDC's name>`.

| File | CDC's name | SHA-256 |
|---|---|---|
| `WHO-Boys-Weight-for-age-Percentiles.csv` | the same | `6fcb43be71ced3fb068d992a86f2a50ef7bb4c2b615b4554e67b6371578d0d7f` |
| `WHO-Girls-Weight-for-age-Percentiles.csv` | `WHO-Girls-Weight-for-age Percentiles.csv` (a space, `%20` in the address) | `00a152538466f649d58d66665e8f1fc0ab25bc3157c4706197eb772925ef7cae` |
| `WHO-Boys-Length-for-age-Percentiles.csv` | the same | `42df3d55815c8f55bd64bffdda466913a24caeed6a9b3c7c651569a45b20d6f9` |
| `WHO-Girls-Length-for-age-Percentiles.csv` | the same | `1b06300e72c137078e6fbed4a52238c04e2a3c445665e7f739ae62f34c294911` |

Only the girls' weight file is renamed (the space replaced by a hyphen, like the other three); its bytes are unchanged. One file per sex, no `Sex` column; `Month` 0, 1, ... 24; columns `Month`, `L`, `M`, `S`, then percentiles from `2nd (2.3rd)` to `98th (97.7th)`.

## Joining rule

Age in months is days / 30.4375. Under 24.0 months: WHO, with L, M and S interpolated linearly between whole months (WHO's month-24 row only bounds that interpolation). From 24.0 months: CDC 2000, interpolated linearly between its rows. BMI-for-age from 24.0 months only (there is no BMI reference before that age). No z-score past 240 months.

## Citations

- **CDC 2000**: Kuczmarski RJ et al. 2000 CDC Growth Charts for the United States: methods and development. *Vital Health Stat 11* 2002;(246). PMID 12043359.
- **WHO**: WHO Multicentre Growth Reference Study Group. *WHO Child Growth Standards: Methods and Development.* Geneva: World Health Organization; 2006.
- **CDC extended BMI-for-age**: Wei R, Ogden CL, Parsons VL, Freedman DS, Hales CM. A method for calculating BMI z-scores and percentiles above the 95th percentile of the CDC growth charts. *Ann Hum Biol* 2020;47(6):514-521. PMID 32901504, doi:10.1080/03014460.2020.1808065.
- **CDC guidance**: Grummer-Strawn LM, Reinold C, Krebs NF. Use of World Health Organization and CDC growth charts for children aged 0-59 months in the United States. *MMWR Recomm Rep* 2010;59(RR-9). PMID 20829749.

## Terms of use

**The three CDC files** (`wtage.csv`, `statage.csv`, `bmi-age-2022.csv`) were developed by the CDC. The CDC's policy on the use of its materials (https://www.cdc.gov/other/agencymaterials.html) states that most of the information on its websites is not subject to copyright, is in the public domain, and may be freely used or reproduced without permission, on four conditions, which GA meets:

- **Attribution**: Source: CDC / NCHS, 2000 CDC Growth Charts; CDC / NCHS, Extended BMI-for-age Growth Charts (2022).
- **No endorsement**: GA's use of these files, and its links to CDC pages, does not imply endorsement by the CDC, ATSDR, HHS or the United States Government.
- **Unaltered**: the files are byte for byte what the CDC served (the checksums above).
- **Freely available**: the same files are on the CDC website at no charge, at the addresses above.

**The four WHO files** hold the WHO Child Growth Standards, the work of the WHO Multicentre Growth Reference Study Group (cited above), in the copies the CDC/NCHS hosts and publishes for use in the United States. The CDC's policy covers material the CDC developed and says material from others may carry its own terms, so it does not by itself decide how these four may be reused; WHO's terms for its growth standards do. GA keeps them unaltered (only the girls' weight file is renamed, as above), credits the WHO, and does not imply endorsement by the WHO.
