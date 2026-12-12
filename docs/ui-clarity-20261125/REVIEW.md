# EcoTrack UI critique

25 November 2026 · Desktop application · First-time administrator perspective

**Fix what the screens claim before changing how they look.** A controller request can contribute to a dashboard card called **Confirmed ON**. A room with zero rules can earn a green mark under **Active Monitoring**. On the energy page, three plots give one estimate three different visual treatments. Each costs the operator more than crowded spacing does.

## Graphs to remove, keep, and redesign

### 1. Remove “Consumption vs cost” and the separate historical cost curve

For every covered point, the renderer calculates cost as estimated kWh multiplied by the same selected tariff. At ₱12/kWh, 1.5 kWh becomes ₱18. Every peak, trough and gap lands at the same time by construction. The two axes can place those curves at different heights, suggesting that the distance between them means something. It has no business meaning. In the screenshot, the cyan curve appears twice across adjacent panels.

![Adjacent EcoTrack charts repeat the same estimated energy pattern in pesos at a fixed tariff. Isolated example data.](energy-cost.png)

Keep **one** main chart titled **Estimated AC energy by hour** for a daily view, aggregated to the hourly unit stated in the title. Offer a **kWh / ₱** switch, show the tariff next to the peso value, and put both values in the point details. Show total estimated energy and cost once above the chart. Remove “See the relationship,” the second axis, both duplicate legends, and the separate cost plot. Apply the same cut to exported reports. [Chart calculations](../../public/js/sensor-workspace.js) · [Report charts](../../public/js/sensor-reports.js)

### 2. Redesign the Rules graph before using it as a monitoring summary

I rendered one registered room with **zero configured rules**. The same screen showed **Active Monitoring**, **1 Monitored Room**, **1 Rooms without rules**, and a green bar for zero violations. The chart received the numeric value zero and drew a bar about 5.5 pixels wide. The ranking also awarded the room first place. Lower on the page, “Zero Policy Violations” described the units as operating within safe parameters. An administrator could reasonably walk away believing this room was being checked.

![Rules page showing zero rules, active monitoring, one unconfigured room, and a green bar at zero. Isolated example data.](rules-zero.png)

The chart also takes the larger of the triggered notification count and the number of devices currently violating rules. Those numbers answer different questions. Five past alerts and one current breach cannot be summarized as five *active breaches*.

| Operator question | Replacement |
| --- | --- |
| What needs me now? | A list of **Active alerts** showing room, rule, observed value, threshold, and time last observed. Link directly to the affected device. |
| Which rooms are actually being checked? | Show **Monitoring**, **No rules**, and **No recent readings** as separate states. An unconfigured room gets **Add rule**. |
| Where did alerts recur? | If enough rooms have data to compare, show sorted horizontal bars titled **Alert events by room** with a selected date range and exact counts. Zero has zero bar length. |

Remove the medals, “breach density” wording without a visible denominator, and the green *Normal* classification based solely on zero alerts. [Count calculation and chart](../../public/js/rules.js) · [Rules page](../../public/rules.html)

### 3. Keep “Energy over time” and move it to the first screen

At 1366 × 768, its heading started around **2,319 px** down the initial page. At 390 × 844, it started around **3,361 px** down. A section link can jump there, but the first-time user must already know which section they want. The page gives model selection, export, budgets and future planning priority over the graph that explains historical energy.

Lead with the selected AC, date range, estimated kWh, estimated cost, and observation coverage. Then show one chart. Energy accumulated in an interval reads naturally as a bar. Show a separate coverage indicator for partial intervals and preserve breaks for missing data. The existing renderer already preserves gaps. Drop the dashed previous-period average from the default view. It averages only the prior period’s nonmissing buckets, and the label leaves the reader to work out the time unit. Offer an explicitly labeled comparison when the periods and bucket sizes are comparable. [Forecast layout](../../public/sensor-logs.html) · [Chart renderer](../../public/js/sensor-workspace.js) · [Previous-period calculation](../../public/js/energy-comparison.js)

### 4. Replace the two period bars with a comparison that shows coverage

“Selected period” and “Previous period” give the reader neither dates nor observation duration on the bars. A single AC observed for two hours today and eight hours yesterday could show a 75% reduction at exactly the same estimated hourly draw. That would be a coverage difference. The existing tooltip tells the user to check coverage, but the chart gives them insufficient information to make that check.

Use two dated rows with **Estimated kWh**, **Covered AC-hours**, and **Estimated kWh per covered AC-hour**. Keep totals available and qualify any percentage change when coverage differs. If a period is missing, say **No eligible readings** alongside that period. An absent bar is too easy to read as zero. [Comparison inputs](../../public/js/energy-comparison.js) · [Bar chart and empty-state logic](../../public/js/sensor-workspace.js)

### 5. Simplify the remaining graphs

| Graph or visual | Verdict | Concrete change |
| --- | --- | --- |
| Future daily energy and daily cost table | **Keep the plan total. Show the chart on demand.** | Lead with the estimated energy and cost for the planned hours. Show the daily breakdown when the user wants to see which dates drive the total. Label it **Planned use** wherever it appears next to recorded history. |
| Forecast by model | **Move to advanced model details.** | Three colored bars show disagreement but give a facilities operator no basis for choosing the most accurate estimate. For analysts, show the spread for identical inputs and describe the reference dataset. Rename **Decision Tree** to **Extra Trees** throughout. The default model is an ensemble. |
| Daily ON/OFF timeline | **Keep the design and give it a visible entrance.** | The four states (confirmed ON, confirmed OFF, no data, and time not yet elapsed) communicate four genuinely different things. Put **View power history** on the AC card. The module looks for a launcher ID absent from the current page markup. Keep the event table for exact times and keyboard access. |
| Temperature trend in the report and older Analytics view | **Rename the plotted quantity.** | When the values are target settings, title the graph **AC target setpoint (°C)**. “Recorded Temperature Trend” reads like a room thermometer. Use a separately labeled series if measured temperature is available. The old Analytics URL redirects to the energy page. |
| Mode and power-setting history in the older Analytics renderer | **Keep out of primary navigation in its current form.** | A single numbered axis puts modes such as Dry, Heat, and Fan on different numeric levels. Use two labeled time strips for mode and power setting if this view returns. Preserve the source and timestamp of a received setting. |
| Charts with no qualifying data | **Use one explanation per task.** | A page of empty chart panels repeats a failure the user understands after the first one. Say why the selected period has no estimate, offer **Change dates** or **Set tariff** when applicable, and keep historical logs accessible. |
| Chart accessibility | **Give every primary chart a data summary.** | Put the date, unit, covered duration and key value in readable text. Let users open a keyboard-accessible values table. A canvas label like “Selected and previous period energy in kWh” identifies the picture but does not expose the numbers. |

[Future-cost and model charts](../../public/js/future-cost.js) · [Model implementation](../../backend/energy_prediction.py) · [Power timeline](../../public/js/ac-power-history.js) · [Monitoring charts](../../public/js/sensor-workspace.js) · [Exported temperature title](../../public/js/sensor-reports.js)

## What to fix or remove on every screen

| Screen | First-time user's problem | Change worth making |
| --- | --- | --- |
| **Startup** | “Starting EcoTrack” already explains a normal short wait. | **Keep it simple.** If startup takes unusually long, identify what is waiting and give a recovery action when it fails. |
| **Sign-in, registration, recovery** | The login page repeats the product pitch, lists three capabilities, and shows a different version label from the sidebar. The form itself is easy to recognize. | Keep the existing background and the form. Remove the feature list and decorative version labels. Use **Sign in** as the heading and **Create administrator account** as the secondary action. Keep the email, code and new-password steps in recovery. |
| **Sidebar and shared shell** | “Control Dashboard,” “Aircon Control,” “Register AC Devices,” and “AC Device Scheduler” make people parse repeated nouns. “System & Logs” includes Maintenance and Energy Forecast. Telemetry has a working page but no direct link in the shared sidebar. | Use short destination names such as **Overview**, **AC control**, **Devices**, **Schedules**, **Alerts**, **Maintenance**, and **Energy & costs**. Put **Live readings** on each device and provide a link to the fleet telemetry view. Move specialist protocol tools under Devices. |
| **Dashboard** | Eight similarly weighted cards compete with the fleet. **Confirmed ON** has the caption **Units set to ON**. The count reads a settings snapshot, and a request alone can return ON. | First show devices needing attention, then the AC list. Use **Set to ON** for intent. Reserve **Confirmed running** for independent feedback. Put command counts and the transmitter audit trail behind **Command history**. |
| **AC control** | The no-device view says “No AC available for control” and “No Air Conditioners Available for Control” while showing standby, idle, empty settings, and hardware diagnostics. | Show one empty state with **Set up a controller**. With an AC selected, lead with room, AC, power setting, mode, temperature, fan, and last command outcome. Put receiver details and capabilities in an expandable **Technical details** section. |
| **Devices and registration** | A directory where users search, troubleshoot Wi-Fi, and edit assignments is titled **Register AC Devices**. The title describes only one action. | Name the page **Devices**, keep **Add device** as its primary action, and show device name, assigned AC/room, connection, and last seen. Put IDs, radio details and ping output in the device detail view. In setup, show the current step and what confirms success. |
| **AC Protocol Studio** | The page exposes raw timings, hex, bit count, carrier frequency and an encoder link during a routine protocol choice. “Your AC. The right protocol.” takes space without helping selection. | Lead with **Choose AC**, **Select protocol** and **Apply**. Offer **Learn from remote** as a second task. Collapse raw code under **Signal details**, remove the slogan and numbered eyebrows, and preserve exact protocol variants. |
| **Schedules** | “Device hours” can sound like the AC’s operating hours. At laptop width, the fixed Apply column visibly clipped the interval unit. A sentence instructs users to scroll horizontally to finish the edit. | Name the tasks **Controller reporting hours** and **Scheduled AC actions**. Label their primary buttons **Save reporting hours** and **Add AC action**. Put the time and interval inputs in an editor that fits the available width. Show queued and applied status beside the saved item. |
| **Rules** | The fastest route to a new rule is through **View Active Rules**, even when zero exist. Rankings and totals get the first screen. | Put **Add rule** beside the page title when no rules exist. Lead with active alerts once monitoring is configured. Put historical rankings and bulk deletion in secondary views. |
| **Notifications** | A large location panel consumes space even with one room. **Clear All** is prominent in an empty inbox. A reader must determine what “all” means. | Lead with unread items and show room on each item. Offer location as a filter. Hide empty pagination. Enable dismissal when there are relevant items and make its precise scope visible in the action and confirmation. |
| **Maintenance, personnel and archives** | Seven status cards, staff connection counts, three management tabs and four filters appear before the first report. Cards repeat synonyms such as **Pending / Queued** and **In progress / Active**. | Lead with **Open work**, **Needs review**, and **Create report**. Keep one label per status. Move personnel and archived accounts out of the default work queue. Move secondary report fields into the detail view while keeping task, AC, owner and due/status information easy to scan. |
| **Telemetry** | One card can say **Connection unverified**, **No readings**, **Requested mode Cool**, **AC Power Not reported**, and **AC State Unknown**. Most of those statements are valid, but the visual grouping makes them sound contradictory. | Use three groups labeled **Controller connection**, **Last measured reading**, and **Requested AC settings**. Lead with age or “No reading received.” Show a setpoint under requested settings and reserve a running-state label for independent feedback. |
| **Energy Forecast, logs and exports** | Historical estimates, future planning, budgets, costs, model comparison and logs share one long screen called **Forecast**. Header actions for models and export precede the first result. | Rename it **Energy & costs**. Open on **History** with totals, coverage and the primary chart. Give **Plan future use** its own tab. Keep **Logs** and **Export** available. Put budget settings behind **Manage budgets** and show **Budget off** until configured. |
| **Admin Profile** | Role and access repeat across the page. In a fixture with no account timestamps, the page displayed specific July 2026 join and last-login dates supplied by fallback constants. | Remove the fallback dates and show **Unavailable** when the account lacks a timestamp. Keep account, security and login activity. Show permissions once and reduce the decorative profile treatment. |
| **Compatibility redirects** | These addresses provide no independent screen to redesign. | Keep the redirects. The browser resolved `index` to login, `aircons` to control, `analytics` to energy, and `sensor-scheduler` to schedules. Give destination links the names users will see when they arrive. |

[Sidebar](../../public/sidebar-template.html) · [Dashboard power count](../../public/dashboard.html) · [Settings provenance](../../public/js/aircon-state.js) · [Control](../../public/control.html) · [Protocol Studio](../../public/ir-library.html) · [Schedules](../../public/scheduler.html) · [Maintenance](../../public/staff.html) · [Profile fallbacks](../../public/js/profile.js)

![In a 1366-pixel-wide desktop viewport, the reporting interval unit is clipped by the fixed Apply column. Isolated example device.](scheduler.png)

## Order of work

1. **Correct the claims.** Fix the ON label, the Rules graph and empty-state wording, and the invented profile dates. An empty or unknown state should tell the operator what evidence is missing.
2. **Cut the redundant charts and move history up.** Put the estimate, cost, coverage and a single time chart together on the first energy screen. Separate historical results from future scenarios.
3. **Rewrite the common tasks.** Start with Devices, Schedules, and Rules. Give each one a clear primary action, collapse diagnostic details, and show the result of an action where it was taken.
4. **Validate with first-time users.** Ask someone to determine whether a room is monitored, explain an apparent drop in cost, and schedule an AC to turn on tomorrow without changing controller reporting hours. Watch their first click and ask what evidence supports their answer. A correct interpretation matters more here than fast navigation to the wrong conclusion.

## Review evidence

The review used the project’s browser QA and UI specification skills. The current HTML and JavaScript were rendered in isolated Chromium with light desktop and dark narrow-window fixtures. The review covered the 18 top-level HTML files as 13 visible pages, four redirects and one shared navigation fragment. It inspected representative dialogs and used isolated example data for populated and missing-data chart states. Dashboard settings behavior was also checked directly with a requested-ON snapshot. Deferred chart views and export charts are identified from source. This was an expert review of the current UI. First-time comprehension still needs observation with actual users.
