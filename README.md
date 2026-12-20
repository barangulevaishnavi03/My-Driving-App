# My Driving App — version 1.0

A personal driving journal with a responsive dashboard and rule-based driving analytics. The source code is yours to inspect and modify. No accounts, API keys, paid libraries or internet connection are necessary for the local application.

## Quick start on Windows

1. Extract this ZIP to a folder on your PC.
2. Install Python 3.10 or newer if not already installed.
3. Double-click **start_windows.bat**. Keep its server window running.
4. Open http://127.0.0.1:8000 in your browser if it does not open automatically.
5. Click **New trip**, enter your information after safely parking, and save.
6. Settings → Add sample trips lets you explore the charts. Samples are labeled and can be removed independently.

If the port is busy, open a terminal in the folder and run `python server.py --port 8001`, then browse to http://127.0.0.1:8001. Changing ports creates a different browser storage origin. On macOS/Linux use `python3 server.py`. The interface is responsive for mobile/tablet browsers; this release is not a native Android APK and does not run the server on a phone.

## What this version includes

- Trip records: date, departure time, origin/destination, vehicle, road type, odometer readings, distance, driving time, breaks, longest continuous drive, maximum speed, traffic, fuel, expenses, fatigue and notes.
- Editable trip history with search, filters and delete confirmation.
- Dashboard: trip count, kilometres, driving hours, estimated fuel economy, reported expenses, distance over time, road type and route frequencies.
- Pattern analysis: route usage, departure periods, average driving speed, reported fatigue, longest recorded drive, and vehicle-wise distance. Fuel efficiency uses only trips with reported fuel consumed. These are descriptive calculations, not AI-generated safety assessments.
- CSV reports and JSON backup/restore.
- Browser-local storage (default), separate optional SQLite database (server mode), and manual Databricks snapshots.
- Data entry is manual. No GPS tracking, live monitoring, live AI, automatic or scheduled backup is included.

## Storage modes

**Browser (default):** data lives in localStorage for the current browser origin. Clearing site data deletes it; back up regularly. Changing browsers or app URLs does not transfer data.

**Server database:** Settings → Use server database connects to the included Python API. This is an optional SQLite journal at `data/driving.sqlite3`, separate from browser data. To transfer records, download JSON, switch modes, and import. The app returns to browser mode on each page reload; reconnect if needed. Server writes include a revision number to prevent accidental overwrite by a stale session. If a conflict occurs, reconnect and retry the edit.

**Databricks backup:** manual append-only snapshots of whichever journal is currently loaded. Restore latest merges by trip ID and can restore previously deleted trips. Record your own retention preferences; delete old snapshots through authorized administration if appropriate. Snapshots contain personal route, vehicle, date and notes information, so use a private catalog/schema and restrict permissions.

## Databricks setup (optional)

You will need your own Databricks workspace, SQL warehouse, an existing private catalog/schema, permission to create a Delta table, and a service principal with appropriate warehouse/table access. This app does not create a workspace or purchase compute.

1. In a terminal in the extracted directory, install the optional dependencies:
   `python -m pip install -r requirements-databricks.txt`
2. Edit the identifiers in `databricks_setup.sql` to match your chosen private catalog/schema/table. Execute the SQL in the Databricks SQL editor. The schema must exist.
3. Open the SQL warehouse's Connection Details and copy Server Hostname (no https:// prefix) and HTTP Path.
4. Set environment variables in the terminal that will launch the app. Use an approved secret manager or your deployment environment to inject secrets. Do not commit secrets to source code, store them in the browser, send them in chat, or put them in a shared document.

   PowerShell non-secret examples:
   ```powershell
   $env:DATABRICKS_SERVER_HOSTNAME = "your-workspace-hostname"
   $env:DATABRICKS_HTTP_PATH = "/sql/1.0/warehouses/your-warehouse-id"
   $env:DATABRICKS_BACKUP_TABLE = "main.my_driving.trip_backups"
   $env:DATABRICKS_CLIENT_ID = "your-service-principal-application-id"
   ```

   For unattended access, supply `DATABRICKS_CLIENT_SECRET` through your secret-management mechanism. Alternatively, if your workspace allows it, provide a scoped `DATABRICKS_TOKEN` in the server environment instead of the OAuth client variables. The server prefers OAuth M2M if both client ID and client secret exist. Never enter Databricks credentials into the app's application-server-token field.

5. Start `python server.py` in the environment where the variables were supplied. Open http://127.0.0.1:8000. In Settings → Databricks backup, select **Back up to Databricks**, confirm the upload, and review the confirmation. **Restore latest backup** reads the most recent snapshot and merges it into whichever storage mode is active.

Each Databricks snapshot is limited to 1 MiB (UTF-8 JSON); larger journals should use the JSON download until the backup model is extended. Backup and restore are manual, not automatic. Databricks compute and storage charges may apply depending on your account.

Official connector details: https://docs.databricks.com/aws/en/dev-tools/python-sql-connector

## Deployment and privacy

The included Python HTTP server deliberately binds only to 127.0.0.1 and is intended for personal local use, not public production hosting. An optional application API bearer token can be configured with `DRIVING_API_TOKEN` on the server; the token field in settings is for that app token, not Databricks. HTTPS reverse proxy deployments also require correct origin configuration (`DRIVING_ORIGIN`), real authentication, access controls, logging, backups, and a security review before exposure. Do not expose the development server directly to the internet. No GPS or location permissions are requested. Do not operate the application while driving.

## Source layout

- `public/index.html` — application views and trip form
- `public/style.css` — responsive dashboard and form design
- `public/app.js` — UI, trip actions, storage and backup controls
- `public/analytics.js` — validated data model and calculations
- `server.py` — standard-library HTTP service, SQLite storage and optional Databricks connector
- `databricks_setup.sql` — Delta snapshot table definition
- `requirements-databricks.txt` — optional Databricks dependencies
- `tests/` — automated calculation, validation and mocked backup tests

## Testing

Run these from the extracted directory:
```
node tests/analytics.test.js
python -m unittest discover -s tests -v
```
Node is only required for the JavaScript tests, not to run the app. The local analytics, Python validation, SQLite version handling and Databricks mock tests passed during development. Live Databricks was not tested without your workspace. Automated browser visual/end-to-end testing could not run because the development environment did not contain a usable Chromium executable; review the app in your browser during setup.
