# Visa Navigator: Research Notes

Retrieved 2026-10-09. This is research, not legal advice. Every regulatory point below must be checked against the primary source before the product relies on it.

## 1. Competitors

| Product | Model | Human/legal role | Notes |
|---|---|---|---|
| Veeza AI (Cairo, YC F26) | AI-assisted tourist visa service; forms, cover letter, itinerary, appointment booking | "Human expert review" per company; reviewer licensing not stated | Launch coverage: Schengen (Sweden), UK, US; paperwork-only for France and the Netherlands. Sources are mostly company-authored. Pricing and coverage unverified. |
| Boundless (US) | Guided forms for family and employment green cards, plus K-1, CR-1 | Boundless Legal LLC is an Arizona-licensed law firm; attorney review tied to Premium tier | Published tiers: Essential (guided application) and Premium (attorney consult, review, interview prep). Prices vary by case type. Competitor-sourced claims about guarantees are unverified. |

Not yet scanned: Atlys, iVisa, VisaHQ. Next step: record pricing and where licensed humans sit in each flow.

## 2. Regulatory constraints

### Canada (if the product serves Canadian applications)
- Bill C-35 ("Cracking Down on Crooked Consultants Act") made charging money for immigration advice by unauthorized individuals a criminal offence. Fines range from $20,000 to $100,000 per secondary summary. Lawyers, Quebec notaries, and unpaid third parties are excluded.
- Authorized practitioners named in a December 2024 Canada Gazette Part I notice: members of the College of Immigration and Citizenship Consultants (RCIC), provincial or territorial law societies, and the Chambre des notaires du Québec.
- Unverified: whether AI-generated guidance counts as "advice for remuneration". No source found addressed AI tools directly.
- Unverified: new rules said to take effect 15 July 2026. Contents not retrieved.

### United States
- Federal baseline: immigration legal advice and representation are limited to licensed attorneys and DOJ-accredited representatives at recognized organizations. Non-lawyer "notarios" and visa consultants are not authorized to represent parties before DOJ immigration bodies.
- Form-filling carve-out: federal regulations exclude clerical help filling in blank spaces on DHS forms, for little or no pay, without holding oneself out as qualified in immigration matters. Advising on how to answer form questions is not clerical.
- State rules differ. Washington's Immigration Services Fraud Prevention Act is one example: it bans unauthorized immigration legal work, bars referral fees, and bars advising on form answers, while permitting translation.
- Sources are secondary (bar pages, firm blogs, a 2023 USCIS webinar, an older INS memo). Confirm against 8 CFR 292 and the target state statute before any launch.

### EU / Schengen
- Not researched in depth here. Planning assumption: the product gives paperwork help and checklists, and does not decide eligibility.

## 3. Corridor data

### US B-1/B-2 adjusted refusal rates, FY2025 (travel.state.gov official PDF, partial excerpt)
- Highest visible: Gambia 75.29%, Guinea-Bissau 75.17%, Burkina Faso 71.25%, Cuba 70.86%, El Salvador 58.22%, Haiti 50.26%, Ecuador 42.24%, Dominican Republic 36.40%, Colombia 32.84%, Mexico 21.36%, Brazil 14.87%, Argentina 7.47%.
- Lowest visible: Cyprus 2.55%, Kiribati 4.50%, Iceland 5.43%, Japan 5.68%.
- Caveat: the PDF excerpt was cut off at page 3 of 7. One entry (Federated States of Micronesia, 100.00%) looks anomalous and needs checking in the full table. A Venezuela figure (48.22%) came only from a secondary article.

### Schengen short-stay, 2025 (secondary reports; Commission dataset not retrieved)
- About 12 million applications lodged, more than 10 million visas issued. Global refusal rate reported between 14.6% and 14.8%.
- Highest reported refusals: Bangladesh (~54.5%), Burundi (~53%), Senegal (~52%), Nigeria (~48%), Pakistan (~46%), Ghana (~46.5%), DR Congo (>40%).
- Lowest: China (~4%), Saudi Arabia (~6%), Russia (~6.4%).
- Consulate-level figures may be 2024 data. Sources disagree on several numbers. Do not publish any figure before checking the Commission's own dataset.

### EU entry systems
- EES (Entry/Exit System) is fully operational since 10 April 2026, with uneven performance at border crossings.
- ETIAS has no confirmed launch date. The Q4 2026 target was dropped by July 2026, and 2027 is now the likely start, pending a revised timeline expected in September 2026. Re-check before building any ETIAS feature.
- Rechecked 22 December 2026: ETIAS is still not running. Press reports of a Commission document give April to June 2027; the primary document was not read.
- Rechecked 22 December 2026 against the official pages: Schengen fees and time limits, the Croatian, Swedish and Dutch figures, the US visitor visa fee, interview ages, ESTA fee and the lists in Proclamation 10998. No change found. France-Visas, CBP and travel.state.gov refuse automated requests, so their links keep the older date.
- US visa bonds: a permanent rule took effect on 3 August 2026 (Federal Register 2026-15726). Consular officers can require B-1/B-2 applicants from listed countries to post $10,000, $15,000 or $20,000. A DHS notice of 11 December 2026 counts 50 countries from 2 April 2026. The list itself is on travel.state.gov and was not read, so the app tells every B visa applicant to check it and names no country.
- DHS cut the ESTA for Brunei to one year (footnote on its Visa Waiver Program page).
- Sweden no longer recognises ordinary Russian passports without a chip, from 1 October 2026 (Swedish Migration Agency).
- UK, from 10 December 2026: visit visas must not be granted to nationals of Eritrea, with exceptions (Appendix V: Visitor, V 4.1A1 and V 4.1A2). Nationals of Afghanistan cannot apply for a Skilled Worker visa from abroad (Appendix Skilled Worker, SW 3.3).

## 4. Open questions
- Which passport and destination corridor can the team reach 5 to 10 real applicants in? (Validation gate.)
- Is the founder/operator in Canada, the US, or elsewhere? This decides which legal model applies first.
- Are Veeza's "human expert" reviewers licensed in the destination country? Unknown from public sources.
