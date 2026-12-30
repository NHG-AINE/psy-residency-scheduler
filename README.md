# PSY Residency Scheduler

A posting planner for the NHG Psychiatry Residency Programme.

## Getting started

With Docker Desktop running, start both services from the repository root:

```sh
docker compose up --build
```

- Frontend: [http://localhost:5173](http://localhost:5173)
- Backend health: [http://localhost:8000/api/health](http://localhost:8000/api/health)

To stop both services, run this from another terminal in the repository root:

```sh
docker compose down
```

## Draft controls on Vercel

Vercel can send generation, progress checks, cancellation and early finish to
different instances. They need a shared Redis database. Local Docker Compose
uses one backend process and needs no Redis setup.

1. In the AINE team, open **Storage → Create Database** and choose
   [Upstash for Redis](https://vercel.com/marketplace/upstash).
2. Select **Free** and Singapore (`sin1`) if available. Confirm the price is
   $0 before creating the database.
3. Connect it to `psy-residency-scheduler` for Production and any trusted
   Preview environments that need draft generation. Keep the default KV prefix.
4. Check the API has `KV_REST_API_URL` and `KV_REST_API_TOKEN` (read/write).
   Alternatively set `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`.
   Keep both server-side. Never put tokens in Vite variables or source control.
5. Deploy the updated app after connecting Redis. On a test workbook, check
   that progress advances, use the current draft before the time limit, then
   cancel a second run and verify the first draft is retained.

Production and Preview draft generation requires these credentials. Unclaimed
registrations expire after three minutes. Running drafts are removed on
completion or cancellation and expire after 15 minutes if interrupted.
The backend shares only temporary control and progress information. Workbook
contents and draft results stay out of Redis. The browser receives the result
when optimisation finishes or the user requests the current draft.

## Tech stack

| Area | Technology |
| --- | --- |
| Frontend | React + TypeScript + Vite |
| UI and styling | Tailwind CSS + custom CSS |
| Backend | Python + FastAPI |
| Scheduling engine | Google OR-Tools (CP-SAT) |
| Authentication | Password-based authentication with signed session cookies |
| Browser storage | IndexedDB |
| Frontend hosting | Vercel |
