# EcoTrack software interface inventory

Companion to the [software reverse-engineering guide](software-reverse-engineering.md). Snapshot of the local working tree on 25 November 2026. The HTTP and SQLite entries were checked against a disposable Flask application and database. The Electron, page, and SQL entries are source observations.

## Pages and navigation

Every top-level HTML file in `public/` appears below. The ten sidebar destinations come from the shared template. Other files are startup screens, direct routes, redirects, or shared markup. [Sidebar template](../public/sidebar-template.html) · [Sidebar loader](../public/js/sidebar-loader.js)

| File | Role | Main behavior |
| --- | --- | --- |
| [aircons.html](../public/aircons.html) | Redirect | Opens Aircon Control. Older page implementation remains below the redirect. |
| [analytics.html](../public/analytics.html) | Redirect | Opens AC Energy Forecast and forwards the query string. |
| [control.html](../public/control.html) | Sidebar | Aircon selection and capability-aware manual commands. |
| [dashboard.html](../public/dashboard.html) | Sidebar | Fleet overview, controller state, activity and daily AC power history. |
| [index.html](../public/index.html) | Redirect | Opens login. |
| [ir-library.html](../public/ir-library.html) | Sidebar | AC Protocol Studio, protocol selection, reference commands, capture and saved codes. |
| [login.html](../public/login.html) | Entry | Sign-in, session resume, administrator registration and recovery. |
| [nodes.html](../public/nodes.html) | Sidebar | Registration, location assignment, connectivity, details, and registry management. |
| [Notification.html](../public/Notification.html) | Sidebar | Notifications inbox, filters and event details. |
| [profile.html](../public/profile.html) | Sidebar | Administrator profile, settings, and account changes. |
| [rules.html](../public/rules.html) | Sidebar | Rule definitions, thresholds, scope, enabled status and targets. |
| [scheduler.html](../public/scheduler.html) | Sidebar | Device hours and reporting cadence, plus timed AC commands. |
| [sensor-logs.html](../public/sensor-logs.html) | Sidebar | AC Energy Forecast, settings logs, model selection, planning, comparison, budgets and reports. |
| [sensor-scheduler.html](../public/sensor-scheduler.html) | Redirect | Opens the shared device scheduler. |
| [sidebar-template.html](../public/sidebar-template.html) | Fragment | Injected navigation, account controls and shared layout. |
| [staff.html](../public/staff.html) | Sidebar | Maintenance staff, room assignments and service reports. |
| [startup.html](../public/startup.html) | Entry | Startup progress while the main process prepares the application. |
| [telemetry.html](../public/telemetry.html) | Direct route | Telemetry cards, recent observations and registry context. |

## Renderer and process modules

The module groups include every file in `public/js/`. A file can be a generator input, a compatibility helper, or a bundled library. The page markup and sidebar loader determine which execute on a particular route. Some workflows also live inline in the pages above.

| Responsibility | Source files |
| --- | --- |
| Shell, cache and presentation | [app-mode.js](../public/js/app-mode.js), [sidebar.js](../public/js/sidebar.js), [sidebar-loader.js](../public/js/sidebar-loader.js), [page-state.js](../public/js/page-state.js), [eco-network.js](../public/js/eco-network.js), [eco-data-bus.js](../public/js/eco-data-bus.js), [shared.js](../public/js/shared.js), [icons.js](../public/js/icons.js), [skeletons.js](../public/js/skeletons.js), [select-controls.js](../public/js/select-controls.js), [tooltip-positioning.js](../public/js/tooltip-positioning.js), [chart-help.js](../public/js/chart-help.js) |
| Identity, recovery, profile and provisioning errors | [login.js](../public/js/login.js), [admin-registration.js](../public/js/admin-registration.js), [password-recovery.js](../public/js/password-recovery.js), [profile.js](../public/js/profile.js), [profile-device-mode.js](../public/js/profile-device-mode.js), [provisioning-errors.js](../public/js/provisioning-errors.js) |
| Cloud and local data adapter, Supabase browser distribution | [supabase-client.js](../public/js/supabase-client.js), [supabase.umd.js](../public/js/supabase.umd.js) |
| Registration, location and Windows connectivity UI | [controller-registration.js](../public/js/controller-registration.js), [controller-locations.js](../public/js/controller-locations.js), [controller-details.js](../public/js/controller-details.js), [device-labels.js](../public/js/device-labels.js), [device-registry.js](../public/js/device-registry.js), [device-wifi.js](../public/js/device-wifi.js), [battery-status.js](../public/js/battery-status.js), [hardware-cloud.js](../public/js/hardware-cloud.js) |
| Equipment, command provenance and protocol tools | [aircon-system.js](../public/js/aircon-system.js), [aircon-state.js](../public/js/aircon-state.js), [ac-capability-registry.source.js](../public/js/ac-capability-registry.source.js), [protocol-studio.js](../public/js/protocol-studio.js), [ir-code-catalog.js](../public/js/ir-code-catalog.js) |
| Schedules and registry synchronization | [device-scheduler.js](../public/js/device-scheduler.js), [scheduler.js](../public/js/scheduler.js), [ac-command-schedules.js](../public/js/ac-command-schedules.js), [node-sync.js](../public/js/node-sync.js) |
| Notifications, rules and maintenance | [global-notifications.js](../public/js/global-notifications.js), [installation-notifications.js](../public/js/installation-notifications.js), [schedule-notifications.js](../public/js/schedule-notifications.js), [notifications.js](../public/js/notifications.js), [rule-persistence.js](../public/js/rule-persistence.js), [rules.js](../public/js/rules.js), [maintenance-modal.js](../public/js/maintenance-modal.js), [staff.js](../public/js/staff.js) |
| Monitoring, power history, forecasting and exports | [ac-power-history.js](../public/js/ac-power-history.js), [airflow-pressure.js](../public/js/airflow-pressure.js), [sensor-workspace.js](../public/js/sensor-workspace.js), [forecast-navigation.js](../public/js/forecast-navigation.js), [future-cost.js](../public/js/future-cost.js), [energy-comparison.js](../public/js/energy-comparison.js), [energy-budget.js](../public/js/energy-budget.js), [report-rules.js](../public/js/report-rules.js), [sensor-reports.js](../public/js/sensor-reports.js) |

The shared visual assets are the [base stylesheet](../public/styles.css), [feature styles](../public/css), [bundled vendor assets](../public/vendor) and [installer resources](../assets/installer). The chart and report pages load local Chart.js, jsPDF and ExcelJS assets. The desktop code generator consumes the [capability registry source](../public/js/ac-capability-registry.source.js) and [capability JSON](../config/ac-capabilities.json).

| Process | Responsibilities and entry points |
| --- | --- |
| Electron | [Main process](../src/main.js), [preload](../src/preload.js), [backend lifecycle](../src/backend-runtime.js), [telemetry proxy](../src/telemetry-local.js), [monitor administration](../src/monitoring-local.js), [registry reconciliation](../src/ac-device-monitor.js), [AC asset creation](../src/sensor-assets.js), [OS notifications](../src/system-notifications.js) |
| Flask | [REST resources and cloud import](../backend/app.py), [monitoring API](../backend/monitoring.py), [local access](../backend/local_access.py), [history health](../backend/history_health.py), [schema compatibility](../backend/telemetry_schema.py), [packaged entry](../backend/packaged_entry.py) |
| Energy | [Predictor](../backend/energy_prediction.py), [historical estimator](../backend/control_energy.py), [time-window clipping](../backend/sensor_energy.py), [three model bundles](../backend/ml), [dataset](../datasets/control_energy_reference), [training](../scripts/train_extra_trees_energy.py) |
| Windows helpers | [WLAN scanner](../scripts/wlan_scan.ps1), [Bluetooth scanner source](../scripts/BleScanner.cs) and [packaged helper](../scripts/ble_scanner.exe) |
| Hosted account provisioning | [Deno function entry](../supabase/functions/provision-admin/index.ts) and [handler](../supabase/functions/provision-admin/handler.mjs) |

## Electron bridge

The preload exposes 38 named invoke channels. Each name has a corresponding implementation reference in the main-process sources. The main process additionally sends discovery, pairing, selection, and notification-click events to subscribed renderer listeners. [Preload contract](../src/preload.js) · [Main handlers](../src/main.js) · [Native notification handler](../src/system-notifications.js)

| Operation family | Invoke channel names |
| --- | --- |
| Window and OS | `focus-window`, `scan-wifi`, `scan-ble`, `ping-node`, `bluetooth-select-response`, `bluetooth-pairing-response`, `system-notification-show` |
| Account and session | `auth-set-session`, `auth-lookup-user`, `auth-admin-fallback-login`, `auth-register-admin` |
| Staff and locations | `staff-fetch-all`, `staff-create`, `staff-edit`, `staff-update`, `staff-archive`, `staff-restore`, `locations-fetch-all` |
| Maintenance reports | `maintenance-fetch-reports`, `maintenance-save-report`, `maintenance-delete-reports` |
| Schedules | `scheduler-fetch-data`, `node-update-schedule` |
| Inbox | `notifications-fetch-today`, `notifications-fetch-all`, `notification-create`, `notifications-update`, `notifications-delete` |
| Rules | `rules-fetch-data`, `rule-save`, `rule-delete`, `rule-toggle` |
| Local data and registry | `local-api-read`, `telemetry-admin-request`, `monitoring-admin-request`, `monitoring-fetch-assets`, `monitoring-sync-registry`, `sensor-create-asset` |

Allowed subscription events are `ble-devices-discovered`, `bluetooth-select-request`, `bluetooth-select-ended`, `bluetooth-pairing-request`, and `system-notification-clicked`. The one-way send wrapper accepts `focus-window`.

## Local HTTP API

All 29 path registrations and their explicit application methods are listed. Flask also supplies automatic methods such as OPTIONS and HEAD where applicable. Source links point to the resource or view.

| Route | Methods | Behavior | Implementation |
| --- | --- | --- |
| `/api/health` | GET | Service identity and per-model readiness. | [HealthResource](../backend/app.py#L156) |
| `/api/predict-energy` | POST | One-hour conditional estimate for supplied settings and model. | [EnergyPredictionResource](../backend/app.py#L199) |
| `/api/predict-recorded-energy` | POST | Estimate from recorded settings and supported variants. | [RecordedEnergyPredictionResource](../backend/app.py#L213) |
| `/api/prediction-features` | GET | Features, input scope and supported settings. | [PredictionFeaturesResource](../backend/app.py#L171) |
| `/api/prediction-metrics` | GET | Stored evaluation against generated reference targets. | [PredictionMetricsResource](../backend/app.py#L185) |
| `/api/telemetry` | DELETE, GET, POST | Filter, page, append or clear controller history. Whole-history reset maintains a cutoff. | [TelemetryListResource](../backend/app.py#L730) |
| `/api/telemetry/<string:item_id>` | DELETE, GET, PATCH | Retrieve, update or delete one local record. | [TelemetryItemResource](../backend/app.py#L982) |
| `/api/telemetry/transfer` | POST | Bulk import into local telemetry. Verified cloud provenance is handled by the background reader. | [TelemetryTransferResource](../backend/app.py#L1050) |
| `/api/telemetry/sync` | GET | Read the background worker status. | [TelemetrySyncResource](../backend/app.py#L630) |
| `/api/telemetry/health` | GET | History, storage, cleanup and backup status. | [TelemetryHealthResource](../backend/app.py#L623) |
| `/api/historical` | GET | Time-ordered temperature and rotation series, up to 500 readings. | [HistoricalResource](../backend/app.py#L1074) |
| `/api/set-sleep` | GET, POST | Queue an interval dispatch or read the job status. | [SetSleepScheduleResource](../backend/app.py#L1138) |
| `/api/wifi/scan` | GET | Host Wi-Fi discovery. | [WifiScanResource](../backend/app.py#L1234) |
| `/api/ble/scan` | GET | Host Bluetooth discovery. | [BleScanResource](../backend/app.py#L1319) |
| `/api/monitoring/devices` | GET, POST | List local monitors and create a paired monitor. | [devices](../backend/monitoring.py#L849) |
| `/api/monitoring/changes` | GET | Full or incremental registry/sample change view with generation and revision. | [changes](../backend/monitoring.py#L858) |
| `/api/monitoring/history-health` | GET | Read the history-health service result. | [history_health_status](../backend/monitoring.py#L881) |
| `/api/monitoring/devices/<node_id>` | PATCH | Update a local monitoring configuration or active state. | [edit](../backend/monitoring.py#L888) |
| `/api/monitoring/registry/import` | POST | Import one verified registration into the local registry. | [import_registered_device](../backend/monitoring.py#L893) |
| `/api/monitoring/registry/reconcile` | POST | Reconcile a verified snapshot and retire obsolete registry entries. | [reconcile_registered_devices](../backend/monitoring.py#L915) |
| `/api/monitoring/devices/<node_id>/calibrations` | GET, POST | Read calibration history or append a calibration. | [calibrations](../backend/monitoring.py#L923) |
| `/api/monitoring/devices/<node_id>/schedule` | PUT | Store the local reporting schedule. | [sensor_schedule](../backend/monitoring.py#L932) |
| `/api/monitoring/devices/<node_id>/rotate-token` | POST | Replace the local device credential. | [rotate](../backend/monitoring.py#L952) |
| `/api/monitoring/telemetry` | GET, POST | Read monitoring samples or ingest an authenticated sample/batch. | [telemetry](../backend/monitoring.py#L961) |
| `/api/monitoring/device-events` | GET | Settings-bearing transmitted/decoded events and periodic sample snapshots. | [device_events](../backend/monitoring.py#L967) |
| `/api/monitoring/analytics` | GET | Filtered observations, aggregates, time buckets and coverage. | [analytics](../backend/monitoring.py#L1049) |
| `/api/monitoring/energy-model` | GET | Historical estimator metadata and availability. | [energy_model](../backend/monitoring.py#L1053) |
| `/api/monitoring/energy` | GET | Integrate conditional rates over eligible recorded intervals. | [sensor_energy](../backend/monitoring.py#L1060) |
| `/api/monitoring/export.csv` | GET | Stream a CSV of the filtered monitoring samples. | [export](../backend/monitoring.py#L1082) |

## SQLite schema

These are the 17 application tables and their columns as initialized in a new disposable database. A deployed database may also contain legacy columns. **PK** marks the declared primary key. [Core schema](../backend/app.py) · [Monitoring schema](../backend/monitoring.py) · [Backup state](../backend/history_health.py)

| Table | Purpose | Columns |
| --- | --- | --- |
| `cloud_sync_state` | Import, backlog and cleanup progress by source | `source` **PK**, `cursor_created`, `cursor_id` |
| `monitor_ac_events` | Immutable archive of staged AC events | `id` **PK**, `node_id`, `device_id`, `aircon_id`, `observed_at`, `event_type`, `detail` |
| `monitor_calibrations` | Time-versioned calibration for the stream | `id` **PK**, `node_id`, `valid_from`, `temperature_offset_c`, `notes`, `field_calibrated`, `created_at` |
| `monitor_changed_nodes` | Last revision affecting each stream | `node_id` **PK**, `version` |
| `monitor_nodes` | Locally registered streams and AC assignments | `id` **PK**, `name`, `aircon_id`, `aircon_name`, `location`, `state_source`, `expected_interval_seconds`, `active`, `token_hash`, `created_at`, `updated_at`, `aircon_type`, `registry_node_id`, `registry_retired` |
| `monitor_revision` | Global generation and revision for incremental reads | `id` **PK**, `generation`, `version` |
| `monitor_samples` | Raw, calibrated and quality-qualified observations with identity and historical metadata | `id` **PK**, `node_id`, `aircon_id`, `aircon_name`, `observed_at`, `received_at`, `boot_id`, `sequence`, `uptime_ms`, `interval_seconds`, `clock_quality`, `raw_temperature_c`, `outlet_temperature_c`, `rotation_rpm`, `ac_on`, `state_source`, `temperature_quality`, `rotation_quality`, `calibration_id`, `payload_hash`, `sensor_name`, `location`, `aircon_type`, `battery_voltage`, `rssi_dbm`, `connection_status`, `operating_mode`, `control_snapshot` |
| `monitor_sync_outbox` | Pending optional cloud backup | `id` **PK**, `table_name`, `object_id`, `payload` |
| `monitor_sync_status` | Backup sync status | `id` **PK**, `last_success`, `error` |
| `schedule_dispatches` | Compatibility interval-dispatch jobs | `id` **PK**, `node_id`, `ip`, `interval_seconds`, `status`, `error`, `created`, `updated` |
| `sensor_schedules` | Local wake, sleep and reporting cadence | `node_id` **PK**, `wake_time`, `sleep_time`, `interval_seconds`, `updated_at` |
| `telemetry` | Controller history and control snapshots | `id` **PK**, `node_id`, `sensor_name`, `room_name`, `floor_name`, `building_name`, `aircon_type`, `temperature`, `battery`, `rssi`, `status`, `created`, `updated`, `event_type`, `interval_seconds`, `wake_time`, `sleep_time`, `ac_on`, `aircon_id`, `control_snapshot`, `ac_state`, `rotation_rpm`, `rotation_quality`, `observed_at`, `boot_id`, `sequence` |
| `telemetry_backup_state` | Status of the automatic SQLite backup | `id` **PK**, `last_success`, `completed_epoch`, `filename`, `error` |
| `telemetry_cloud_receipts` | Verified payload and remote cleanup state | `id` **PK**, `payload`, `cleaned_at` |
| `telemetry_history_generation` | Generation token for controller history snapshots | `id` **PK**, `token` |
| `telemetry_local_reset` | Local reset watermark | `id` **PK**, `deleted_through` |
| `telemetry_monitor_sources` | Verified material for replay into monitoring history | `source_id` **PK**, `node_id`, `payload` |

## Cloud SQL source inventory

The checkout has 21 root SQL files and 28 dated migration files, plus one diagnostic and one repair file. The groups below describe the source layout. Row order within the root group is alphabetical. Only the dated migration group uses filename timestamps. Installation order also depends on the prerequisites in each file.

The object column lists named table and function creation declarations found in the SQL text. A file can change behavior through ALTER statements, policies, triggers, grants, guarded function rewrites, or data updates without introducing a named declaration. Several files redefine the same function. These entries describe source contents.

### Root SQL

| SQL file | Responsibility | Named declarations |
| --- | --- | --- |
| [create_telemetry_table.sql](../create_telemetry_table.sql) | Cloud telemetry baseline and staff online-status synchronization | Tables `public.telemetry`<br>Functions `public.sync_staff_online_status` |
| [supabase_ac_capabilities_migration.sql](../supabase_ac_capabilities_migration.sql) | AC capability validation and command processing | Functions `public.ecotrack_ac_registry`, `public.ecotrack_resolve_ac_capabilities`, `public.ecotrack_validate_ac_intent`, `public.ecotrack_verify_ac_capabilities`, `public.ecotrack_guard_ac_capabilities`, `public.ecotrack_cloud_request`, `public.ecotrack_device_observe` |
| [supabase_ac_recording_migration.sql](../supabase_ac_recording_migration.sql) | AC recording eligibility and processing | Functions `ecotrack_private.analytics_state_time`, `ecotrack_private.analytics_snapshot_power`, `ecotrack_private.guard_ac_analytics_sample` |
| [supabase_aircon_names_migration.sql](../supabase_aircon_names_migration.sql) | AC display names and controller metadata | Functions `public.ecotrack_validate_aircon_display_name`, `public.ecotrack_finish_controller_registration`, `public.ecotrack_admin_edit_controller` |
| [supabase_aircons_protocol_migration.sql](../supabase_aircons_protocol_migration.sql) | AC protocol metadata | — |
| [supabase_aircons_rls_setup.sql](../supabase_aircons_rls_setup.sql) | AC access policies | — |
| [supabase_analytics_control_snapshot_migration.sql](../supabase_analytics_control_snapshot_migration.sql) | Historical snapshots of recorded AC control fields | Functions `ecotrack_private.guard_ac_analytics_sample`, `public.ecotrack_snapshot_aircon_control` |
| [supabase_cloud_hardware_migration.sql](../supabase_cloud_hardware_migration.sql) | Cloud command queue, device state and request/exchange contracts | Tables `ecotrack_private.device_credentials`, `public.ecotrack_device_state`, `public.ecotrack_device_commands`<br>Functions `public.ecotrack_register_cloud_device`, `public.ecotrack_cloud_request`, `public.ecotrack_device_exchange` |
| [supabase_command_retention_migration.sql](../supabase_command_retention_migration.sql) | Command lifecycle and retention | Functions `ecotrack_private.stamp_finished_command`, `public.ecotrack_device_exchange`, `ecotrack_private.cleanup_device_commands` |
| [supabase_controller_details_migration.sql](../supabase_controller_details_migration.sql) | Controller deployment details | Functions `public.ecotrack_stamp_controller_deployment`, `public.ecotrack_finish_controller_registration` |
| [supabase_controller_installation_notifications.sql](../supabase_controller_installation_notifications.sql) | Installation history and notifications | Tables `public.controller_installations`<br>Functions `public.ecotrack_guard_installation_notification`, `public.ecotrack_record_controller_installation` |
| [supabase_controller_registration_migration.sql](../supabase_controller_registration_migration.sql) | Preparation, completion and registration status | Functions `public.ecotrack_validate_controller_assignment`, `public.ecotrack_prepare_controller_registration`, `public.ecotrack_finish_controller_registration`, `public.ecotrack_controller_registration_status` |
| [supabase_dashboard_workflows_migration.sql](../supabase_dashboard_workflows_migration.sql) | Maintenance and dashboard workflows | Functions `public.delete_maintenance_reports` |
| [supabase_device_nodes_sync_migration.sql](../supabase_device_nodes_sync_migration.sql) | AC registry links to nodes | Tables `public.aircons` |
| [supabase_hardware_pipeline_migration.sql](../supabase_hardware_pipeline_migration.sql) | Registry fields for the hardware data pipeline | — |
| [supabase_ir_code_sync_migration.sql](../supabase_ir_code_sync_migration.sql) | Saved IR code storage, validation and registration handoff | Tables `public.ecotrack_ir_codes`<br>Functions `public.ecotrack_can_write_ir_code`, `public.ecotrack_save_ir_code`, `public.ecotrack_delete_ir_code`, `public.ecotrack_finish_controller_registration_with_ir` |
| [supabase_ir_realtime_migration.sql](../supabase_ir_realtime_migration.sql) | Live observations and state broadcast | Functions `public.ecotrack_device_observe`, `public.ecotrack_broadcast_hardware_state` |
| [supabase_mobile_notifications_setup.sql](../supabase_mobile_notifications_setup.sql) | Shared staff notification records | Tables `public.mobile_notifications`<br>Functions `public.fn_sync_maintenance_to_mobile_notifications` |
| [supabase_schema.sql](../supabase_schema.sql) | Core entities and relationships | Tables `administrators`, `buildings`, `floors`, `rooms`, `nodes`, `rules`, `rule_nodes`, `notifications`, `staff`, `maintenance_reports`, `public.telemetry` |
| [supabase_telemetry_bridge_migration.sql](../supabase_telemetry_bridge_migration.sql) | Exact archival acknowledgment for staged telemetry | Functions `public.ecotrack_ack_telemetry` |
| [supabase_telemetry_cadence_migration.sql](../supabase_telemetry_cadence_migration.sql) | Cadence attributes on telemetry | Tables `public.telemetry` |

### Dated migrations

| SQL file | Responsibility | Named declarations |
| --- | --- | --- |
| [20261019104744_ac_monitoring.sql](../supabase/migrations/20261019104744_ac_monitoring.sql) | Cloud copies of monitoring registry, calibration and samples | Tables `public.monitor_nodes`, `public.monitor_calibrations`, `public.monitor_samples` |
| [20261019160000_monitor_reported_mode.sql](../supabase/migrations/20261019160000_monitor_reported_mode.sql) | Reported operating mode in monitor data | — |
| [20261019180417_consolidate_staff_assignments.sql](../supabase/migrations/20261019180417_consolidate_staff_assignments.sql) | Consolidate staff assignments and retire old tables | Functions `public.resolve_room_maintainer` |
| [20261019182804_consolidate_unused_photo_aliases.sql](../supabase/migrations/20261019182804_consolidate_unused_photo_aliases.sql) | Consolidate profile photo aliases | Functions `public.ecotrack_update_profile`, `public.ecotrack_my_profile` |
| [20261019230000_ac_device_roles.sql](../supabase/migrations/20261019230000_ac_device_roles.sql) | Role-aware assignments and registration | Functions `public.ecotrack_validate_ac_device_assignment`, `public.ecotrack_finish_ac_device_registration`, `public.ecotrack_check_device_command_role` |
| [20261020085939_atomic_rule_workflows.sql](../supabase/migrations/20261020085939_atomic_rule_workflows.sql) | Atomic rule and target writes | Functions `public.ecotrack_save_rule`, `public.ecotrack_set_rules_enabled` |
| [20261020190000_rotation_monitoring.sql](../supabase/migrations/20261020190000_rotation_monitoring.sql) | Rotation measurements and device exchange | Functions `public.ecotrack_validate_ac_device_assignment`, `public.ecotrack_device_exchange` |
| [20261020190500_retire_pressure.sql](../supabase/migrations/20261020190500_retire_pressure.sql) | Retire pressure fields | — |
| [202610230001_measurement_outbox.sql](../supabase/migrations/202610230001_measurement_outbox.sql) | Ordered measurement delivery with a durable cursor | Tables `ecotrack_private.measurement_delivery_cursor`<br>Functions `public.ecotrack_upload_measurements` |
| [202610230002_measurement_battery.sql](../supabase/migrations/202610230002_measurement_battery.sql) | Battery in measurement uploads | Functions `public.ecotrack_upload_measurements` |
| [202610240001_ac_device_installation_notifications.sql](../supabase/migrations/202610240001_ac_device_installation_notifications.sql) | Installation notification details | — |
| [202610240002_preserve_monitoring_measurements.sql](../supabase/migrations/202610240002_preserve_monitoring_measurements.sql) | Preserve eligible monitor measurements | Functions `ecotrack_private.monitoring_measurement_aircon` |
| [20261026084815_data_flow_database_hygiene.sql](../supabase/migrations/20261026084815_data_flow_database_hygiene.sql) | Data-flow cleanup and constraints | — |
| [20261026085912_cloud_rule_evidence_storage.sql](../supabase/migrations/20261026085912_cloud_rule_evidence_storage.sql) | Per-rule, per-node evidence storage | Tables `ecotrack_private.rule_evidence`<br>Functions `ecotrack_private.rule_schedule_allows` |
| [20261026090050_cloud_rule_measurement_processing.sql](../supabase/migrations/20261026090050_cloud_rule_measurement_processing.sql) | Cloud evaluation of incoming measurements | Functions `ecotrack_private.evaluate_cloud_rule_sample` |
| [20261026090112_cloud_rule_capability_and_legacy_delivery.sql](../supabase/migrations/20261026090112_cloud_rule_capability_and_legacy_delivery.sql) | Evaluator capability and legacy delivery coordination | Functions `public.ecotrack_cloud_rule_evaluation` |
| [20261026091559_cloud_rule_notification_handoff_guard.sql](../supabase/migrations/20261026091559_cloud_rule_notification_handoff_guard.sql) | Rule notification handoff guard | Functions `ecotrack_private.guard_cloud_rule_notification` |
| [20261030150000_rule_measurement_optional_event_type.sql](../supabase/migrations/20261030150000_rule_measurement_optional_event_type.sql) | Evaluation with optional sample event type | Functions `ecotrack_private.evaluate_cloud_rule_sample` |
| [20261102055137_ac_command_schedules.sql](../supabase/migrations/20261102055137_ac_command_schedules.sql) | Recurring command schedules, automation and run storage | Tables `public.ac_command_schedules`, `public.ac_command_automation`, `public.ac_command_schedule_runs`<br>Functions `public.ecotrack_command_schedule_admin`, `ecotrack_private.ac_schedule_next`, `ecotrack_private.ac_schedule_safe_features`, `public.ecotrack_save_ac_command_schedule`, `public.ecotrack_set_ac_automation`, `public.ecotrack_archive_ac_command_schedule`, `public.ecotrack_list_ac_command_schedules` |
| [20261102055353_ac_command_schedule_evaluator.sql](../supabase/migrations/20261102055353_ac_command_schedule_evaluator.sql) | Run dispatch, reconciliation, scheduler health and cron registration | Tables `ecotrack_private.ac_command_scheduler_health`<br>Functions `ecotrack_private.publish_ac_schedule_run`, `ecotrack_private.cancel_ac_schedule_commands`, `ecotrack_private.reconcile_ac_command_schedule_runs`, `ecotrack_private.validate_ac_schedule_carried_state`, `ecotrack_private.dispatch_due_ac_command_schedules`, `public.ecotrack_ac_command_scheduler_status` |
| [20261109110749_record_monitoring_ac_settings.sql](../supabase/migrations/20261109110749_record_monitoring_ac_settings.sql) | Historical control settings on monitor readings | Functions `ecotrack_private.record_monitoring_ac_settings` |
| [20261110142000_record_no_rpm_device_readings.sql](../supabase/migrations/20261110142000_record_no_rpm_device_readings.sql) | Eligibility for readings without RPM | Functions `ecotrack_private.monitoring_measurement_aircon`, `ecotrack_private.record_monitoring_ac_settings` |
| [20261110142500_rule_ir_setpoint_source.sql](../supabase/migrations/20261110142500_rule_ir_setpoint_source.sql) | IR setpoint as a rule input | Functions `ecotrack_private.rule_ir_setpoint` |
| [20261110155200_evaluate_live_ir_setpoint_rules.sql](../supabase/migrations/20261110155200_evaluate_live_ir_setpoint_rules.sql) | Live evaluation of eligible IR-derived setpoints | Functions `ecotrack_private.evaluate_device_rule_sample`, `ecotrack_private.evaluate_cloud_rule_sample`, `ecotrack_private.evaluate_live_ir_rules` |
| [20261111182300_stage_ac_ir_events_for_desktop.sql](../supabase/migrations/20261111182300_stage_ac_ir_events_for_desktop.sql) | Stage AC events for desktop history | Tables `public.ecotrack_ac_device_events`<br>Functions `ecotrack_private.stage_ac_ir_receive`, `ecotrack_private.stage_ac_ir_command`, `ecotrack_private.stage_ac_ir_from_state`, `ecotrack_private.stage_ac_ir_from_command` |
| [20261111182400_allow_verified_retired_measurement_assignments.sql](../supabase/migrations/20261111182400_allow_verified_retired_measurement_assignments.sql) | Previously verified retired measurement assignments | — |
| [20261112005711_record_ac_event_connectivity.sql](../supabase/migrations/20261112005711_record_ac_event_connectivity.sql) | Capture connectivity details with staged AC events | Functions `ecotrack_private.stage_ac_ir_from_state` |
| [20261112012000_record_controller_measurements.sql](../supabase/migrations/20261112012000_record_controller_measurements.sql) | Controller-only measurement eligibility | Functions `ecotrack_private.monitoring_measurement_aircon` |

### Operational SQL

| SQL file | Responsibility | Named declarations |
| --- | --- | --- |
| [measurement_upload_assignment_audit.sql](../supabase/diagnostics/measurement_upload_assignment_audit.sql) | Audit of measurement assignment evidence | — |
| [recover_verified_retired_measurements.sql](../supabase/repairs/recover_verified_retired_measurements.sql) | Targeted recovery for verified retired assignments | — |

## Verification files

The following checks were run for this review. The SQL harness uses an isolated database, and the Python checks construct temporary SQLite stores. The forecast tests also load the actual bundled model artifacts.

| Coverage | Files |
| --- | --- |
| No-mock-data checks | [verify_no_mock_data.js](../scripts/verify_no_mock_data.js) |
| Renderer and registry | [test_ac_power_history.js](../scripts/test_ac_power_history.js), [test_registry_sync.js](../scripts/test_registry_sync.js), [test_device_registry.js](../scripts/test_device_registry.js), [test_future_cost.js](../scripts/test_future_cost.js), [test_energy_budget.js](../scripts/test_energy_budget.js), [test_energy_comparison.js](../scripts/test_energy_comparison.js) |
| SQL and hosted registration | [test_ac_command_schedule_evaluator.js](../scripts/test_ac_command_schedule_evaluator.js), [test_cloud_rule_evaluation.js](../scripts/test_cloud_rule_evaluation.js), [test_atomic_rule_workflows.js](../scripts/test_atomic_rule_workflows.js), [test_ac_ir_event_staging.js](../scripts/test_ac_ir_event_staging.js), [test_public_admin_handler.js](../scripts/test_public_admin_handler.js) |
| Flask, SQLite, and models | [test_schedule_pipeline.py](../scripts/test_schedule_pipeline.py), [test_cloud_telemetry_sync.py](../scripts/test_cloud_telemetry_sync.py), [test_ac_device_event_logs.py](../scripts/test_ac_device_event_logs.py), [test_energy_prediction.py](../scripts/test_energy_prediction.py) |
