# SlimFlux adoption report

The [hosted tracker](https://github.com/gunwanth/SlimFlux/actions/workflows/adoption.yml) runs on main at 12:17 UTC (17:47 IST). Collection covers December 20, 2026 through January 18, 2027 UTC. January 19 and 20 allow for npm reporting delays. Disable the workflow after the campaign to prevent future annual scheduling. Outside the window the date check skips collection.

The workflow requires no local computer, npm install or npm token. Run it manually on main to refresh the report. Open the run summary or download the **adoption** artifact within 60 days. Each run restores the last successful main snapshot and refreshes completed npm days. Missing historical snapshots cannot reconstruct old repository stars, forks or public manifest searches.

- `packages.csv` lists daily downloads and observed public tarball requests in Actions logs. Missing npm counts stay blank. Unlogged requests, local evals, bots and organic users cannot be separated reliably. No raw logs are retained in the report.
- `repository.csv` records repository-wide stars, forks, daily clones and daily unique cloners. Clone counts can include CI. A person may appear on multiple days, so daily uniques must not be summed into a monthly unique count.
- `history.json` includes the public dependent repositories by package and collection date. GitHub code search covers indexed public default branches. The tracker checks direct dependency, optional, development and peer declarations in package.json and excludes SlimFlux itself. Results can miss private, unindexed and transitive uses. Missing or rate-limited searches are flagged.
- `report.md` contains the latest summary and coverage notes.

For clone data, add a repository Actions secret named `SLIMFLUX_TRAFFIC_TOKEN` with Administration read access limited to SlimFlux. The workflow uses it to retrieve aggregate counts and as a fallback for a fixed public GitHub code search for SlimFlux package manifests. The collector never receives the traffic token. The report shows GitHub's rolling totals separately from campaign days. Unique cloners come directly from the rolling aggregate. These aggregates appear in the public report. The other steps use the read-only workflow token. GitHub supplies a rolling 14-day traffic history, so gaps older than that cannot be recovered. Revoke the dedicated token after the campaign.
