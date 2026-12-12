# EcoTrack for Windows

EcoTrack is a hybrid campus air-conditioning management system. Facilities administrators use Windows to manage equipment and maintenance. Assigned facilities technicians use the Android app to receive alerts and complete work. Both apps share Supabase.

- [Landing page, installers and user manual](https://ecotrack-webpage.vercel.app/)
- [Android source and shared Supabase functions](https://github.com/B3424231/Mobile_Ecotrack_project_final)

## Features

| Module | Administrator workflow |
| --- | --- |
| Overview, locations and equipment | Review the buildings, floors, rooms, AC units and the controller linked to each unit. |
| AC control and IR | Select supported power, target temperature, mode, fan or swing settings. Review when a command was requested and transmitted. Verify physical AC operation separately. Register compatible controllers, manage Wi-Fi and use the IR library and capture tools as supported by the hardware. |
| Schedules | Create recurring AC commands in Control Schedules. Set controller wake, sleep and reporting intervals separately in Device Scheduler. |
| Monitoring and alerts | Review actual time-stamped measurements and recorded rule alerts. Configure thresholds, open related notification details, and mark items read or unread. |
| Energy and reports | Review confirmed runtime and estimated energy and costs. Compare periods, change supported models and tariffs, set per-unit budget warnings, and export reports. |
| Accounts and maintenance | Register or join a workspace, verify email, recover passwords, provision staff, assign maintenance and review technician submissions and repair evidence. |
| Activity Logs | Authorized campus administrators search/filter system events and open related notification references. |
| Workspace Profile | An administrator in a new independent workspace can access the workspace profile and issue invitations. Full campus operations require access to the existing campus workspace. |

## Build and run on Windows

Use a 64-bit Windows 10 or later machine, Node.js 24 with npm, and Python 3.14.7 for the pinned model runtime. For hardware workflows, use an assigned, supported EcoTrack controller, compatible AC, and the relevant Wi-Fi or Bluetooth access. Installers bundle the desktop backend and do not require a separate Python installation.

From the repository root in PowerShell:

```powershell
npm ci
python -m venv venv
.\venv\Scripts\python.exe -m pip install -r requirements.txt
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
npm run dev
```

Use the existing virtual environment if present. Set `SUPABASE_URL` and the client publishable/anon key using [.env.example](.env.example). Configure the server-side service-role key only for operator-managed server features that explicitly require it. Keep it out of Electron renderer settings, firmware, installers and Git. `BACKEND_URL` defaults to the loopback Flask service. Flask defaults to port 5000 and reads `PORT`; update both services' settings if you change the port.

`npm start` starts Electron only. `npm run python-dev` starts Flask only. To build and verify the frozen backend and installer, follow [Windows packaging](packaging/README.md).

## Backend and database

- [Flask API and SQLite](backend/app.py) serve the desktop's local measurement history and energy analysis. The default development SQLite location is `backend/telemetry.db`. Set `ECOTRACK_SQLITE_DB_PATH` to a different absolute path for a test run. The backend initializes local tables.
- [Cloud schema and upgrades](supabase_schema.sql) and [desktop migrations](supabase/migrations) define the desktop's shared entities and reporting operations. The schema snapshot and migration files are inputs to a reviewed deployment. Some migrations expect an existing baseline and prior upgrades.
- Use the [shared backend setup](https://github.com/B3424231/Mobile_Ecotrack_project_final/tree/main/supabase) and [account and audit rollout](docs/capstone-account-rollout.md) for Auth, staff and administrator provisioning, Activity Logs, notification delivery and their Edge Functions. Review and apply migrations in order against an isolated Supabase project before using a production project. Configure email confirmation and the branded templates with a verified SMTP sender.
- [Firmware](firmware/heltec_dual_ir_charge) contains the latest retained controller sketches and hardware notes.

## Validation

`npm test` checks that no mock data is used by the normal UI. `npm run test:database` checks database behavior with temporary data. See [the project instructions](AGENTS.md) for focused schedule, controls, telemetry, and UI checks.

## Team

Rey O. Solamillo, Christian Lord V. Estorba, and June Russell N. Patris.
