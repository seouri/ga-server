# Which hospitals GA can reach

US hospitals run on a handful of electronic health record (EHR) systems. This page lists the major ones, roughly how many acute care hospitals use each, and whether GA can sync from their patient portals today.

Figures are from KLAS Research's *US Acute Care EHR Market Share 2026* report (May 2026, covering 2025). KLAS publishes shares; the hospital counts are estimates (share × roughly 5,000 to 5,500 US acute care hospitals), not KLAS's own counts.

| EHR system | Share of acute care hospitals | Share of beds | Rough hospital count | Portal sync in GA |
|---|---|---|---|---|
| Epic | 43.7% | 56.9% | ~2,200–2,400 | ✅ **Supported** |
| Oracle Health (formerly Cerner) | 21.9% | 20.4% | ~1,100–1,200 | ✅ **Supported** (tested in Oracle's sandbox only; your own app for now) |
| MEDITECH | 14.7% | 12.5% | ~730–810 | ❌ Not yet |
| TruBridge (formerly CPSI) | 7.6% | 2.4% | ~400 | ❌ Not yet |
| Altera Digital Health (formerly Allscripts) | 2.9% | 2.8% | ~150 | ❌ Not yet |
| All others, including athenahealth | ~9% | ~5% | ~460–510 | ❌ Not yet |

Together, the supported systems cover about two thirds of US acute care hospitals and about three quarters of hospital beds.

## Notes

- **Epic:** connect by hospital name with `ga connect`; no app registration needed ([hospital portals](hospital-portals.md)). GA also imports Epic's EHI export and its FHIR export file ([using GA](usage.md)).
- **Oracle Health:** sign-in is tested in Oracle's sandbox. The shared app has no production registration yet; until one is added, connect a real Oracle Health hospital with your own app: register it in Oracle's free Code Console ([operators](operators.md), section 2) with the shipped relay, `https://seouri.github.io/ga-server/relay/`, as its Redirect URI, add it as an `oracle` `production` entry to a copy of `config/operator.json` (keep the Epic entries), and pin that copy with `ga operator use <path>` (same page).
- **athenahealth** is mainly an outpatient (doctor's office) system with few acute care hospitals, so adding it would bring clinic records rather than hospital stays.
- **Not yet supported** means GA cannot sync that portal. You can still bring the records in another way: if the portal offers a C-CDA download (a health summary as XML files), import that, or import PDFs or photos of your results ([using GA](usage.md)).
- In 2025 Epic gained 77 acute care hospitals, Oracle Health lost 56 and MEDITECH lost 7, so Epic's share keeps growing.
- GA's hospital lookup (`config/endpoints.json`) lists about 1,300 Epic and 1,300 Oracle Health portal entries. These are portal organizations, not hospitals: one Epic entry often covers a whole health system, and many Oracle Health entries are clinics. They do not compare with the hospital counts above.

## Sources

- [KLAS: Insights from the 2026 Acute Care EHR Market Share report](https://engage.klasresearch.com/blog/uncertainty-on-multiple-fronts-slowed-ehr-purchases-insights-from-klass-2026-acute-care-ehr-market-share-report/)
- [HIT Consultant: KLAS 2026 EHR market share report](https://hitconsultant.net/2026/05/14/klas-2026-ehr-market-share-report/)
- [Fierce Healthcare: Epic grows EHR footprint among small health systems](https://fiercehealthcare.com/health-tech/epic-continues-grow-ehr-market-share-it-makes-gains-small-health-systems)
- [Becker's: Epic up by 77 hospitals](https://www.beckershospitalreview.com/healthcare-information-technology/ehrs/epic-up-by-77-hospitals-8-things-to-know/)
