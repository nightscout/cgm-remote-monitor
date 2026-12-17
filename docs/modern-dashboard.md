# Modern dashboard

The responsive dashboard (called "Modern" while it was in development) is Nightscout's default page. How it looks is set by three display settings. Each can be set on the server and changed per browser in Settings.

## Display settings

| setting | server variable | choices (default first) | what it does |
|---|---|---|---|
| **Theme** | `THEME` | `immersive`, `reserved`, `2014` | *Immersive* is the responsive page with every glucose reading coloured by its range: in range, outside target, urgent. *Reserved* is the same page with readings and the current value in grey; colour appears only when attention is needed: an active alarm, a warning or urgent value or pill, a stale-data warning. A display that is mostly grey is less tiring to watch, because any colour means something needs attention. *2014* is the original Classic page, as `THEME=default` showed it in 15.0.9: grey readings, drawn as dots. |
| **Palette** | `PALETTE` | `standard`, `blue-orange`, `high-contrast`, `teal-violet` | Which colours are used, under every theme and in reports. *Standard* is green, yellow and red. *Blue and orange* uses sky blue (in range), orange (outside target) and vermilion (urgent), from the Okabe–Ito set, which are easier to tell apart with red-green colour blindness. *High contrast* is for low vision: light mint green (in range), bright yellow (outside target) and light red (urgent), each at least 7:1 against the dark background, and different in brightness as well as colour; the urgent ring is drawn thicker. *Teal and violet* uses teal (in range), violet (outside target) and red (urgent), which stay apart with blue-yellow colour blindness (tritanopia) as well as red-green. Under Reserved and 2014 the palette changes the alarm and status colours only (High contrast also draws the grey readings lighter). |
| **Show readings as** | `READINGS` | `dots`, `line`, `both` | How sensor readings are drawn under Immersive and Reserved. A sensor reading is a measurement at one moment, so *Dots* shows each measurement and draws no line. *Line* joins the readings (see Chart meaning). *Dots and line* draws both. 2014 always draws dots. |

Values are not case-sensitive. A value Nightscout does not recognise is ignored and the default is used.

Under every theme and palette, urgent readings on the chart also get a ring, so urgent never depends on colour alone.

Every palette keeps its reading colours at least 3:1 against the dashboard background and its alarm text at least 4.5:1 (the WCAG 2.2 contrast minimums); reports use darker shades that keep 3:1 on their white background. In reports, *Blue and orange* draws outside target as a lighter orange and urgent as a darker red-orange, so the two differ in lightness where red-green colour blindness makes their hues look alike. Colour vision differs from person to person, so try the palettes and keep the one you read most easily. Under blue-yellow colour blindness, *Blue and orange* tells outside target from urgent mostly by how light the colour is; *Teal and violet* separates them by hue as well. Under *Teal and violet*, outside target (violet) and urgent (red) are about equally light, so in greyscale the urgent ring is what tells them apart.

Contrast with *High contrast* (WCAG 2.2, contrast ratio against the background): readings, the line, alarm colours and pill borders are at least 7:1 on the dashboard (`#101419`) and on the 2014 page (`#000`); warning and urgent pill values are at least 7:1 on their pills; in reports, readings are at least 5:1 on the white chart. In range, outside target and urgent stay apart in greyscale and in simulated red-green and blue-yellow colour blindness. Brightness alone is not enough to tell the three apart at a glance for everyone: read the number, the alarm state and the ring as well.

None of these settings changes thresholds, units, alarms, alarm sounds, calculations, plugins or permissions. **Reserved is not a weaker alarm mode:** alarms, their sounds, the thresholds and the warning and urgent indicators behave exactly as under Immersive. Always check the number and the alarm state, not only the colour. Nightscout is a secondary display, not medical advice; talk to your care team about your alarm settings and what a reading means for treatment.

Example: a mostly grey display with blue and orange for the alarm colours, with a line through the readings:

```sh
THEME=reserved
PALETTE=blue-orange
READINGS=both
```

Restart Nightscout after changing server settings, then reload the page. There is no database migration.

### In the browser

A choice saved in this browser's Settings takes precedence over the server. **Reset, and use defaults** clears this browser's choices and returns to the server's settings. The Settings labels for these choices are in English only for now.

### Values from earlier releases

`THEME` values from earlier releases, on the server or saved in a browser, are still accepted:

| `THEME` | theme | palette |
|---|---|---|
| `default` | immersive | `PALETTE`, else standard |
| `colors` | immersive | `PALETTE`, else standard |
| `modern` | immersive | `PALETTE`, else standard |
| `colorblindfriendly` | immersive | `PALETTE`, else blue-orange |
| `classic` | 2014 | `PALETTE`, else standard |

What existing sites notice:

- **`THEME=default` and `THEME=colors`** (and sites with no `THEME`) move to the new immersive page. Set `THEME=2014` (or `classic`) for the original page.
- **`THEME=colorblindfriendly`** moves to the immersive page with the blue-orange palette. In-range readings, grey before, are now blue.
- **`THEME=modern` and the development default** now draw dots instead of a line. For the line, set `READINGS=line` or `READINGS=both`, or choose it in Settings.

The other pages (Reports, Care Portal, Profile Editor, Food Editor, Admin Tools) use the responsive styling under Immersive and Reserved and the original styling under 2014. Reports always colour readings against the report's own target range, in the chosen palette, with darker shades on the report's light background. Clock views keep their existing layout.

## Screen sizes

- **Desktop:** clock and glucose are side by side above compact plugin pills. The time-range control and secondary metrics share a row so the chart uses more of the viewport height, with a readable minimum.
- **Tablet:** the same hierarchy adapts to the narrower columns; pills wrap naturally without truncating values.
- **Phone (600 CSS pixels or narrower):** a compact clock and the existing reading-age pill appear first, followed by the large glucose reading and major pills. The chart grows with the available screen height (340–480px) and appears before a two-column grid of secondary plugin pills. The page scrolls vertically rather than compressing the chart. Every time-range option remains available, and the range control can wrap on narrow screens.

The original plugin elements and their tooltips are retained. Pills reflect real plugin warning/urgent state; the design never invents a connection or health status. Existing alarm colours, alarm menus, stale-reading strike-through, historical browsing, treatment entry, settings, and authorization still use Nightscout's normal client code. Browser text zoom is allowed. Controls have keyboard focus indicators; chart range and glucose/alarm controls accept Enter or Space.

Dashboard content has its own stacking context. Drawers appear above it, followed by jQuery UI dialogs and modal backdrops; legacy plugin z-index values cannot cover authentication inputs or menu controls. Dialogs retain jQuery UI's dynamic ordering.

## Settings menu

The responsive layout also restyles the existing Settings drawer. A sticky heading includes a Close button that returns keyboard focus to the menu toggle. Native radio buttons, checkboxes, selects and text inputs keep their existing values and behavior, with clearer section spacing and visible focus states. The original Save and reset actions remain visible at the bottom while scrolling. Reports, clock links, plugin controls and authentication remain available in the same drawer.

The device-authentication dialog uses the same dark surface, a compact heading, a labelled Close control, and a full-width Authenticate button. It fits the available viewport with scrollable content on short screens. The existing masked input, unchecked remember-device option, Enter submission, retry focus and Escape dismissal remain in use. The 2014 theme retains its original authentication dialog.

Admin notifications use the same sticky heading and Close control, with readable message cards and subdued event counts/timestamps. Empty-queue and sign-in-required states retain their existing text and behavior. Close returns focus to the notifications icon.

Responsive side panels slide in and out over 200ms using the browser’s native animation API, with no additional dependencies. Reopening during a closing animation cancels the close cleanly. Reduced-motion preferences and browsers without native animation support use immediate opening/closing.

Toolbar hover hints open below their buttons with a small gap and align toward the viewport at the left and right edges. Existing hover handlers and touch-screen tooltip behavior are retained.

Chart-options and alarm menus use matching dark surfaces. All menu styling is scoped to the responsive layout. The dashboard bundle URL changes after a server restart so a normal reload picks up updates; the service worker precaches that version for offline use.

## Chart meaning

Each sensor reading is a measurement taken at one moment. With `READINGS=dots` (the default) the chart draws every reading as a dot and no line. With `line` or `both`, the chart labels its connecting stroke **Sensor readings**, and the stroke passes through every reading. Between two readings it is a monotone curve that never rises above or falls below them, so it does not add a peak or dip the readings do not have, and it does not round off a low or a high. Measurements are not changed or averaged in storage, calculations, alarms or tooltips. The Day to day report draws its glucose line the same way. With `line`, the latest reading, urgent readings and isolated samples remain visible at their exact coordinates, and other connected sample dots are hidden at rest so they do not create a scalloped edge. With `both`, every dot stays visible on the line.

Dot size follows the space between readings, not the size of the screen alone. When readings are far apart (a wide screen showing a few hours), dots are larger, up to 13 pixels across; when they are close together (a phone, or a 24-hour view), dots are smaller, down to 6.5 pixels across. Where readings are so close that their dots run together into a band (a phone at 12 or 24 hours, a tablet at 24 hours), dots shrink further, to 4.5 pixels across, so the band stays thin enough to follow. With `both`, dots are a little smaller so the line shows between them. The latest reading is always the largest dot, and the ring on an urgent reading always sits outside its dot. Dot size never changes a reading's value or position. The 2014 theme keeps its original dot sizes. A finger-stick BG check keeps its own shape: a meter reading is a larger dot with a white outline, and a BG Check treatment is a dot with a grey outline. Under Immersive both are coloured by their range like a sensor reading of the same value (a BG Check entered in mmol/L is converted before its range is taken); under Reserved and 2014 both are grey. A treatment dot with no BG value stays grey.

Moving the mouse anywhere in the main plot selects the nearest time column, independent of pointer height. A vertical guide and larger outlined markers identify the original readings. Forecast inspection includes the nearest actual point from every active series within half its normal sampling interval, with a glucose-unit heading and clear labels such as IOB, COB, UAM, AR2 Lower and AR2 Upper. Differing source times are shown alongside the values; the tooltip never interpolates predictions. Direct point hover uses the same shared tooltip. Values and markers refresh on redraw, clear on plot exit, and stay within the viewport. The hit surface sits behind treatment controls; treatment hover/click, dragging and the separate history brush retain their existing interactions. Colour comes from the theme and palette (one colour function for the dashboard and reports); finger-stick/raw-glucose points remain separate from the sensor trend.

Missing and invalid sensor readings break the trace. The renderer infers the sampling cadence from recent data intervals and breaks intervals greater than 1.5 times that cadence, with an absolute limit of 7.5 minutes. Thus a missing sample in a regular 1-minute or 5-minute feed remains visible. Sensor error codes are not joined. Individual readings remain present even when there are too few points to form a line.

Forecasts are dashed and separated by provider, forecast type, branch, and colour. AR2's upper and lower cone branches are identified explicitly so the renderer cannot zigzag between them. AR2 and OpenAPS also expose their nominal forecast timestamp separately from legacy unique-marker offsets, allowing shared hover to group prediction types. This adds display metadata only; it does not change prediction calculations or values. Forecast samples retain transparent hover/touch targets for the existing tooltips. The target band uses the configured thresholds, and axes retain the selected scale and units.

The overview retains its brush and sample shading. Paths are clipped to the plot, and are redrawn when data, history range, units, or container dimensions change. The 2014 theme stays dot-only.

## Editors and Care Portal

The Profile Editor, Food Editor and Admin Tools share a page header with tools navigation inside the top toolbar, native form styling and authentication status. Their layout follows the effective server/browser theme. Profile schedules stack on phones; food record fields wrap into columns, while wide database rows scroll within their own panel. Food drag-and-drop and native touch scrolling are retained. Admin cleanup actions have distinct styling and keep their existing previews, authentication and confirmations.

Care Portal retains event-specific field visibility and treatment validation. Its sticky Close and Submit controls are separate: Close returns focus to the toolbar without saving, and Submit uses the original confirmation and save flow. No new dependencies are required.

## Reports

In **Week to Week**, open **Weekly and monthly totals and daily averages**. Each pair of numbers shows the total followed by the daily average. The table groups selected days by calendar month and by the same seven-day windows as the charts. Excluded days do not count toward the average. A week can span two months.

Basal uses historical profile rates and recorded adjustments. If a period includes an unfinished day or lacks profile coverage, a dash replaces basal and total insulin. Recorded boluses and nutrition remain visible. A zero for a recorded field means there were no amounts in the available records. Gaps in uploads can affect these figures.

In **Day to Day**, turn on **Profile targets** and press **Show** to compare the scheduled range (teal) with the fixed report range (green). Hover over a reading to see the schedule at that time. This overlay follows historical profiles and profile switches. Temporary targets and Loop overrides can change the active target independently. Missing schedules or unknown units leave a gap. Report statistics still use the fixed range.

In **Day to Day**, select **IOB**, **COB** or both and press **Show**. Hover over a glucose reading to see the insulin on board (U) and carbs on board (g) reported by Loop. Each value shows its own measurement time. The tooltip uses the most recent value at or before the selected time, up to 15 minutes earlier. A reported zero appears as zero. If a value is missing or older, its row is omitted. These rows use Loop history only, even when Nightscout can draw an estimated curve from treatments.

On the Day to Day chart, purple marks predictions, blue marks IOB and orange marks COB. The right-hand scale shows IOB in units, including negative values. Select **View all treatments** to see temporary target values and other duration events. Exercise labels sit below their bars on both linear and logarithmic charts.

Day to Day and Loopalyzer check each day separately for IOB and COB. If one is missing for the whole day, the report can show a labelled estimate from available treatments and profile data. A gap in a device curve does not trigger an estimate. Loopalyzer includes uploaded zeroes in its average and continues to average active values for treatment estimates.

In **Profiles**, select a database record to see the Loop limits and override presets uploaded with it. Values use the stored profile units. These are saved settings, not a record of when a preset was active.

Use **Exclude days with event type** to omit whole days containing a selected event, or **Exclude date** to remove a specific day. These filters combine with the inclusion filters. Dates use the profile timezone. Events belong to the day they start. Treatments from the preceding day still provide context for the next day. Clear the exclusions and press **Show** to restore the full selection.

In **Treatments**, type into **Notes contain** to search individual rows within the selected days. The search matches literal text, ignores case and works alongside **Event Type**. Clearing the search restores the other rows. The filters above the report tabs select whole days.

Report date shortcuts use the profile timezone. **Yesterday** and **2 days ago** select individual days. **Previous week** and **2 weeks ago** select complete Monday–Sunday weeks. **Last week** keeps its rolling seven days ending today.

Reports use the modern page header and toolbar navigation, compact single-row report-type controls (scrollable on narrower screens), collapsible labelled filters, date shortcuts and matching authentication/treatment dialogs. Enter or Space selects a focused report type. Existing report selection, date ranges, food/note/event filters, target settings, scales and stored options remain in use. Wide charts and tables scroll within the selected report, keeping the page usable on phones.

Charts and heatmaps retain their existing series colours and calculations on a light analysis canvas. Print styling removes navigation and filter controls while retaining the selected report. The report bundle and theme styles use startup-versioned URLs, as the editors do.
