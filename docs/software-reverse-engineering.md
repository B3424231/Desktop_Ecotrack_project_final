# EcoTrack desktop and cloud software

Reverse-engineered from the working tree on 25 November 2026. The checkout was on `feature/agent-skills` at `6c38760` with local changes, including application code, SQL migrations, and two model bundles. This guide describes the files on disk. The [interface inventory](software-interface-inventory.md) lists the pages, renderer modules, Electron channels, Flask routes, SQLite columns, and cloud SQL files behind it.

## System at a glance

EcoTrack lets an administrator register air conditioners and controllers, request AC settings, schedule actions, and review operating history and estimated costs. **Supabase coordinates shared work. SQLite retains this desktop’s observations.** A single screen can read both. A controller can appear online in the cloud while its local history is empty. An AC can also have operating history available on the desktop while the cloud is unreachable.

```mermaid
flowchart LR
    UI["Desktop pages in Electron"]
    MAIN["Preload and Electron main"]
    API["Local Flask service"]
    DB[("SQLite history")]
    SB["Supabase Auth, Postgres, Realtime and Storage"]
    FN["Hosted account functions"]
    ML["Three local energy models"]
    UI -->|"Session, registry, commands and subscriptions"| SB
    UI -->|"Named IPC requests"| MAIN
    MAIN -->|"Local reads and authorized changes"| API
    MAIN -->|"Signed-in administration"| SB
    MAIN -->|"Account workflows"| FN
    FN -->|"Identity and profile records"| SB
    SB -->|"Staged readings and AC events"| API
    API -->|"Archive and query"| DB
    API -->|"Archive receipts and optional monitoring backup"| SB
    API -->|"Settings and eligible observation intervals"| ML
```

The renderer uses standalone HTML pages with shared browser scripts. Several pages also own workflows in inline JavaScript, especially registration, control, and the dashboard. The Electron main process handles Windows integration and privileged local operations. Flask hosts history, reporting queries, and model inference. The cloud can evaluate rules and scheduled commands independently of an open desktop page. [App entry](../src/main.js) · [Renderer client](../public/js/supabase-client.js) · [Local service](../backend/app.py) · [Cloud scheduler](../supabase/migrations/20261102055353_ac_command_schedule_evaluator.sql)

## Launch, session, and navigation

| Stage | How it works |
| --- | --- |
| Development | `npm run dev` starts Electron and the virtual-environment Flask process together. `npm start` launches Electron alone. Direct Flask startup defaults to port 5000. The development server binds to all interfaces and enforces route-specific access rules. |
| Installed application | Electron takes a single-instance lock, shows a startup window, opens the per-user runtime configuration, chooses an available loopback port, and launches the bundled backend. It polls `/api/health` for the expected service identity before opening the login window. The packaged backend uses Waitress on loopback. |
| Login | Electron loads `login.html?resume=1`. A launch can restore a saved session and revalidate the user and profile. Successful sign-in opens `dashboard.html`. The renderer mirrors its Supabase session to the main process. |
| Page change | Each page loads its own scripts. The sidebar loader injects shared navigation and utilities. `EcoDataBus` deduplicates requests, serves cached results while refreshing, and invalidates data on Realtime events. Selected cache entries survive navigation under an account-scoped session key. |
| Preferences and presentation | This working tree sets the workspace to `both`. The three roles saved on individual devices still affect registration, assignments and control eligibility. The older workspace-mode guide describes a different navigation model. |

[Launch scripts](../package.json) · [Packaged startup](../src/backend-runtime.js) · [Waitress entry](../backend/packaged_entry.py) · [Login](../public/js/login.js) · [Current workspace selection](../public/js/app-mode.js) · [Shared cache](../public/js/eco-data-bus.js)

### Who owns each operation

The renderer connects directly to Supabase with a public key and user session. Cloud access depends on database grants, row-level policies, and RPC checks. The main-process client also uses a public key and the mirrored user session. Its `registerDatabaseHandler` verifies the bundled caller, session, authenticated user, and administrator role before management operations. The local read bridge has a different contract. A trusted app page can read retained history through the main process when cloud identity services are unavailable. Starting a fresh authenticated session still has its own cloud requirements. [IPC boundary](../src/main.js) · [Preload allowlist](../src/preload.js) · [Local read bridge](../src/telemetry-local.js) · [Flask access checks](../backend/local_access.py)

The local service owns the credential used for desktop administration. Electron supplies it for approved local requests. Direct monitor ingestion uses a separately provisioned device credential, with a hash stored in SQLite. Cloud archive cleanup and optional backup use backend credentials. Browser storage holds session state, cached views, and preferences such as tariff or budget settings. Signed Storage references allow private images to be displayed. [Monitoring bridge](../src/monitoring-local.js) · [Monitoring service](../backend/monitoring.py) · [Supabase adapter](../public/js/supabase-client.js) · [Budget settings](../public/js/energy-budget.js)

## Accounts, equipment, and assignments

**Accounts.** Desktop login covers sign-in, public administrator registration, and email-code recovery. The included `provision-admin` function rate-limits registration, creates a profile and an Auth user, and returns both IDs. It supplies server-generated profile metadata and relies on a hosted Auth trigger to link the records. After a definite Auth rejection it attempts to remove the still-unlinked profile. An uncertain write returns an unconfirmed outcome. Recovery uses a disposable Auth client, verifies the recovered administrator, and updates the password. Maintenance staff have a separate lifecycle with room assignment, provisioning, edits, archive and restore. [Administrator registration](../supabase/functions/provision-admin/handler.mjs) · [Recovery flow](../public/js/password-recovery.js) · [Staff workflows](../public/js/staff.js)

| Identity | What it identifies | Where it matters |
| --- | --- | --- |
| Supabase Auth user ID | A sign-in identity | Resolving the active administrator or staff profile |
| `nodes.id` | The cloud registry record | Command target, rule target, and input to registry reconciliation |
| `nodes.name` | A user-visible controller name | Display and legacy lookups. The cloud transport resolves a database ID before submission. |
| Cloud device ID | The identity reported by the connected device | Pairing, registration confirmation, heartbeat matching, and command-schedule binding |
| `aircons.id` / `asset_tag` | A cloud AC row and its equipment tag | Control resolves the tag to a row ID. Saved captures and desired settings belong to the AC. |
| `monitoring_id` / `monitor_nodes.id` | The local history stream | A registered monitoring UUID is preferred. A controller assignment without one can receive a deterministic history ID derived from the database node ID and AC ID. |
| Building, floor, room IDs | The physical location hierarchy | Device placement, staff assignments, rule scope, and report filters |

[Cloud schema](../supabase_schema.sql) · [AC registry](../supabase_device_nodes_sync_migration.sql) · [Device roles](../supabase/migrations/20261019230000_ac_device_roles.sql) · [History identity mapping](../src/ac-device-monitor.js)

**Registration crosses two transactions.** The desktop identifies the selected device through Bluetooth, prepares or recovers cloud registration, supplies provisioning information, and checks a matching cloud heartbeat. The subsequent registration RPC persists the role, AC assignment, and metadata. The UI checks the returned records. A successful connection can therefore coexist with an unfinished assignment. Wi-Fi reconfiguration similarly checks the connected device’s identity and its reported network before displaying success. [Registration page](../public/nodes.html) · [Cloud transport](../public/js/hardware-cloud.js) · [Assignment save](../public/js/aircon-system.js) · [Wi-Fi dialog](../public/js/device-wifi.js)

**Registry reconciliation is a separate step.** Electron reads a complete, counted registry snapshot and resolves AC and location records. A timeout, missing page, or conflicting identity aborts the update. Flask applies a verified snapshot in a transaction. Obsolete imported entries can be retired while their history stays queryable. This explains why registration in Supabase and appearance in local reports can occur at different times. [Snapshot reader](../src/ac-device-monitor.js) · [Registry reconciliation](../backend/monitoring.py)

## Control, Protocol Studio, and schedules

**Manual control.** Aircon Control builds an intent for the selected AC, validates the exact protocol, model, mode and supported settings, and resolves the AC and controller IDs. The transport checks reported connectivity and transmit capability before calling `ecotrack_cloud_request`. The cloud records a command ID and writes `aircons.desired_state`. The request can return at the queued stage. The audit path later reconciles the matching command record and result. [Control page](../public/control.html) · [Command construction and audit](../public/js/aircon-system.js) · [Queue client](../public/js/hardware-cloud.js) · [Cloud command lifecycle](../supabase_cloud_hardware_migration.sql)

| Evidence | What the software can conclude |
| --- | --- |
| Desired state and queue ID | The cloud accepted a particular request. |
| Claimed command | A consumer claimed the request for processing. |
| Completed command with matching successful transmission receipt | The system recorded transmission. A newer command may supersede an older one, and a timeout leaves delivery uncertain. |
| Decoded remote observation | The system observed an IR setting at a recorded time. Different fields can have different observation times. |
| Independent power feedback | Supported, timestamped feedback can establish AC-on or AC-off over the covered sample interval. |

[Receipt validation](../public/js/hardware-cloud.js) · [Settings provenance](../public/js/aircon-state.js) · [Physical power history](../public/js/ac-power-history.js)

**Protocol Studio.** The page distinguishes the bundled reference catalog, observations received from the selected device, and commands saved against an AC. It can display library commands, select a protocol, request or inspect a capture, and save a verified capture. Catalog entries have library provenance. Device captures carry their own source, and saved codes have cloud IDs. Capability records and revisions constrain subsequent commands. [Studio](../public/js/protocol-studio.js) · [Catalog](../public/js/ir-code-catalog.js) · [Capability data](../config/ac-capabilities.json) · [Saved-code RPCs](../supabase_ir_code_sync_migration.sql)

| Scheduler path | What gets stored | How the outcome is known |
| --- | --- | --- |
| Device hours and reporting cadence | Monitoring assignments can save a local `sensor_schedules` row. The controller path queues a cloud `configure` command containing wake time, sleep time and interval. A combined assignment can produce both writes. | The UI distinguishes a local save, a queued configuration and a matching applied receipt. It preserves a partial-save message if only the local step succeeds. |
| Recurring AC commands | `ac_command_schedules` stores weekday, Singapore local time, bound identities, version and intent. `ac_command_automation` controls the binding, and `ac_command_schedule_runs` records each occurrence. | The evaluator checks eligibility and records queued, skipped, missed or other outcomes. A matching transmission receipt advances a run. Recent manual commands, a sleeping device, or insufficient evidence for a settings change can prevent dispatch. |
| Compatibility forwarding | Flask `/api/set-sleep` records a `schedule_dispatches` job and attempts HTTP forwarding when an address is available. | POST returns a queued job. GET retrieves its outcome. This is a separate path from the current scheduler page’s cloud submission. |

The SQL creates a once-per-minute cron job when the extension is available and initially sets it inactive. The application checks job activity and tick freshness. A saved enabled schedule or an installed migration alone cannot establish that a deployment is dispatching commands. [Device scheduler](../public/js/device-scheduler.js) · [Queue and applied receipt](../public/js/scheduler.js) · [AC schedule editor](../public/js/ac-command-schedules.js) · [Schedule storage](../supabase/migrations/20261102055137_ac_command_schedules.sql) · [Evaluator and cron setup](../supabase/migrations/20261102055353_ac_command_schedule_evaluator.sql) · [Local forwarding](../backend/app.py)

## How a reading becomes desktop history

The same word, *telemetry*, appears at three storage boundaries. The following records answer different questions about the same AC.

| Question | Start with | Join or interpret by |
| --- | --- | --- |
| Which equipment belongs in this room? | Cloud `buildings`, `floors`, `rooms`, `nodes`, `aircons` | Follow location IDs, device role and AC binding. Display names can change. |
| What did the operator request, and what happened to it? | Cloud `aircons.desired_state`, `ecotrack_device_commands`, `ecotrack_device_state` | Match the request ID, node and AC. Each record has its own timestamp. |
| What was delivered for archival? | Cloud `telemetry` or `ecotrack_ac_device_events` | Use the cloud row ID and payload. Successful archival can remove the staging copy. |
| What can this desktop replay? | SQLite `telemetry`, `monitor_samples`, `monitor_ac_events` | Controller rows retain cloud identity, samples retain their stream and observation time, and events retain their original event ID. The local registry binds streams to ACs. |
| What automation or maintenance activity occurred? | Cloud schedule runs, `notifications`, `controller_installations`, `maintenance_reports` and `staff` | Follow the schedule occurrence, event key, historical installation detail, report ID and room assignment as applicable. |

Development normally stores the SQLite file at `backend/telemetry.db`. An installed app normally uses `EcoTrack/data/telemetry.db` under the Windows application-data directory. `ECOTRACK_SQLITE_DB_PATH` can override either location. Pointing two desktops at the same Supabase project gives them shared cloud records, but each desktop reads its own archive. [Database initialization](../backend/app.py) · [Packaged database selection](../src/backend-runtime.js) · [Cloud archive contract](../supabase_telemetry_bridge_migration.sql)

1. **Stage in the cloud.** Cloud SQL validates incoming measurement identity and assignment. The cloud telemetry row can carry a sample timestamp, receipt timestamp, boot and sequence identity, observed fields, and a snapshot of AC settings. A separate staging table carries IR transmit and receive events. [Measurement delivery](../supabase/migrations/202610230001_measurement_outbox.sql) · [Assignment eligibility](../supabase/migrations/20261112012000_record_controller_measurements.sql) · [AC event staging](../supabase/migrations/20261111182300_stage_ac_ir_events_for_desktop.sql)
2. **Archive in SQLite.** The Flask worker reads cloud telemetry in `(created, id)` order in pages of up to 500. The row, receipt payload, verified projection source and checkpoint are written transactionally where applicable. A backlog pass looks for delayed records. A conflicting payload is retained for reconciliation. A local reset watermark prevents cleared history from reappearing during ordinary imports. [Telemetry importer and cleanup](../backend/app.py)
3. **Attach the sample to a history stream.** The bridge looks up an active local registry identity and requires an observation time and usable cadence. Qualifying observations become `monitor_samples` with their AC assignment. Original source material supports later projection when a registry match becomes available. The cloud bridge leaves independent power feedback unknown. [Monitoring bridge](../backend/monitoring.py)
4. **Acknowledge archival.** Telemetry cleanup submits the archived payload to an exact-match RPC and checks the returned ID sets. Event cleanup follows a different contract. It commits validated, immutable `monitor_ac_events` records, then acknowledges only their exact IDs. Failed remote acknowledgment can be retried against the existing local copy. [Worker](../backend/app.py) · [Exact telemetry acknowledgment](../supabase_telemetry_bridge_migration.sql)
5. **Serve the requested view.** The `telemetryClient` adapter and legacy `window.pb` route telemetry collection calls to local Flask. The current Daily AC Device Logs table on `sensor-logs.html` reads `/api/monitoring/device-events`. That endpoint combines qualifying transmitted or decoded setting events with periodic samples containing recorded settings. Raw monitoring telemetry has its own endpoint. A reading can therefore be archived successfully and still have no corresponding settings-log entry. [Adapter](../public/js/supabase-client.js) · [Log selection](../backend/monitoring.py) · [Current page queries](../public/js/sensor-workspace.js)

**Direct local ingestion.** The monitoring API also accepts authenticated samples or batches for an active paired monitor. It keys retries by `(node_id, boot_id, sequence)`, compares the payload fingerprint, rejects identity reuse with changed readings, applies the calibration valid at observation time, and preserves missing or faulty measurements. Unsynchronized samples retain an unknown observation time. Optional cloud backup of local monitor records uses a separate SQLite outbox and is disabled by default. [Validation, ingest and outbox](../backend/monitoring.py)

**History health.** The local service tracks archive backlog, cleanup, space and backup status. Defaults enable daily SQLite online backups and retain seven completed automatic copies. The backup uses a temporary destination, checks integrity, and publishes the completed copy before rotating older copies. SQLite history belongs to the running desktop profile. This matters when comparing two installations or transferring a database. [History health and backups](../backend/history_health.py) · [Packaged database migration utility](../scripts/migrate_packaged_sqlite.py)

## Runtime, energy, cost, and reports

**Runtime follows evidence.** The dashboard’s power-history calculation groups timestamped observations by stream, uses recorded cadence to bound intervals, clips them to the selected Singapore day and the current time, and handles gaps and conflicting feedback. The monitoring API requires a configured independent source for a sample reporting physical power. Older controller history has a separate normalizer for explicit state fields and aliases. Connectivity, requested settings and successful transmission each have their own meaning. For example, two ACs operating for the same half hour contribute one AC unit-hour over half an hour of facility time. [Dashboard calculation](../public/js/ac-power-history.js) · [Monitoring ingestion and analytics](../backend/monitoring.py) · [Legacy normalization](../backend/app.py)

**The three estimators share a research target.** The UI’s **Decision Tree** option sends `extra_trees`, which loads an `ExtraTreesRegressor` ensemble. The other choices load `RandomForestRegressor` and `XGBRegressor`. All three manifests use nine control inputs covering setpoint, fan command, operating mode, eco, turbo, vertical swing, quiet, horizontal swing, and display. Their common Haier reference dataset uses generated one-hour energy targets. The stored test metrics measure agreement with that reference. Model loading checks versions, checksums and artifact identity. [Picker](../public/sensor-logs.html) · [Prediction contract](../backend/energy_prediction.py) · [Training pipeline](../scripts/train_extra_trees_energy.py) · [Reference data provenance](../datasets/control_energy_reference/source_metadata.json)

| Product | Inputs and calculation | Meaning |
| --- | --- | --- |
| Historical estimate | Recorded control snapshots, synchronized timestamps, supported combinations, at least 60 seconds of continuous history, and reported cadence at most 60 seconds. The estimator integrates rates across actual time, clips to filters, and rejects ambiguous overlaps for one AC. Gaps, reboots and calibration changes split segments. | Conditional kWh over covered intervals. Missing flags can be averaged over supported reference variants. Coverage hours and confirmed runtime are distinct quantities. |
| Future cost | The selected ACs, settings, model, future dates and planned operating hours determine energy. The planner applies the tariff to projected kWh. | A scenario based on entered hours. It can be evaluated independently of historical runtime. |
| Previous-period comparison and budgets | Compare eligible current and prior estimates using the selected tariff. Budgets group covered intervals by AC and retain alert settings locally. | Missing coverage or a missing tariff stays visible. A known zero has a distinct meaning. |
| Reports | Capture the selected filters, paginate local readings and settings events using snapshot boundaries, collect model results and rule evidence, then build the PDF or Excel workbook in the renderer. | PDF summarizes the selected period. Excel includes detailed rows, intervals and calculations. An unavailable source can limit an individual report section. |

[Historical estimator](../backend/control_energy.py) · [Time clipping](../backend/sensor_energy.py) · [Planner](../public/js/future-cost.js) · [Period comparison](../public/js/energy-comparison.js) · [Budgets](../public/js/energy-budget.js) · [Report assembly](../public/js/sensor-workspace.js) · [PDF and Excel rendering](../public/js/sensor-reports.js)

## Rules, notifications, and maintenance

Rules Management saves a rule and its target node IDs using transactional RPCs. The renderer checks the receipt against the expected rule and targets. Cloud evaluation considers enabled rules, room and node scope, sample freshness, heartbeat, schedule windows, and duration. A rule can select measured temperature or an IR-derived setpoint as different inputs. Evidence is kept per rule and node. A qualifying violation writes desktop and applicable staff notification records with deduplication keys. The renderer checks whether the cloud owns evaluation before using its compatibility path. [Rule persistence](../public/js/rule-persistence.js) · [Atomic SQL operations](../supabase/migrations/20261020085939_atomic_rule_workflows.sql) · [Cloud evaluator](../supabase/migrations/20261110155200_evaluate_live_ir_setpoint_rules.sql) · [Renderer ownership check](../public/js/global-notifications.js)

The inbox combines cloud records with installation and schedule-run detail. A saved installation preserves the location and installer at the time of the event. Dismissal can set a cloud inbox flag, while read indicators and native notification delivery have their own state. The report generator can query rules and violation history within the selected scope. [Inbox](../public/js/notifications.js) · [Installation detail](../public/js/installation-notifications.js) · [Schedule detail](../public/js/schedule-notifications.js) · [OS notifications](../src/system-notifications.js) · [Report audit](../public/js/report-rules.js)

The **Maintenance** page is `staff.html`. It manages people, assignments, and maintenance reports. The shared report editor resolves equipment and room context. The save RPC carries an operation ID and expected update values to handle retries and conflicting edits. The client checks returned report identities. Report deletion has a separate bulk RPC. Staff account changes also depend on hosted services. [Maintenance page](../public/staff.html) · [Staff service](../public/js/staff.js) · [Report editor](../public/js/maintenance-modal.js) · [Main-process handlers](../src/main.js)

## Rebuilding and deployment boundaries

| Part | Reconstructable from this checkout | External state or dependency |
| --- | --- | --- |
| Desktop and local API | Electron entry points, HTML/JS, Flask, SQLite initialization, local service and tests | Windows runtime, configured cloud access for online functions, and a user's own profile data |
| Energy modeling | Reference dataset, training script, three manifests and model bundles, local inference, held-out evaluation | Physical energy accuracy needs independent metered observations from the installation |
| Cloud database | Baseline schema, root SQL patches, dated migrations, RPCs, policies, triggers, private helpers, diagnostics and a targeted repair script | A deployment catalog and migration history establish which versions are active. The primary SQL files assume some objects already exist. |
| Hosted functions and other clients | `provision-admin` has an implementation here. Main-process and staff callers establish contracts for `account-login`, `provision-staff` and `update-staff`. SQL defines notification handoffs to staff clients. | The other three hosted implementations and a standalone mobile app are outside the primary application sources in this checkout. |
| Windows release | PyInstaller freezes Python, model bundles and native dependencies. Packaging verifies the frozen backend, then electron-builder includes it as an external resource in a Windows x64 NSIS installer. | An installed artifact has its own build provenance, encrypted per-user settings and database location. This review exercised source-mode fixtures. |

The local equivalents are `npm run dev` for development and `npm run backend:build` followed by `npm run backend:verify` for the backend artifact. `npm run pack` prepares an unpacked Windows app and `npm run dist` builds the installer. The package scripts and lockfile identify the current release process. `reports/` holds historical evidence and some model evaluation fixtures. `notebooks/` contains separate research. `artifacts/`, `dist/` and `scratch/` contain generated or experimental outputs. [Release commands](../package.json) · [Build specification](../packaging/backend.spec) · [Release verification](../packaging/README.md) · [Packaged startup](../src/backend-runtime.js)

**Cloud reconstruction gap.** In the root SQL and `supabase/` SQL, the scan found callers or references, but no function-creation statement for `ecotrack_is_admin`, `ecotrack_auth_attempt`, `ecotrack_admin_list_staff`, `ecotrack_admin_save_report`, or `ecotrack_device_mutation`. The delivery generator itself checks for a pre-existing administrator helper. The behavior of these five functions cannot be reconstructed fully from their callers. The checkout therefore does not establish a reproducible blank-cloud installation. [Main-process callers](../src/main.js) · [Hosted registration](../supabase/functions/provision-admin/handler.mjs) · [Delivery prerequisites](../scripts/generate_supabase_delivery.py)

## Verification on this checkout

| Status | Evidence | Coverage |
| --- | --- | --- |
| PASS | `npm test` reported 48 passed | Project checks for fabricated data and related renderer regressions |
| PASS | Six Node test files reported 50 passing test entries | Power history, registry synchronization, device registry, future cost, budgets and period comparison |
| PASS | Five Node test files reported 54 passing test entries | In-memory PostgreSQL scheduler and rule evaluation, atomic rule writes, staged AC events, and the administrator registration handler with test doubles |
| PASS | Four Python suites reported 5, 13, 6 and 19 passing tests | Schedule forwarding, cloud telemetry sync, AC event logs, and all three prediction models. Tests used temporary databases and isolated service responses. |
| PASS | Disposable Flask application and SQLite schema | The runtime registered all 29 API paths and methods recovered from source. SQLite initialized the 17 application tables and columns listed in the inventory. |
| NOT RUN | Live Supabase, OS-level Bluetooth and Wi-Fi, installed release, and physical operation | These require deployment or device evidence. The repository and isolated tests establish software contracts and local behavior. |

[Test files and interface inventory](software-interface-inventory.md)
